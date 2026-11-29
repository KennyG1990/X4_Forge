/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Brain, PackageCheck, Boxes, Activity, Puzzle } from 'lucide-react';
import { ModWorkspace, PackageDiagnostic, generateMDXML } from '../types';
import { analyzeCueLineage } from '../lib/cueLineage';
import {
  buildBuiltinSeedPatterns,
  matchDeprecatedPatterns,
  type DeprecatedPatternMatch,
  type PatternDomain,
  type PatternRecord,
} from '../lib/patternLibrary';
import DiagnosticsHub from './DiagnosticsHub';
import PackageModDoctor from './PackageModDoctor';
import type { ValidationDeltaResult } from '../lib/validationDelta';
import type { WorkspaceValidationInputs } from '../lib/workspaceValidationInputs';
import PerformancePanel from './PerformancePanel';

interface DeprecatedPatternBannerProps {
  workspace: ModWorkspace;
  onOpenPatternLibrary?: (patternId?: string) => void;
}

export function DeprecatedPatternBanner({
  workspace,
  onOpenPatternLibrary,
}: DeprecatedPatternBannerProps) {
  const [patterns, setPatterns] = useState<PatternRecord[]>(() => buildBuiltinSeedPatterns());

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void fetch('/api/agent/patterns?includeSuperseded=true')
        .then(async res => (res.ok ? res.json() : null))
        .then((data: { ok?: boolean; patterns?: PatternRecord[] } | null) => {
          if (!cancelled && data?.ok && Array.isArray(data.patterns) && data.patterns.length > 0) {
            setPatterns(data.patterns);
          }
        })
        .catch(() => { /* keep local builtin seeds when offline */ });
    };
    load();
    window.addEventListener('forge-patterns-updated', load);
    return () => {
      cancelled = true;
      window.removeEventListener('forge-patterns-updated', load);
    };
  }, []);

  const domainCorpora = useMemo(() => {
    const mdText = generateMDXML(workspace);
    const luaParts: string[] = [];
    if (workspace.customLua) luaParts.push(workspace.customLua);
    for (const file of workspace.uiSourceFiles || []) {
      if (file.content) luaParts.push(file.content);
    }
    const aiParts: string[] = [];
    for (const script of workspace.aiScripts || []) {
      aiParts.push(script.name || '', script.initXml || '', script.onAbortXml || '');
    }
    const patchParts: string[] = [];
    for (const patch of workspace.xmlPatches || []) {
      patchParts.push(patch.sel || '', patch.content || '');
    }
    return [
      ['md', mdText],
      ['lua', luaParts.join('\n')],
      ['aiscript', aiParts.join('\n')],
      ['xmlpatch', patchParts.join('\n')],
    ] as ReadonlyArray<readonly [PatternDomain, string]>;
  }, [workspace]);

  const matches = useMemo(() => {
    const seen = new Set<string>();
    const combined: DeprecatedPatternMatch[] = [];
    for (const [domain, text] of domainCorpora) {
      for (const hit of matchDeprecatedPatterns(domain, text, patterns)) {
        if (!seen.has(hit.supersededPatternId)) {
          seen.add(hit.supersededPatternId);
          combined.push(hit);
        }
      }
    }
    return combined;
  }, [domainCorpora, patterns]);

  if (matches.length === 0) {
    return (
      <div
        data-testid="diagnostics-pattern-check-clean"
        className="mx-3 mt-2 shrink-0 flex items-center justify-between gap-2 rounded-md border border-white/[0.06] bg-[#11141a] px-2.5 py-1.5 text-[11px] text-[#94a3b8]"
      >
        <span className="inline-flex items-center gap-1.5">
          <Puzzle className="w-3 h-3 text-[#60a5fa]" />
          <span>Patterns: 0 deprecated matches</span>
        </span>
        <span className="font-mono text-[#64748b]">{patterns.length} checked</span>
      </div>
    );
  }

  return (
    <div
      data-testid="diagnostics-deprecated-patterns"
      className="mx-3 mt-2 shrink-0 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2.5 space-y-2 text-[11px] text-amber-100"
    >
      <div className="flex items-center gap-1.5 font-semibold text-amber-300">
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>Deprecated Pattern Hint ({matches.length})</span>
      </div>
      <div className="space-y-1.5">
        {matches.map((match, idx) => (
          <div
            key={`${match.supersededPatternId}-${idx}`}
            className="rounded border border-amber-500/25 bg-[#0c0e12]/80 p-2 space-y-1"
          >
            <div className="font-medium text-[#eef2f7]">
              Matched <span className="font-mono text-amber-300">{match.supersededTitle}</span>
              {match.canonicalTitle ? (
                <> → use <span className="font-semibold text-emerald-300">{match.canonicalTitle}</span></>
              ) : null}
            </div>
            {match.rationale && (
              <div className="text-[#a0aab8] leading-snug">{match.rationale}</div>
            )}
            <button
              type="button"
              data-testid="diagnostics-open-canonical-pattern"
              onClick={() => onOpenPatternLibrary?.(match.canonicalPatternId || match.supersededPatternId)}
              className="mt-1 px-2 py-1 rounded border border-[#3b82f6]/45 bg-[#3b82f6]/15 hover:bg-[#3b82f6]/25 text-[11px] font-medium text-[#93c5fd] cursor-pointer"
            >
              View Canonical
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

interface DiagnosticsCenterProps {
  workspace: ModWorkspace;
  setWorkspace: React.Dispatch<React.SetStateAction<ModWorkspace>>;
  saveCheckpoint?: (customTarget?: ModWorkspace) => void;
  modWorkspacePath: string;
  setWorkspaceView?: (view: any) => void;
  diagnostics: PackageDiagnostic[];
  diagnosticSource: 'checking' | 'project' | 'local';
  validationDelta?: ValidationDeltaResult | null;
  validationInputs?: WorkspaceValidationInputs;
  /** Jump to the Cues tab (the cue-health summary deep-links there). */
  onOpenCues?: () => void;
  /** A4.10 — gates the optional AI-polish affordance in the Scripts (MDScanner) view. */
  aiEnabled?: boolean;
  scope: DiagnosticsScope;
  onScopeChange: (scope: DiagnosticsScope) => void;
  onSuppressionCommitted?: (sourceHash: string) => void;
  onReloadFromDisk?: () => void;
  diskSyncBusy?: boolean;
  canReloadFromDisk?: boolean;
  onOpenPatternLibrary?: (patternId?: string) => void;
}

export type DiagnosticsScope = 'scripts' | 'package' | 'install' | 'performance';

const SCOPES: { id: DiagnosticsScope; label: string; icon: typeof Brain; activeClass: string }[] = [
  { id: 'package', label: 'Validation', icon: PackageCheck, activeClass: 'bg-blue-500/15 text-blue-200 border-blue-500/35' },
  { id: 'install', label: 'Mod Conflicts', icon: Boxes, activeClass: 'bg-blue-500/15 text-blue-200 border-blue-500/35' },
  { id: 'scripts', label: 'Scripts', icon: Brain, activeClass: 'bg-blue-500/15 text-blue-200 border-blue-500/35' },
  { id: 'performance', label: 'Performance', icon: Activity, activeClass: 'bg-blue-500/15 text-blue-200 border-blue-500/35' },
];

export default function DiagnosticsCenter({
  workspace,
  diagnostics,
  diagnosticSource,
  setWorkspaceView,
  validationInputs,
  validationDelta,
  onOpenCues,
  aiEnabled = false,
  scope,
  onScopeChange,
  onSuppressionCommitted,
  onReloadFromDisk,
  diskSyncBusy = false,
  canReloadFromDisk = false,
  onOpenPatternLibrary,
}: DiagnosticsCenterProps) {
  const handleOpenPattern = (patternId?: string) => {
    if (onOpenPatternLibrary) {
      onOpenPatternLibrary(patternId);
      return;
    }
    setWorkspaceView?.('wiki');
    window.dispatchEvent(new CustomEvent('open-pattern-library', { detail: { patternId } }));
  };

  return (
    <div className="flex flex-col h-full min-h-0 bg-[#0c0e12]">
      {/* Scope selector */}
      <div className="grid grid-cols-2 border-b border-white/[0.08] bg-[#11141a] gap-1 px-2 py-1.5 shrink-0 font-sans">
        {SCOPES.map(s => {
          const Icon = s.icon;
          const active = scope === s.id;
          return (
            <button
              key={s.id}
              data-testid={`diagnostics-scope-${s.id}`}
              aria-pressed={active}
              onClick={() => onScopeChange(s.id)}
              title={`${s.label} Diagnostics`}
              className={`min-w-0 px-2 py-1 rounded text-[11px] font-medium transition-colors flex items-center gap-1.5 cursor-pointer border ${
                active ? s.activeClass : 'text-slate-400 hover:text-slate-200 hover:bg-white/5 border-transparent'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{s.label}</span>
            </button>
          );
        })}
      </div>

      {/* Scope viewport */}
      <div className="flex-1 overflow-hidden min-h-0">
        {scope === 'performance' && <PerformancePanel />}
        {scope === 'scripts' && (
          <DiagnosticsHub
            workspace={workspace}
            aiEnabled={aiEnabled}
          />
        )}

        {scope === 'package' && (
          <div className="flex flex-col h-full min-h-0 overflow-hidden">
            {/* Cue health SUMMARY only — the full tree lives in the CUES tab. */}
            {(() => {
              const lf = analyzeCueLineage(workspace.nodes || [], workspace.links || []).findings;
              const errs = lf.filter(f => f.severity === 'error').length;
              const warns = lf.filter(f => f.severity === 'warning').length;
              return (
                <button
                  onClick={onOpenCues}
                  className={`mx-3 mt-3 shrink-0 flex items-center justify-between gap-2 rounded-lg border p-2.5 font-sans text-[11px] cursor-pointer transition-colors hover:bg-white/5 ${
                    errs > 0 ? 'border-red-500/30 bg-red-500/5 text-red-300'
                      : warns > 0 ? 'border-amber-500/30 bg-amber-500/5 text-amber-300'
                        : 'border-emerald-500/25 bg-emerald-500/5 text-emerald-300'
                  }`}
                  title="Open the cue tree (navigate, diagnose, bind live game log)"
                >
                  <span className="font-semibold">Cue health</span>
                  <span className="font-mono">{errs > 0 || warns > 0 ? `${errs} error(s) · ${warns} warning(s)` : 'clean'} → Cues tab</span>
                </button>
              );
            })()}
            <DeprecatedPatternBanner workspace={workspace} onOpenPatternLibrary={handleOpenPattern} />
            <div className="flex-1 min-h-0 overflow-hidden">
              <PackageModDoctor
                workspace={workspace}
                diagnostics={diagnostics}
                diagnosticSource={diagnosticSource}
                validationInputs={validationInputs}
                validationDelta={validationDelta}
                focus="package"
                aiEnabled={aiEnabled}
                onSuppressionCommitted={onSuppressionCommitted}
                onReloadFromDisk={onReloadFromDisk}
                diskSyncBusy={diskSyncBusy}
                canReloadFromDisk={canReloadFromDisk}
              />
            </div>
          </div>
        )}

        {scope === 'install' && (
          <PackageModDoctor
            workspace={workspace}
            diagnostics={diagnostics}
            diagnosticSource={diagnosticSource}
            validationDelta={validationDelta}
            focus="install"
            onSuppressionCommitted={onSuppressionCommitted}
          />
        )}
      </div>
    </div>
  );
}
