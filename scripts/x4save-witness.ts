/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * x4save-witness — read-only X4 savegame witness query CLI (`#164`).
 * Streams uncompressed (.xml) or gzip-compressed (.xml.gz) X4 save files using
 * O_RDONLY without mutating any game/save file, and outputs test witnesses for:
 *   - player-owned ships (id, name, purpose, pilot, crew counts, sector, order, commander)
 *   - player faction relations (raw, exact Egosoft UI value [-30..+30], band, activeRanges)
 *   - known stations by owner with buy offers
 *
 * Exit codes: 0 = query succeeded | 2 = usage or read/decompress failure
 */

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import zlib from 'node:zlib';
import {
  parseSavegameWitnessStream,
  querySavegameWitness,
  type SavegameWitnessQuery,
} from '../src/lib/savegameWitness';
import { isSameOrDescendant } from '../src/lib/pathRoles';
import { resolveXsdConfig } from '../src/lib/xsdParser';
import { safeValidationLog, stringifyValidationJson } from './x4validate-report';

function printUsage(): void {
  console.log([
    'x4save-witness — read-only X4 savegame queries for test witnesses (#164).',
    '',
    'Usage:  npm run save:witness -- "<save.xml.gz|save.xml>" [--query all|ships|relations|stations] [--json]',
    '        Ship filters:     [--has-pilot true|false] [--min-crew N] [--max-crew N] [--purpose P] [--ship-class C]',
    '                          [--sector S] [--has-commander true|false] [--order O]',
    '        Relation filters: [--faction F] [--band B] [--min-ui -30..30] [--max-ui -30..30]',
    '        Station filters:  [--owner F] [--owner-band B] [--buys-ware W] [--has-buy-offers true|false] [--sector S]',
    '        General options:  [--unpacked "<X4 unpacked dir>"] [--limit N] [--json]',
    '',
    'Exit codes: 0 = succeeded | 2 = usage / unreadable save file',
  ].join('\n'));
}

function parseBoolFlag(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new Error(`${name} must be true or false.`);
}

function parseIntFlag(raw: string | undefined, name: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

function createMacroPurposeResolver(unpackedRoot?: string): ((macro: string) => string | null) | undefined {
  if (!unpackedRoot || !fs.existsSync(unpackedRoot)) return undefined;
  const resolvedRoot = fs.realpathSync.native(path.resolve(unpackedRoot));
  const macrosIndexPath = path.join(resolvedRoot, 'index', 'macros.xml');
  if (!fs.existsSync(macrosIndexPath)) return undefined;

  const macroRelMap = new Map<string, string>();
  const indexXml = fs.readFileSync(macrosIndexPath, 'utf8');
  const entryRe = /<entry\b[^>]*\bname\s*=\s*"([^"]+)"[^>]*\bvalue\s*=\s*"([^"]+)"/gi;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(indexXml)) !== null) {
    macroRelMap.set(m[1].toLowerCase(), m[2].replace(/\\/g, '/'));
  }

  const cache = new Map<string, string | null>();
  return (macro: string): string | null => {
    const key = macro.trim().toLowerCase();
    if (!key) return null;
    if (cache.has(key)) return cache.get(key)!;

    const rel = macroRelMap.get(key);
    let purpose: string | null = null;
    if (rel) {
      const normalizedRel = rel.toLowerCase().endsWith('.xml') ? rel : `${rel}.xml`;
      const abs = path.resolve(resolvedRoot, ...normalizedRel.split('/'));
      try {
        if (fs.existsSync(abs) && fs.lstatSync(abs).isFile() && isSameOrDescendant(fs.realpathSync.native(abs), resolvedRoot)) {
          const macroXml = fs.readFileSync(abs, 'utf8');
          const pm = /<purpose\b[^>]*\bprimary\s*=\s*"([^"]+)"/i.exec(macroXml);
          if (pm && pm[1].trim()) purpose = pm[1].trim();
        }
      } catch { /* leave unavailable */ }
    }
    cache.set(key, purpose);
    return purpose;
  };
}

async function readSaveStream(absPath: string, options: { resolveShipPurpose?: (macro: string) => string | null }) {
  const stat = fs.lstatSync(absPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Save file must be a regular non-aliased file: ${safeValidationLog(absPath)}`);
  }
  const fd = fs.openSync(absPath, fs.constants.O_RDONLY);
  const header = Buffer.alloc(2);
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, header, 0, 2, 0);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    throw err;
  }
  const isGzip = (bytesRead >= 2 && header[0] === 0x1f && header[1] === 0x8b) || absPath.toLowerCase().endsWith('.gz');
  const rawStream = fs.createReadStream('', { fd, start: 0, autoClose: true, highWaterMark: 256 * 1024 });

  if (!isGzip) {
    return parseSavegameWitnessStream(rawStream, options);
  }

  const gunzip = zlib.createGunzip({ chunkSize: 256 * 1024 });
  rawStream.on('error', err => gunzip.destroy(err));
  rawStream.pipe(gunzip);
  return parseSavegameWitnessStream(gunzip, options);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      query: { type: 'string' },
      unpacked: { type: 'string' },
      'has-pilot': { type: 'string' },
      'min-crew': { type: 'string' },
      'max-crew': { type: 'string' },
      purpose: { type: 'string' },
      'ship-class': { type: 'string' },
      sector: { type: 'string' },
      'has-commander': { type: 'string' },
      order: { type: 'string' },
      faction: { type: 'string' },
      band: { type: 'string' },
      'min-ui': { type: 'string' },
      'max-ui': { type: 'string' },
      owner: { type: 'string' },
      'owner-band': { type: 'string' },
      'buys-ware': { type: 'string' },
      'has-buy-offers': { type: 'string' },
      limit: { type: 'string' },
      json: { type: 'boolean' },
    },
  });

  if (values.help) {
    printUsage();
    return 0;
  }
  if (positionals.length !== 1) {
    if (!positionals.length) { printUsage(); return 2; }
    throw new Error('Specify exactly one X4 save file path.');
  }

  const section = (values.query ?? 'all').trim().toLowerCase();
  if (section !== 'all' && section !== 'ships' && section !== 'relations' && section !== 'stations') {
    throw new Error('--query must be one of: all, ships, relations, stations.');
  }

  const query: SavegameWitnessQuery = {
    section,
    hasPilot: parseBoolFlag(values['has-pilot'], '--has-pilot'),
    minCrew: parseIntFlag(values['min-crew'], '--min-crew', 0, 100000),
    maxCrew: parseIntFlag(values['max-crew'], '--max-crew', 0, 100000),
    purpose: values.purpose?.trim() || undefined,
    shipClass: values['ship-class']?.trim() || undefined,
    sector: values.sector?.trim() || undefined,
    hasCommander: parseBoolFlag(values['has-commander'], '--has-commander'),
    order: values.order?.trim() || undefined,
    faction: values.faction?.trim() || undefined,
    band: values.band?.trim() || undefined,
    minUiValue: parseIntFlag(values['min-ui'], '--min-ui', -30, 30),
    maxUiValue: parseIntFlag(values['max-ui'], '--max-ui', -30, 30),
    owner: values.owner?.trim() || undefined,
    ownerBand: values['owner-band']?.trim() || undefined,
    buysWare: values['buys-ware']?.trim() || undefined,
    hasBuyOffers: parseBoolFlag(values['has-buy-offers'], '--has-buy-offers'),
    limit: parseIntFlag(values.limit, '--limit', 1, 100000),
  };

  if (values.unpacked) process.env.X4_REFERENCE_ROOT = path.resolve(values.unpacked);
  const unpackedRoot = values.unpacked
    ? path.resolve(values.unpacked)
    : resolveXsdConfig().x4ReferenceRoot;
  const resolveShipPurpose = createMacroPurposeResolver(unpackedRoot);

  const absSave = path.resolve(positionals[0]);
  if (!fs.existsSync(absSave)) {
    throw new Error(`Save file not found: ${safeValidationLog(absSave)}`);
  }

  const snapshot = await readSaveStream(absSave, { resolveShipPurpose });
  const result = querySavegameWitness(snapshot, query);

  if (values.json) {
    console.log(stringifyValidationJson(result, 2));
  } else {
    const s = result.saveInfo;
    console.log(`X4 Savegame Witness — ${safeValidationLog(s.saveName || '(unnamed save)')} (v${safeValidationLog(s.gameVersion || 'unknown')}, t=${s.gameTime ?? 'unavailable'})`);
    console.log(`Counts: ships=${result.counts.matchedShips}/${result.counts.totalShips}, relations=${result.counts.matchedRelations}/${result.counts.totalRelations}, knownStations=${result.counts.matchedKnownStations}/${result.counts.totalKnownStations}`);
    if (result.playerShips) {
      for (const ship of result.playerShips) {
        const crewTxt = ship.crew ? `${ship.crew.total} (svc=${ship.crew.service}, mar=${ship.crew.marines})` : `unavailable(${ship.crewStatus})`;
        const pilotTxt = ship.pilot ? `${ship.pilot.name || ship.pilot.id} (${ship.pilot.id})` : ship.pilotStatus;
        const cmdTxt = ship.commander ? `${ship.commander.name || ship.commander.code || ship.commander.id}` : ship.commanderStatus;
        console.log(`  SHIP ${ship.id} [${ship.code || '-'}] class=${ship.shipClass} purpose=${ship.purpose || ship.purposeStatus} sector=${ship.sector?.code || ship.sectorStatus} pilot=${pilotTxt} crew=${crewTxt} order=${ship.currentOrder?.order || ship.orderStatus} commander=${cmdTxt}`);
      }
    }
    if (result.playerRelations) {
      for (const rel of result.playerRelations) {
        console.log(`  REL ${rel.faction}: ui=${rel.uiValue} raw=${rel.rawValue} band=${rel.band}`);
      }
    }
    if (result.knownStations) {
      for (const st of result.knownStations) {
        const relTxt = st.ownerRelation ? `${st.ownerRelation.uiValue} (${st.ownerRelation.band})` : st.ownerRelationStatus;
        console.log(`  STATION ${st.id} [${st.code || '-'}] owner=${st.owner || 'unknown'} rel=${relTxt} sector=${st.sector?.code || st.sectorStatus} buyOffers=${st.buyOffers.length}`);
      }
    }
  }
  return 0;
}

main().then(
  code => { process.exitCode = code; },
  error => {
    console.error(`x4save-witness: ${safeValidationLog(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = 2;
  },
);
