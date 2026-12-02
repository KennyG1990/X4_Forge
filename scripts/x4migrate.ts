#!/usr/bin/env tsx
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Simulation-first X4 version migration advisor CLI (`#157` gap #3).
 *
 * Usage:
 *   npm run migrate:mod -- <mod-dir> [--corpus <x4-reference-root>] [--preview-fixes] [--apply-fixes] [--fail-on-findings] [--json | --markdown] [--out <report-path>]
 *
 * Defaults to 100% read-only analysis (`0` files modified). Only `--apply-fixes` mutates
 * `<mod-dir>`, and ONLY after verifying `content.xml` exists, `--corpus` does not overlap
 * `<mod-dir>`, and every replacement parses cleanly with zero residual finding.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  buildMigrationAdvisorReport,
  renderMigrationAdvisorMarkdown,
  type MigrationDiffBreakage,
  type MigrationSchemaBreakage,
  type MigrationScriptPropertyBreakage,
} from '../src/lib/migrationAdvisor';
import { getReferenceCorpus } from '../src/lib/referenceCorpus';
import { isSameOrDescendant, pathsOverlap } from '../src/lib/pathRoles';
import { resolveXsdConfig } from '../src/lib/xsdParser';
import { flattenProjectValidation, loadProjectFromDisk, runProjectValidation } from '../src/server/projectValidation';

interface CliArgs {
  modDir: string;
  corpusRoot?: string;
  previewFixes: boolean;
  applyFixes: boolean;
  failOnFindings: boolean;
  format: 'markdown' | 'json';
  outPath?: string;
}

class CliUsageError extends Error {}

function usage(): string {
  return [
    'Usage:',
    '  x4migrate.ts <mod-dir> [--corpus <x4-reference-root>] [--preview-fixes] [--apply-fixes] [--fail-on-findings] [--json | --markdown] [--out <report-path>]',
  ].join('\n');
}

function parseArgs(argv: string[]): CliArgs {
  let modDir: string | undefined;
  let corpusRoot: string | undefined;
  let previewFixes = false;
  let applyFixes = false;
  let failOnFindings = false;
  let format: 'markdown' | 'json' = 'markdown';
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      throw new CliUsageError(usage());
    }
    if (arg === '--preview-fixes') {
      previewFixes = true;
      continue;
    }
    if (arg === '--apply-fixes') {
      applyFixes = true;
      continue;
    }
    if (arg === '--fail-on-findings') {
      failOnFindings = true;
      continue;
    }
    if (arg === '--json') {
      format = 'json';
      continue;
    }
    if (arg === '--markdown') {
      format = 'markdown';
      continue;
    }
    if (arg === '--corpus' || arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) {
        throw new CliUsageError(`Missing value for ${arg}.\n${usage()}`);
      }
      if (arg === '--corpus') corpusRoot = value;
      else outPath = value;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(`Unknown option "${arg}".\n${usage()}`);
    }
    if (modDir) {
      throw new CliUsageError(`Unexpected extra positional argument "${arg}".\n${usage()}`);
    }
    modDir = arg;
  }

  if (!modDir) {
    throw new CliUsageError(`Missing required <mod-dir>.\n${usage()}`);
  }
  return { modDir, corpusRoot, previewFixes, applyFixes, failOnFindings, format, outPath };
}

function loadAdvisorReport(modRoot: string, corpusRoot: string | undefined) {
  const prevRef = process.env.X4_REFERENCE_ROOT;
  const prevXsd = process.env.X4_XSD_PATH;
  try {
    if (corpusRoot) {
      process.env.X4_REFERENCE_ROOT = corpusRoot;
      const libsDir = path.join(corpusRoot, 'libraries');
      if (fs.existsSync(libsDir) && fs.statSync(libsDir).isDirectory()) {
        process.env.X4_XSD_PATH = libsDir;
      }
    }

    const loaded = loadProjectFromDisk(modRoot);
    const projectFiles = loaded.project.files
      .filter((file): file is { path: string; kind: typeof file.kind; content: string } => typeof file.content === 'string')
      .map(file => ({ path: file.path, content: file.content }));

    const contentFile = projectFiles.find(file => file.path.replace(/\\/g, '/').toLowerCase() === 'content.xml');
    let targetXsdChecked = false;
    let effectiveDiffsChecked = false;
    let scriptPropertiesChecked = false;
    const diffBreakages: MigrationDiffBreakage[] = [];
    const schemaBreakages: MigrationSchemaBreakage[] = [];
    const scriptPropertyBreakages: MigrationScriptPropertyBreakage[] = [];
    const coverageNotes: string[] = [];

    if (loaded.project.files.length > 0) {
      let references: { macros: Set<string>; wares: Set<string>; factions: Set<string>; sectors: Set<string>; aiScripts: Set<string> } | undefined;
      if (corpusRoot && fs.existsSync(path.join(corpusRoot, 'libraries'))) {
        try {
          const corpus = getReferenceCorpus(corpusRoot);
          references = corpus.references;
        } catch {
          coverageNotes.push('Corpus reference index was incomplete or unavailable; schema and embedded migration checks still ran.');
        }
      }

      const validation = runProjectValidation(loaded.project, {
        sourceRoot: modRoot,
        ...(references ? { references } : {}),
      });

      targetXsdChecked = validation.schema.mdAvailable || Boolean(validation.schema.aiscriptAvailable) || validation.schema.routed.some(r => r.domainAvailable);
      scriptPropertiesChecked = validation.scriptProperties.available;

      for (const file of validation.diffSimulation.files) {
        if (file.available) effectiveDiffsChecked = true;
        else coverageNotes.push(`No effective target found for <diff> file "${file.path}".`);
        for (const df of file.findings) {
          diffBreakages.push({
            filePath: file.path,
            severity: df.severity,
            code: df.code,
            message: df.message,
            ...(df.selector ? { selector: df.selector } : {}),
            ...(df.line !== undefined ? { line: df.line } : {}),
          });
        }
        for (const paf of file.postApplyFindings) {
          if (paf.severity === 'error' || paf.severity === 'warning') {
            diffBreakages.push({
              filePath: file.path,
              severity: paf.severity,
              code: paf.code,
              message: paf.message,
              ...(paf.line !== undefined ? { line: paf.line } : {}),
            });
          }
        }
      }

      for (const sf of validation.schema.findings) {
        if (sf.severity === 'error' || sf.severity === 'warning') {
          schemaBreakages.push({
            ...(sf.filePath ? { filePath: sf.filePath } : {}),
            severity: sf.severity,
            ...(sf.code ? { code: sf.code } : {}),
            message: sf.message,
            ...(sf.line !== undefined ? { line: sf.line } : {}),
          });
        }
      }

      for (const flat of flattenProjectValidation(validation)) {
        if (flat.code === 'scriptproperty.unknown' && flat.filePath) {
          scriptPropertyBreakages.push({
            filePath: flat.filePath,
            chain: flat.sourceRef || '',
            message: flat.message,
            line: flat.line ?? 1,
            column: flat.column ?? 1,
          });
        }
      }
    }

    if (!corpusRoot) {
      coverageNotes.push('No --corpus configured; embedded breaking-change rules ran while target XSD / <diff> simulation used configured defaults if available.');
    }

    return buildMigrationAdvisorReport({
      files: projectFiles,
      contentXml: contentFile?.content,
      diffBreakages,
      schemaBreakages,
      scriptPropertyBreakages,
      targetXsdChecked,
      effectiveDiffsChecked,
      scriptPropertiesChecked,
      coverageNotes,
    });
  } finally {
    if (prevRef === undefined) delete process.env.X4_REFERENCE_ROOT;
    else process.env.X4_REFERENCE_ROOT = prevRef;
    if (prevXsd === undefined) delete process.env.X4_XSD_PATH;
    else process.env.X4_XSD_PATH = prevXsd;
  }
}

function main(): number {
  let args: CliArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const modRoot = path.resolve(args.modDir);
  if (!fs.existsSync(modRoot) || !fs.statSync(modRoot).isDirectory()) {
    process.stderr.write(`Mod directory does not exist: ${modRoot}\n`);
    return 2;
  }

  let corpusRoot: string | undefined;
  if (args.corpusRoot) {
    const absCorpus = path.resolve(args.corpusRoot);
    if (!fs.existsSync(absCorpus) || !fs.statSync(absCorpus).isDirectory()) {
      process.stderr.write(`Corpus directory does not exist: ${absCorpus}\n`);
      return 2;
    }
    corpusRoot = absCorpus;
  } else {
    const resolved = resolveXsdConfig();
    if (resolved.x4ReferenceExists && resolved.x4ReferenceRoot) {
      corpusRoot = path.resolve(resolved.x4ReferenceRoot);
    }
  }

  if (corpusRoot && pathsOverlap(modRoot, corpusRoot)) {
    process.stderr.write('Refusing overlapping mod and reference corpus directories.\n');
    return 2;
  }

  if (args.applyFixes && !fs.existsSync(path.join(modRoot, 'content.xml'))) {
    process.stderr.write(`--apply-fixes requires content.xml inside ${modRoot}\n`);
    return 2;
  }

  let resolvedOutPath: string | undefined;
  if (args.outPath) {
    resolvedOutPath = path.resolve(args.outPath);
    if (isSameOrDescendant(resolvedOutPath, modRoot)) {
      process.stderr.write('Refusing --out path inside the scanned mod directory.\n');
      return 2;
    }
    if (corpusRoot && isSameOrDescendant(resolvedOutPath, corpusRoot)) {
      process.stderr.write('Refusing --out path inside the reference corpus directory.\n');
      return 2;
    }
  }

  let report = loadAdvisorReport(modRoot, corpusRoot);
  const appliedFiles: string[] = [];

  if (args.applyFixes && report.repairPlan.repairs.length > 0) {
    for (const repair of report.repairPlan.repairs) {
      const absTarget = path.resolve(modRoot, ...repair.filePath.split('/'));
      if (!isSameOrDescendant(absTarget, modRoot)) {
        process.stderr.write(`Refusing out-of-bounds repair target: ${repair.filePath}\n`);
        return 2;
      }
    }
    for (const repair of report.repairPlan.repairs) {
      const absTarget = path.resolve(modRoot, ...repair.filePath.split('/'));
      fs.writeFileSync(absTarget, repair.updatedContent, 'utf8');
      appliedFiles.push(repair.filePath);
    }
    report = loadAdvisorReport(modRoot, corpusRoot);
  }

  const outputPayload = {
    ...report,
    mode: args.applyFixes ? 'apply-fixes' : args.previewFixes ? 'preview-fixes' : 'analyze',
    appliedFiles,
  };

  const formatted = args.format === 'json'
    ? `${JSON.stringify(outputPayload, null, 2)}\n`
    : renderMigrationAdvisorMarkdown(report);

  if (resolvedOutPath) {
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, formatted, 'utf8');
  }
  process.stdout.write(formatted);

  if (args.failOnFindings && report.summary.totalBreakages > 0) {
    return 1;
  }
  return 0;
}

process.exit(main());
