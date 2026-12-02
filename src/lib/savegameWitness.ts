/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pure streaming X4 savegame witness parser (`#164`).
 * Extracts read-only test witnesses from uncompressed or gunzipped X4 save XML:
 *   1. Player-owned ships (id, name, purpose, pilot, crew counts, sector, current order, commander)
 *   2. Player faction relations (raw relation, exact Egosoft UI value [-30..+30], band, activeRanges)
 *   3. Known stations by owner with buy offers
 *
 * Missing data is never guessed — every field carries an explicit availability status.
 * Intentionally filesystem-free (`0` raw fs calls).
 */

import { StringDecoder } from 'node:string_decoder';

export type AvailabilityStatus<T extends string> = T | 'unavailable';

export interface SavegameUiRelation {
  rawValue: number;
  uiValue: number;
  band: string;
  activeRanges: string[];
}

export interface SavegameFactionRelation extends SavegameUiRelation {
  faction: string;
  boosterAmount: number | null;
  boosterRelation: number | null;
  boosterTime: number | null;
}

export interface SavegameSectorRef {
  id: string | null;
  code: string | null;
  macro: string | null;
  name: string | null;
  owner: string | null;
}

export interface SavegamePilotRef {
  id: string;
  name: string | null;
  code: string | null;
}

export interface SavegameCrewSummary {
  total: number;
  service: number;
  marines: number;
}

export interface SavegameOrderRef {
  id: string | null;
  order: string;
  state: string | null;
  isDefault: boolean;
}

export interface SavegameCommanderRef {
  id: string | null;
  code: string | null;
  name: string | null;
  entityClass: string | null;
  macro: string | null;
  owner: string | null;
}

export interface SavegamePlayerShip {
  id: string;
  code: string | null;
  name: string | null;
  shipClass: string;
  macro: string | null;
  purpose: string | null;
  purposeStatus: AvailabilityStatus<'resolved'>;
  pilot: SavegamePilotRef | null;
  pilotStatus: AvailabilityStatus<'assigned' | 'unassigned'>;
  crew: SavegameCrewSummary | null;
  crewStatus: AvailabilityStatus<'counted' | 'empty'>;
  sector: SavegameSectorRef | null;
  sectorStatus: AvailabilityStatus<'resolved'>;
  currentOrder: SavegameOrderRef | null;
  orderStatus: AvailabilityStatus<'active' | 'default-only' | 'none'>;
  commander: SavegameCommanderRef | null;
  commanderStatus: AvailabilityStatus<'assigned' | 'none'>;
  dockedInId: string | null;
}

export interface SavegameBuyOffer {
  id: string | null;
  ware: string;
  priceRaw: number | null;
  priceCr: number | null;
  amount: number | null;
  desired: number | null;
  flags: string[];
}

export interface SavegameKnownStation {
  id: string;
  code: string | null;
  name: string | null;
  macro: string | null;
  owner: string | null;
  sector: SavegameSectorRef | null;
  sectorStatus: AvailabilityStatus<'resolved'>;
  ownerRelation: SavegameUiRelation | null;
  ownerRelationStatus: AvailabilityStatus<'resolved'>;
  buyOffers: SavegameBuyOffer[];
}

export interface SavegameWitnessInfo {
  saveId: string | null;
  saveName: string | null;
  saveDate: string | null;
  saveVersion: string | null;
  gameVersion: string | null;
  gameTime: number | null;
  playerName: string | null;
  playerLocation: string | null;
  playerMoney: number | null;
}

export interface SavegameWitnessSnapshot {
  saveInfo: SavegameWitnessInfo;
  playerRelations: SavegameFactionRelation[];
  playerShips: SavegamePlayerShip[];
  knownStations: SavegameKnownStation[];
}

export interface SavegameWitnessParseOptions {
  resolveShipPurpose?: (macro: string) => string | null | undefined;
}

export interface SavegameWitnessQuery {
  section?: 'all' | 'ships' | 'relations' | 'stations';
  hasPilot?: boolean;
  minCrew?: number;
  maxCrew?: number;
  purpose?: string;
  shipClass?: string;
  sector?: string;
  hasCommander?: boolean;
  order?: string;
  faction?: string;
  band?: string;
  minUiValue?: number;
  maxUiValue?: number;
  owner?: string;
  ownerBand?: string;
  buysWare?: string;
  hasBuyOffers?: boolean;
  limit?: number;
}

export interface SavegameWitnessQueryResult {
  saveInfo: SavegameWitnessInfo;
  counts: {
    totalShips: number;
    matchedShips: number;
    totalRelations: number;
    matchedRelations: number;
    totalKnownStations: number;
    matchedKnownStations: number;
  };
  playerShips?: SavegamePlayerShip[];
  playerRelations?: SavegameFactionRelation[];
  knownStations?: SavegameKnownStation[];
}

/**
 * Exact Egosoft relation UI curve from `libraries/factions.xml`:
 *   - Linear for |r| <= 0.0032 (step = 0.00064 per UI point -> 0..5)
 *   - Piecewise log10 interpolation across:
 *     (0.0032, 5), (0.01, 10), (0.032, 15), (0.1, 20), (0.32, 25), (0.5, 27), (1.0, 30)
 */
const UI_CURVE_KNOTS: ReadonlyArray<readonly [number, number]> = [
  [0.0032, 5],
  [0.01, 10],
  [0.032, 15],
  [0.1, 20],
  [0.32, 25],
  [0.5, 27],
  [1.0, 30],
];

export function computeX4UiRelation(rawValue: number): SavegameUiRelation {
  const clamped = Number.isFinite(rawValue) ? Math.max(-1, Math.min(1, rawValue)) : 0;
  const abs = Math.abs(clamped);
  const sign = clamped < 0 ? -1 : 1;

  let uiMag: number;
  if (abs === 0) {
    uiMag = 0;
  } else if (abs <= UI_CURVE_KNOTS[0][0]) {
    uiMag = abs / 0.00064;
  } else if (abs >= 1) {
    uiMag = 30;
  } else {
    uiMag = 30;
    for (let i = 0; i < UI_CURVE_KNOTS.length - 1; i++) {
      const [r0, u0] = UI_CURVE_KNOTS[i];
      const [r1, u1] = UI_CURVE_KNOTS[i + 1];
      if (abs >= r0 && abs <= r1) {
        const log0 = Math.log10(r0);
        const log1 = Math.log10(r1);
        const t = (Math.log10(abs) - log0) / (log1 - log0);
        uiMag = u0 + t * (u1 - u0);
        break;
      }
    }
  }
  const rounded = Math.round(sign * uiMag);
  const uiValue = Object.is(rounded, -0) ? 0 : rounded;

  const band = clamped >= 0.5
    ? 'ally'
    : clamped >= 0.1
      ? 'member'
      : clamped >= 0.01
        ? 'friend'
        : clamped > -0.01
          ? 'neutral'
          : clamped > -0.1
            ? 'enemy'
            : clamped > -0.32
              ? 'killmilitary'
              : clamped > -1.0
                ? 'kill'
                : 'nemesis';

  const activeRanges: string[] = [];
  if (clamped >= 1) activeRanges.push('self');
  if (clamped >= 0.5) activeRanges.push('ally');
  if (clamped >= 0.1) activeRanges.push('member');
  if (clamped >= 0.01) activeRanges.push('friend');
  if (clamped >= -0.01 && clamped <= 0.01) activeRanges.push('neutral');
  if (clamped <= -0.01) activeRanges.push('enemy');
  if (clamped <= -0.1) activeRanges.push('killmilitary');
  if (clamped <= -0.32) activeRanges.push('kill');
  if (clamped <= -1.0) activeRanges.push('nemesis');

  return { rawValue: clamped, uiValue, band, activeRanges };
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return '\'';
      default: {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : _m;
      }
    }
  });
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrText)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function findTagEnd(buf: string, fromIndex: number): number {
  let quote: '"' | '\'' | null = null;
  for (let i = fromIndex; i < buf.length; i++) {
    const ch = buf[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === '\'') {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function isShipClass(entityClass: string): boolean {
  return entityClass.startsWith('ship_');
}

function finiteNumberOrNull(raw: string | undefined): number | null {
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

interface ShipBuilder {
  id: string;
  code: string | null;
  name: string | null;
  shipClass: string;
  macro: string | null;
  sector: SavegameSectorRef | null;
  dockedInId: string | null;
  sawControl: boolean;
  pilotComponentId: string | null;
  sawPeople: boolean;
  hasPeopleFillPercent: boolean;
  crewTotal: number;
  crewService: number;
  crewMarines: number;
  sawOrders: boolean;
  defaultOrder: SavegameOrderRef | null;
  activeOrder: SavegameOrderRef | null;
  commanderConnRef: string | null;
}

interface StationBuilder {
  id: string;
  code: string | null;
  name: string | null;
  macro: string | null;
  owner: string | null;
  sector: SavegameSectorRef | null;
  buyOffers: SavegameBuyOffer[];
}

interface ComponentFrame {
  entityClass: string;
  id: string | null;
  code: string | null;
  name: string | null;
  macro: string | null;
  owner: string | null;
  sectorRef: SavegameSectorRef | null;
  ship?: ShipBuilder;
  station?: StationBuilder;
  inControl: boolean;
  inPeople: boolean;
  inOrders: boolean;
  tradeDepth: number;
  inOffers: boolean;
  connectionKind: 'commander' | 'subordinates' | null;
}

const RELEVANT_TAGS = new Set([
  'save', 'game', 'player', 'faction', 'relation', 'booster',
  'component', 'control', 'post', 'people', 'person', 'orders',
  'order', 'connection', 'connected', 'subordinate', 'trade', 'offers',
]);

export async function parseSavegameWitnessStream(
  chunks: AsyncIterable<Buffer | string>,
  options: SavegameWitnessParseOptions = {},
): Promise<SavegameWitnessSnapshot> {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let inComment = false;
  let inCdata = false;

  const saveInfo: SavegameWitnessInfo = {
    saveId: null,
    saveName: null,
    saveDate: null,
    saveVersion: null,
    gameVersion: null,
    gameTime: null,
    playerName: null,
    playerLocation: null,
    playerMoney: null,
  };

  let inInfo = false;
  let inPlayerFaction = false;
  let inPlayerRelations = false;

  const relationByFaction = new Map<string, SavegameFactionRelation>();
  const componentStack: ComponentFrame[] = [];
  const npcById = new Map<string, SavegamePilotRef>();
  const ships: ShipBuilder[] = [];
  const stations: StationBuilder[] = [];
  const subordinatesConnMap = new Map<string, SavegameCommanderRef>();
  const componentSummaryById = new Map<string, SavegameCommanderRef>();
  const directCommanderBySubId = new Map<string, string>();

  const nearestSector = (): SavegameSectorRef | null => {
    for (let i = componentStack.length - 1; i >= 0; i--) {
      if (componentStack[i].entityClass === 'sector' && componentStack[i].sectorRef) {
        return componentStack[i].sectorRef!;
      }
    }
    return null;
  };

  const nearestDockedContainer = (): string | null => {
    for (let i = componentStack.length - 1; i >= 0; i--) {
      const f = componentStack[i];
      if ((f.entityClass === 'station' || isShipClass(f.entityClass)) && f.id) {
        return f.id;
      }
    }
    return null;
  };

  const handleTag = (rawTag: string) => {
    if (!rawTag || rawTag.startsWith('?') || rawTag.startsWith('!')) return;

    const isClose = rawTag.startsWith('/');
    const isSelfClose = !isClose && rawTag.endsWith('/');
    const body = (isClose ? rawTag.slice(1) : isSelfClose ? rawTag.slice(0, -1) : rawTag).trim();
    if (!body) return;

    const spaceIdx = body.search(/[\s/]/);
    const tagName = (spaceIdx === -1 ? body : body.slice(0, spaceIdx)).toLowerCase();

    if (tagName === 'info') {
      if (!isClose && !isSelfClose) inInfo = true;
      else if (isClose) inInfo = false;
      return;
    }

    if (!RELEVANT_TAGS.has(tagName)) return;

    if (isClose) {
      if (tagName === 'component') {
        componentStack.pop();
      } else if (tagName === 'faction') {
        inPlayerFaction = false;
        inPlayerRelations = false;
      } else if (tagName === 'relations' || (tagName === 'relation' && false)) {
        // handled on 'relations' if visited
      } else if (componentStack.length > 0) {
        const frame = componentStack[componentStack.length - 1];
        if (tagName === 'control') frame.inControl = false;
        else if (tagName === 'people') frame.inPeople = false;
        else if (tagName === 'orders') frame.inOrders = false;
        else if (tagName === 'offers') frame.inOffers = false;
        else if (tagName === 'trade' && frame.tradeDepth > 0) frame.tradeDepth--;
        else if (tagName === 'connection') frame.connectionKind = null;
      }
      if (tagName === 'relations') {
        inPlayerRelations = false;
      }
      return;
    }

    const attrText = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);
    const attrs = attrText ? parseAttributes(attrText) : {};

    if (tagName === 'save' && inInfo) {
      saveInfo.saveId = attrs.id ?? saveInfo.saveId;
      saveInfo.saveName = attrs.name ?? saveInfo.saveName;
      saveInfo.saveDate = attrs.date ?? saveInfo.saveDate;
      saveInfo.saveVersion = attrs.version ?? saveInfo.saveVersion;
      return;
    }
    if (tagName === 'game' && inInfo) {
      saveInfo.gameVersion = attrs.version ?? saveInfo.gameVersion;
      saveInfo.gameTime = finiteNumberOrNull(attrs.time) ?? saveInfo.gameTime;
      return;
    }
    if (tagName === 'player' && inInfo) {
      saveInfo.playerName = attrs.name ?? saveInfo.playerName;
      saveInfo.playerLocation = attrs.location ?? saveInfo.playerLocation;
      saveInfo.playerMoney = finiteNumberOrNull(attrs.money) ?? saveInfo.playerMoney;
      return;
    }

    if (tagName === 'faction') {
      inPlayerFaction = !isSelfClose && attrs.id === 'player';
      inPlayerRelations = false;
      return;
    }
    if (tagName === 'relations') {
      if (inPlayerFaction && !isSelfClose) inPlayerRelations = true;
      return;
    }
    if (tagName === 'relation' && inPlayerFaction) {
      const faction = (attrs.faction || '').trim();
      const rel = finiteNumberOrNull(attrs.relation);
      if (faction && rel !== null) {
        const existing = relationByFaction.get(faction);
        const ui = computeX4UiRelation(rel);
        relationByFaction.set(faction, {
          faction,
          ...ui,
          boosterAmount: existing?.boosterAmount ?? null,
          boosterRelation: existing?.boosterRelation ?? null,
          boosterTime: existing?.boosterTime ?? null,
        });
      }
      return;
    }
    if (tagName === 'booster' && inPlayerFaction) {
      const faction = (attrs.faction || '').trim();
      if (faction) {
        const existing = relationByFaction.get(faction);
        const baseUi = existing ?? computeX4UiRelation(finiteNumberOrNull(attrs.relation) ?? 0);
        relationByFaction.set(faction, {
          faction,
          rawValue: existing ? existing.rawValue : baseUi.rawValue,
          uiValue: existing ? existing.uiValue : baseUi.uiValue,
          band: existing ? existing.band : baseUi.band,
          activeRanges: existing ? existing.activeRanges : baseUi.activeRanges,
          boosterAmount: finiteNumberOrNull(attrs.amount) ?? existing?.boosterAmount ?? null,
          boosterRelation: finiteNumberOrNull(attrs.relation) ?? existing?.boosterRelation ?? null,
          boosterTime: finiteNumberOrNull(attrs.time) ?? existing?.boosterTime ?? null,
        });
      }
      return;
    }
    void inPlayerRelations;

    if (tagName === 'subordinate') {
      const subId = (attrs.subordinate || '').trim();
      const cmdId = (attrs.commander || '').trim();
      if (subId && cmdId && !directCommanderBySubId.has(subId)) {
        directCommanderBySubId.set(subId, cmdId);
      }
      return;
    }

    if (tagName === 'component') {
      const entityClass = (attrs.class || '').trim();
      const id = attrs.id || null;
      const code = attrs.code || null;
      const name = attrs.name || null;
      const macro = attrs.macro || null;
      const owner = attrs.owner || null;

      if (entityClass === 'npc' && id) {
        npcById.set(id, { id, name, code });
      }

      if (id && (entityClass === 'station' || isShipClass(entityClass))) {
        componentSummaryById.set(id, {
          id,
          code,
          name,
          entityClass,
          macro,
          owner,
        });
      }

      const sectorRef = entityClass === 'sector'
        ? { id, code, macro, name, owner }
        : null;

      let ship: ShipBuilder | undefined;
      if (isShipClass(entityClass) && owner === 'player' && id) {
        ship = {
          id,
          code,
          name,
          shipClass: entityClass,
          macro,
          sector: nearestSector(),
          dockedInId: nearestDockedContainer(),
          sawControl: false,
          pilotComponentId: null,
          sawPeople: false,
          hasPeopleFillPercent: false,
          crewTotal: 0,
          crewService: 0,
          crewMarines: 0,
          sawOrders: false,
          defaultOrder: null,
          activeOrder: null,
          commanderConnRef: null,
        };
        ships.push(ship);
      }

      let station: StationBuilder | undefined;
      if (entityClass === 'station' && id) {
        const knownToPlayer = owner === 'player'
          || attrs.known === '1'
          || (attrs.knownto ? attrs.knownto.split(/\s+/).includes('player') : false);
        if (knownToPlayer) {
          station = {
            id,
            code,
            name,
            macro,
            owner,
            sector: nearestSector(),
            buyOffers: [],
          };
          stations.push(station);
        }
      }

      if (!isSelfClose) {
        componentStack.push({
          entityClass,
          id,
          code,
          name,
          macro,
          owner,
          sectorRef,
          ship,
          station,
          inControl: false,
          inPeople: false,
          inOrders: false,
          tradeDepth: 0,
          inOffers: false,
          connectionKind: null,
        });
      }
      return;
    }

    if (componentStack.length === 0) return;
    const top = componentStack[componentStack.length - 1];

    if (tagName === 'control') {
      if (top.ship) top.ship.sawControl = true;
      if (!isSelfClose) top.inControl = true;
      return;
    }
    if (tagName === 'post' && top.ship && top.inControl) {
      if (attrs.id === 'aipilot' && attrs.component) {
        top.ship.pilotComponentId = attrs.component;
      }
      return;
    }
    if (tagName === 'people') {
      if (top.ship) {
        top.ship.sawPeople = true;
        if (attrs.fillpercent !== undefined) top.ship.hasPeopleFillPercent = true;
      }
      if (!isSelfClose) top.inPeople = true;
      return;
    }
    if (tagName === 'person' && top.ship && top.inPeople) {
      top.ship.crewTotal++;
      if (attrs.role === 'service') top.ship.crewService++;
      else if (attrs.role === 'marine') top.ship.crewMarines++;
      return;
    }
    if (tagName === 'orders') {
      if (top.ship) top.ship.sawOrders = true;
      if (!isSelfClose) top.inOrders = true;
      return;
    }
    if (tagName === 'order' && top.ship && top.inOrders) {
      const orderName = (attrs.order || '').trim();
      if (!orderName) return;
      const isDefault = attrs.default === '1';
      const entry: SavegameOrderRef = {
        id: attrs.id ?? null,
        order: orderName,
        state: attrs.state ?? null,
        isDefault,
      };
      if (isDefault) {
        if (!top.ship.defaultOrder) top.ship.defaultOrder = entry;
      } else if (!top.ship.activeOrder) {
        top.ship.activeOrder = entry;
      }
      return;
    }
    if (tagName === 'connection') {
      const connType = (attrs.connection || '').trim();
      if (connType === 'subordinates' && attrs.id && (top.entityClass === 'station' || isShipClass(top.entityClass))) {
        subordinatesConnMap.set(attrs.id, {
          id: top.id,
          code: top.code,
          name: top.name,
          entityClass: top.entityClass,
          macro: top.macro,
          owner: top.owner,
        });
      }
      if (!isSelfClose) {
        top.connectionKind = connType === 'commander' ? 'commander' : connType === 'subordinates' ? 'subordinates' : null;
      }
      return;
    }
    if (tagName === 'connected' && top.ship && top.connectionKind === 'commander') {
      if (attrs.connection && !top.ship.commanderConnRef) {
        top.ship.commanderConnRef = attrs.connection;
      }
      return;
    }
    if (tagName === 'trade' && top.station) {
      if (top.inOffers && attrs.buyer && attrs.ware) {
        const priceRaw = finiteNumberOrNull(attrs.price);
        top.station.buyOffers.push({
          id: attrs.id ?? null,
          ware: attrs.ware,
          priceRaw,
          priceCr: priceRaw !== null ? Number((priceRaw / 100).toFixed(2)) : null,
          amount: finiteNumberOrNull(attrs.amount),
          desired: finiteNumberOrNull(attrs.desired),
          flags: attrs.flags ? attrs.flags.split('|').filter(Boolean) : [],
        });
      }
      if (!isSelfClose) top.tradeDepth++;
      return;
    }
    if (tagName === 'offers' && top.station && top.tradeDepth > 0) {
      if (!isSelfClose) top.inOffers = true;
    }
  };

  const processBuffer = (final: boolean) => {
    let cursor = 0;
    while (cursor < buffer.length) {
      if (inComment) {
        const end = buffer.indexOf('-->', cursor);
        if (end === -1) {
          cursor = final ? buffer.length : Math.max(cursor, buffer.length - 3);
          break;
        }
        inComment = false;
        cursor = end + 3;
        continue;
      }
      if (inCdata) {
        const end = buffer.indexOf(']]>', cursor);
        if (end === -1) {
          cursor = final ? buffer.length : Math.max(cursor, buffer.length - 3);
          break;
        }
        inCdata = false;
        cursor = end + 3;
        continue;
      }
      const lt = buffer.indexOf('<', cursor);
      if (lt === -1) {
        cursor = buffer.length;
        break;
      }
      if (buffer.startsWith('<!--', lt)) {
        inComment = true;
        cursor = lt + 4;
        continue;
      }
      if (buffer.startsWith('<![CDATA[', lt)) {
        inCdata = true;
        cursor = lt + 9;
        continue;
      }
      // Wait for at least 9 chars if buffer ends mid-delimiter (`<!--` / `<![CDATA[`)
      if (!final && lt + 9 > buffer.length && (buffer.slice(lt).startsWith('<!') || buffer.slice(lt) === '<')) {
        cursor = lt;
        break;
      }
      // Track `<relations>` closing cleanly without inflating RELEVANT_TAGS.
      const gt = findTagEnd(buffer, lt + 1);
      if (gt === -1) {
        cursor = final ? buffer.length : lt;
        break;
      }
      const rawTag = buffer.slice(lt + 1, gt);
      if (rawTag === 'relations' || rawTag.startsWith('relations ')) {
        if (inPlayerFaction && !rawTag.endsWith('/')) inPlayerRelations = true;
      } else if (rawTag === '/relations') {
        inPlayerRelations = false;
      } else {
        handleTag(rawTag);
      }
      cursor = gt + 1;
    }
    buffer = cursor > 0 ? buffer.slice(cursor) : buffer;
  };

  for await (const chunk of chunks) {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    processBuffer(false);
  }
  buffer += decoder.end();
  processBuffer(true);

  const playerRelations = [...relationByFaction.values()].sort((a, b) => a.faction.localeCompare(b.faction, 'en'));

  const playerShips: SavegamePlayerShip[] = ships.map(ship => {
    const rawPurpose = ship.macro && options.resolveShipPurpose ? (options.resolveShipPurpose(ship.macro) ?? null) : null;
    const purpose = typeof rawPurpose === 'string' && rawPurpose.trim() ? rawPurpose.trim() : null;
    const purposeStatus: AvailabilityStatus<'resolved'> = purpose ? 'resolved' : 'unavailable';

    let pilot: SavegamePilotRef | null = null;
    let pilotStatus: AvailabilityStatus<'assigned' | 'unassigned'>;
    if (ship.pilotComponentId) {
      const npc = npcById.get(ship.pilotComponentId);
      if (npc) {
        pilot = npc;
        pilotStatus = 'assigned';
      } else {
        pilotStatus = 'unavailable';
      }
    } else if (ship.sawControl) {
      pilotStatus = 'unassigned';
    } else {
      pilotStatus = 'unavailable';
    }

    let crew: SavegameCrewSummary | null = null;
    let crewStatus: AvailabilityStatus<'counted' | 'empty'>;
    if (ship.crewTotal > 0) {
      crew = { total: ship.crewTotal, service: ship.crewService, marines: ship.crewMarines };
      crewStatus = 'counted';
    } else if (ship.sawPeople && !ship.hasPeopleFillPercent) {
      crew = { total: 0, service: 0, marines: 0 };
      crewStatus = 'empty';
    } else {
      crewStatus = 'unavailable';
    }

    const sector = ship.sector;
    const sectorStatus: AvailabilityStatus<'resolved'> = sector ? 'resolved' : 'unavailable';

    let currentOrder: SavegameOrderRef | null = null;
    let orderStatus: AvailabilityStatus<'active' | 'default-only' | 'none'>;
    if (ship.activeOrder) {
      currentOrder = ship.activeOrder;
      orderStatus = 'active';
    } else if (ship.defaultOrder) {
      currentOrder = ship.defaultOrder;
      orderStatus = 'default-only';
    } else if (ship.sawOrders) {
      orderStatus = 'none';
    } else {
      orderStatus = 'unavailable';
    }

    let commander: SavegameCommanderRef | null = null;
    let commanderStatus: AvailabilityStatus<'assigned' | 'none'>;
    if (ship.commanderConnRef) {
      const target = subordinatesConnMap.get(ship.commanderConnRef);
      if (target) {
        commander = target;
        commanderStatus = 'assigned';
      } else {
        commanderStatus = 'unavailable';
      }
    } else {
      const directId = directCommanderBySubId.get(ship.id);
      if (directId) {
        const target = componentSummaryById.get(directId);
        if (target) {
          commander = target;
          commanderStatus = 'assigned';
        } else {
          commanderStatus = 'unavailable';
        }
      } else {
        commanderStatus = 'none';
      }
    }

    return {
      id: ship.id,
      code: ship.code,
      name: ship.name,
      shipClass: ship.shipClass,
      macro: ship.macro,
      purpose,
      purposeStatus,
      pilot,
      pilotStatus,
      crew,
      crewStatus,
      sector,
      sectorStatus,
      currentOrder,
      orderStatus,
      commander,
      commanderStatus,
      dockedInId: ship.dockedInId,
    };
  });

  const knownStations: SavegameKnownStation[] = stations.map(st => {
    let ownerRelation: SavegameUiRelation | null = null;
    let ownerRelationStatus: AvailabilityStatus<'resolved'> = 'unavailable';
    if (st.owner === 'player') {
      ownerRelation = computeX4UiRelation(1);
      ownerRelationStatus = 'resolved';
    } else if (st.owner) {
      const rel = relationByFaction.get(st.owner);
      if (rel) {
        ownerRelation = {
          rawValue: rel.rawValue,
          uiValue: rel.uiValue,
          band: rel.band,
          activeRanges: rel.activeRanges,
        };
        ownerRelationStatus = 'resolved';
      }
    }
    return {
      id: st.id,
      code: st.code,
      name: st.name,
      macro: st.macro,
      owner: st.owner,
      sector: st.sector,
      sectorStatus: st.sector ? 'resolved' : 'unavailable',
      ownerRelation,
      ownerRelationStatus,
      buyOffers: st.buyOffers,
    };
  });

  return { saveInfo, playerRelations, playerShips, knownStations };
}

export async function parseSavegameWitnessXml(
  xml: string,
  options: SavegameWitnessParseOptions = {},
): Promise<SavegameWitnessSnapshot> {
  async function* singleChunk(): AsyncIterable<string> {
    yield xml;
  }
  return parseSavegameWitnessStream(singleChunk(), options);
}

function matchesText(candidate: string | null | undefined, needle: string): boolean {
  return typeof candidate === 'string' && candidate.toLowerCase().includes(needle.toLowerCase());
}

export function querySavegameWitness(
  snapshot: SavegameWitnessSnapshot,
  query: SavegameWitnessQuery = {},
): SavegameWitnessQueryResult {
  const section = query.section ?? 'all';
  const limit = query.limit !== undefined && query.limit > 0 ? query.limit : undefined;

  let matchedShips = snapshot.playerShips.filter(ship => {
    if (query.hasPilot !== undefined) {
      const hasPilot = ship.pilotStatus === 'assigned';
      if (ship.pilotStatus === 'unavailable' || hasPilot !== query.hasPilot) return false;
    }
    if (query.minCrew !== undefined) {
      if (ship.crew === null || ship.crew.total < query.minCrew) return false;
    }
    if (query.maxCrew !== undefined) {
      if (ship.crew === null || ship.crew.total > query.maxCrew) return false;
    }
    if (query.purpose !== undefined) {
      if (!ship.purpose || ship.purpose.toLowerCase() !== query.purpose.toLowerCase()) return false;
    }
    if (query.shipClass !== undefined) {
      if (ship.shipClass.toLowerCase() !== query.shipClass.toLowerCase()) return false;
    }
    if (query.sector !== undefined) {
      const s = ship.sector;
      if (!s || (!matchesText(s.code, query.sector) && !matchesText(s.macro, query.sector) && !matchesText(s.name, query.sector))) {
        return false;
      }
    }
    if (query.hasCommander !== undefined) {
      const hasCmd = ship.commanderStatus === 'assigned';
      if (ship.commanderStatus === 'unavailable' || hasCmd !== query.hasCommander) return false;
    }
    if (query.order !== undefined) {
      if (!ship.currentOrder || ship.currentOrder.order.toLowerCase() !== query.order.toLowerCase()) return false;
    }
    return true;
  });

  let matchedRelations = snapshot.playerRelations.filter(rel => {
    if (query.faction !== undefined && rel.faction.toLowerCase() !== query.faction.toLowerCase()) return false;
    if (query.band !== undefined) {
      const targetBand = query.band.toLowerCase();
      if (rel.band !== targetBand && !rel.activeRanges.includes(targetBand)) return false;
    }
    if (query.minUiValue !== undefined && rel.uiValue < query.minUiValue) return false;
    if (query.maxUiValue !== undefined && rel.uiValue > query.maxUiValue) return false;
    return true;
  });

  let matchedStations = snapshot.knownStations.filter(st => {
    if (query.owner !== undefined && st.owner?.toLowerCase() !== query.owner.toLowerCase()) return false;
    if (query.ownerBand !== undefined) {
      const targetBand = query.ownerBand.toLowerCase();
      const rel = st.ownerRelation;
      if (!rel || (rel.band !== targetBand && !rel.activeRanges.includes(targetBand))) return false;
    }
    if (query.sector !== undefined) {
      const s = st.sector;
      if (!s || (!matchesText(s.code, query.sector) && !matchesText(s.macro, query.sector) && !matchesText(s.name, query.sector))) {
        return false;
      }
    }
    if (query.hasBuyOffers !== undefined) {
      if ((st.buyOffers.length > 0) !== query.hasBuyOffers) return false;
    }
    if (query.buysWare !== undefined) {
      const wareLower = query.buysWare.toLowerCase();
      if (!st.buyOffers.some(offer => offer.ware.toLowerCase() === wareLower)) return false;
    }
    return true;
  });

  const totalMatchedShips = matchedShips.length;
  const totalMatchedRelations = matchedRelations.length;
  const totalMatchedStations = matchedStations.length;

  if (limit !== undefined) {
    matchedShips = matchedShips.slice(0, limit);
    matchedRelations = matchedRelations.slice(0, limit);
    matchedStations = matchedStations.slice(0, limit);
  }

  return {
    saveInfo: snapshot.saveInfo,
    counts: {
      totalShips: snapshot.playerShips.length,
      matchedShips: totalMatchedShips,
      totalRelations: snapshot.playerRelations.length,
      matchedRelations: totalMatchedRelations,
      totalKnownStations: snapshot.knownStations.length,
      matchedKnownStations: totalMatchedStations,
    },
    ...(section === 'all' || section === 'ships' ? { playerShips: matchedShips } : {}),
    ...(section === 'all' || section === 'relations' ? { playerRelations: matchedRelations } : {}),
    ...(section === 'all' || section === 'stations' ? { knownStations: matchedStations } : {}),
  };
}
