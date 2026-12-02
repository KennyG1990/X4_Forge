/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  CheckCircle2,
  ExternalLink,
  GitCompare,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  Table2,
} from 'lucide-react';
import type { ModWorkspace } from '../types';
import {
  BALANCE_MACRO_PRESETS,
  BALANCE_TABLE_RULE_ID,
  buildBalanceTablePatchPlan,
  extractBalanceTableRows,
  getBalanceSchema,
  mergeBalanceTablePatches,
  queryBalanceTableRows,
  type BalanceCellEditInput,
  type BalancePatchPlan,
  type BalanceSourceDocument,
  type BalanceTableDomain,
  type BalanceWorkspaceAuthority,
  type MacroPresetId,
} from '../lib/balanceTableEditor';
import type { BulkWorkspaceBinding } from './BulkTransformPanel';
import { toast } from '../lib/uiDialogs';

interface BalanceTablePanelProps {
  workspace: ModWorkspace;
  setWorkspace: React.Dispatch<React.SetStateAction<ModWorkspace>>;
  readWorkspaceBinding: () => BulkWorkspaceBinding;
  saveCheckpoint?: (customTarget?: ModWorkspace) => void;
  initialDomain?: BalanceTableDomain;
  onInspectSinglePatch?: (targetFile: string) => void;
}

const MAX_MACRO_FILES = 100;
const PAGE_SIZE = 75;

function logicalCorpusPath(raw: string): string {
  const parts = String(raw || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[0]?.toLowerCase() === 'extensions' && parts.length > 2 ? parts.slice(2).join('/') : parts.join('/');
}

function editMapKey(rowKey: string, columnId: string): string {
  return `${rowKey}\0${columnId}`;
}

export default function BalanceTablePanel({
  workspace,
  setWorkspace,
  readWorkspaceBinding,
  saveCheckpoint,
  initialDomain = 'wares',
  onInspectSinglePatch,
}: BalanceTablePanelProps) {
  const [domain, setDomain] = useState<BalanceTableDomain>(initialDomain);
  const [macroPresetId, setMacroPresetId] = useState<MacroPresetId>('ships_s');
  const [documents, setDocuments] = useState<BalanceSourceDocument[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [modifiedOnly, setModifiedOnly] = useState<boolean>(false);
  const [sortColumnId, setSortColumnId] = useState<string>('id');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState<number>(0);

  const [draftEdits, setDraftEdits] = useState<Map<string, BalanceCellEditInput>>(new Map());
  const [previewPlan, setPreviewPlan] = useState<BalancePatchPlan | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setDomain(initialDomain);
  }, [initialDomain]);

  const readAuthority = useCallback((): BalanceWorkspaceAuthority => {
    const binding = readWorkspaceBinding();
    return {
      workspaceId: binding.workspaceId,
      authorityEpoch: binding.authorityEpoch,
      selectionRevision: window.__X4_WORKSPACE_CONTEXT__?.getSelectionRevision() ?? -1,
      pending: binding.pending,
    };
  }, [readWorkspaceBinding]);

  const loadCorpus = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setLoadError(null);
    setDocuments([]);
    setPreviewPlan(null);
    setApplyError(null);

    try {
      if (domain === 'wares' || domain === 'jobs') {
        const targetFile = domain === 'wares' ? 'libraries/wares.xml' : 'libraries/jobs.xml';
        const res = await fetch(`/api/reference/effective-file?path=${encodeURIComponent(targetFile)}`, {
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `Failed to load ${targetFile} (${res.status})`);
        }
        const sourceSignature = String(data.signature || '');
        if (!sourceSignature) {
          throw new Error(`Reference response for ${targetFile} did not include a sourceSignature.`);
        }
        if (controller.signal.aborted) return;
        setDocuments([{
          targetFile,
          sourceSignature,
          xml: String(data.content || ''),
        }]);
      } else {
        const preset = BALANCE_MACRO_PRESETS.find(p => p.id === macroPresetId) ?? BALANCE_MACRO_PRESETS[0];
        const manifestRes = await fetch(
          `/api/reference/manifest?q=${encodeURIComponent(preset.pathPrefix)}&extension=xml&limit=200`,
          { signal: controller.signal },
        );
        const manifestData = await manifestRes.json().catch(() => ({}));
        if (!manifestRes.ok) {
          throw new Error(manifestData.error || `Failed to list ${preset.label} macros (${manifestRes.status})`);
        }
        const files = Array.isArray(manifestData.files) ? manifestData.files : [];
        const uniquePaths = Array.from(
          new Set<string>(
            files
              .map((entry: { path?: string }) => logicalCorpusPath(String(entry.path || '')))
              .filter((p: string) => {
                const lower = p.toLowerCase();
                const prefix = `${preset.pathPrefix.toLowerCase()}/`;
                if (!lower.startsWith(prefix) || !lower.endsWith('.xml')) return false;
                const base = lower.slice(lower.lastIndexOf('/') + 1);
                return base.startsWith(preset.filePrefix.toLowerCase());
              }),
          ),
        )
          .sort((a, b) => a.localeCompare(b))
          .slice(0, MAX_MACRO_FILES);

        const loadedDocs: BalanceSourceDocument[] = [];
        let nextIdx = 0;
        const workerCount = Math.min(8, Math.max(1, uniquePaths.length));
        const worker = async () => {
          while (!controller.signal.aborted && nextIdx < uniquePaths.length) {
            const idx = nextIdx;
            nextIdx += 1;
            const relPath = uniquePaths[idx];
            const res = await fetch(`/api/reference/effective-file?path=${encodeURIComponent(relPath)}`, {
              signal: controller.signal,
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data?.signature || typeof data?.content !== 'string') continue;
            loadedDocs.push({
              targetFile: relPath,
              sourceSignature: String(data.signature),
              xml: data.content,
            });
          }
        };
        await Promise.all(Array.from({ length: workerCount }, worker));
        if (controller.signal.aborted) return;
        loadedDocs.sort((a, b) => a.targetFile.localeCompare(b.targetFile));
        setDocuments(loadedDocs);
      }
    } catch (error) {
      if ((error as Error).name === 'AbortError') return;
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [domain, macroPresetId]);

  useEffect(() => {
    void loadCorpus();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadCorpus, reloadNonce]);

  const existingPatches = useMemo(() => workspace.xmlPatches || [], [workspace.xmlPatches]);
  const schema = useMemo(
    () => getBalanceSchema(domain, domain === 'macros' ? macroPresetId : undefined),
    [domain, macroPresetId],
  );

  const allRows = useMemo(
    () => extractBalanceTableRows({
      domain,
      macroPresetId: domain === 'macros' ? macroPresetId : undefined,
      documents,
      existingPatches,
    }),
    [domain, macroPresetId, documents, existingPatches],
  );

  const dirtyRowKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const edit of draftEdits.values()) {
      keys.add(edit.rowKey);
    }
    return keys;
  }, [draftEdits]);

  const sortedRows = useMemo(
    () => queryBalanceTableRows({
      rows: allRows,
      searchQuery,
      modifiedOnly,
      dirtyRowKeys,
      sortColumnId,
      sortDirection,
    }),
    [allRows, searchQuery, modifiedOnly, dirtyRowKeys, sortColumnId, sortDirection],
  );

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageRows = useMemo(
    () => sortedRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [sortedRows, safePage],
  );

  useEffect(() => {
    setPage(0);
  }, [domain, macroPresetId, searchQuery, modifiedOnly, sortColumnId, sortDirection]);

  const switchDomain = (next: BalanceTableDomain) => {
    if (next === domain) return;
    setDomain(next);
    setSortColumnId('id');
    setSortDirection('asc');
    setDraftEdits(new Map());
    setPreviewPlan(null);
    setApplyError(null);
  };

  const switchMacroPreset = (next: MacroPresetId) => {
    if (next === macroPresetId) return;
    setMacroPresetId(next);
    setSortColumnId('id');
    setSortDirection('asc');
    setDraftEdits(new Map());
    setPreviewPlan(null);
    setApplyError(null);
  };

  const toggleSort = (colId: string) => {
    if (sortColumnId === colId) {
      setSortDirection(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumnId(colId);
      setSortDirection('asc');
    }
  };

  const updateCellDraft = (rowKey: string, targetFile: string, sourceSignature: string, baseValue: string, activePatchValue: string | undefined, columnId: string, nextValue: string) => {
    const key = editMapKey(rowKey, columnId);
    const currentEffective = activePatchValue ?? baseValue;
    setDraftEdits(prev => {
      const copy = new Map(prev);
      if (nextValue.trim() === currentEffective.trim()) {
        copy.delete(key);
      } else {
        copy.set(key, {
          rowKey,
          targetFile,
          columnId,
          newValue: nextValue,
          expectedSourceSignature: sourceSignature,
          expectedBaseValue: baseValue,
        });
      }
      return copy;
    });
    setPreviewPlan(null);
    setApplyError(null);
  };

  const resetEdits = () => {
    setDraftEdits(new Map());
    setPreviewPlan(null);
    setApplyError(null);
  };

  const runPreview = () => {
    setApplyError(null);
    const plan = buildBalanceTablePatchPlan({
      domain,
      macroPresetId: domain === 'macros' ? macroPresetId : undefined,
      documents,
      existingPatches,
      edits: Array.from(draftEdits.values()),
      authority: readAuthority(),
    });
    setPreviewPlan(plan);
  };

  const applyPlan = () => {
    if (!previewPlan || !previewPlan.ok) return;
    setApplyError(null);
    const merged = mergeBalanceTablePatches({
      existingPatches: workspace.xmlPatches || [],
      plan: previewPlan,
      currentAuthority: readAuthority(),
    });
    if (merged.ok === false) {
      setApplyError(merged.error);
      toast(merged.error, 'error');
      return;
    }
    saveCheckpoint?.(workspace);
    setWorkspace(prev => ({ ...prev, xmlPatches: merged.patches }));
    setDraftEdits(new Map());
    setPreviewPlan(null);
    toast(
      `Applied ${merged.upsertedCount} table patch(es)${merged.removedCount ? ` and reverted ${merged.removedCount}` : ''} into XML Patch Workbench.`,
      'success',
    );
  };

  const cellFindingMap = useMemo(() => {
    const map = new Map<string, string>();
    if (!previewPlan) return map;
    for (const f of previewPlan.findings) {
      if (f.rowKey && f.columnId) {
        map.set(editMapKey(f.rowKey, f.columnId), `${f.code}: ${f.message}`);
      }
    }
    return map;
  }, [previewPlan]);

  const balanceOwnedCount = useMemo(
    () => existingPatches.filter(p => p.generatedRuleId === BALANCE_TABLE_RULE_ID).length,
    [existingPatches],
  );

  const renderSortIcon = (colId: string) => {
    if (sortColumnId !== colId) return <ArrowUpDown className="w-3 h-3 opacity-45 shrink-0" />;
    return sortDirection === 'asc'
      ? <ArrowUp className="w-3 h-3 text-blue-300 shrink-0" />
      : <ArrowDown className="w-3 h-3 text-blue-300 shrink-0" />;
  };

  return (
    <div id="balance_table_panel" className="flex-1 min-h-0 flex flex-col bg-[#0c0e12] text-[#eef2f7] overflow-hidden">
      <div className="border-b border-[#262c36] bg-[#141820] px-3 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-300">
            <Table2 className="w-4 h-4 shrink-0" />
            <span>Balance Grid</span>
          </div>
          <div className="flex rounded border border-[#262c36] bg-[#090b0f] p-0.5 text-[11px]">
            {([
              ['wares', 'Wares'],
              ['jobs', 'Jobs'],
              ['macros', 'Macros'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                data-testid={`balance-domain-${id}`}
                onClick={() => switchDomain(id)}
                className={`px-2.5 py-1 rounded font-medium cursor-pointer ${
                  domain === id ? 'bg-blue-500/20 text-blue-200 font-semibold' : 'text-[#a0aab8] hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {domain === 'macros' && (
            <select
              data-testid="balance-macro-preset"
              value={macroPresetId}
              onChange={e => switchMacroPreset(e.target.value as MacroPresetId)}
              className="rounded border border-[#262c36] bg-[#090b0f] px-2.5 py-1 text-[11px] text-[#eef2f7]"
            >
              {BALANCE_MACRO_PRESETS.map(preset => (
                <option key={preset.id} value={preset.id}>{preset.label}</option>
              ))}
            </select>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-[#687385] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              data-testid="balance-table-search"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder={`Filter ${domain} (id, race, group…)`}
              className="w-56 rounded border border-[#262c36] bg-[#090b0f] pl-7 pr-2.5 py-1 text-[11px] text-[#eef2f7] focus:border-blue-500 focus:outline-none"
            />
          </div>

          <label className="flex items-center gap-1.5 rounded border border-[#262c36] bg-[#090b0f] px-2.5 py-1 text-[11px] text-[#a0aab8] cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="balance-table-modified-only"
              checked={modifiedOnly}
              onChange={e => setModifiedOnly(e.target.checked)}
              className="accent-blue-500"
            />
            Modified only
          </label>

          <button
            type="button"
            onClick={resetEdits}
            disabled={draftEdits.size === 0}
            className="flex items-center gap-1 rounded border border-[#262c36] bg-[#171b23] px-2.5 py-1 text-[11px] text-[#a0aab8] hover:text-white disabled:opacity-40 cursor-pointer"
          >
            <RotateCcw className="w-3 h-3" />
            Reset ({draftEdits.size})
          </button>

          <button
            type="button"
            onClick={() => setReloadNonce(n => n + 1)}
            disabled={loading}
            className="flex items-center gap-1 rounded border border-[#262c36] bg-[#171b23] px-2.5 py-1 text-[11px] text-[#a0aab8] hover:text-white disabled:opacity-40 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            Reload corpus
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {loadError && (
            <div className="m-3 flex items-center gap-2 rounded border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{loadError}</span>
            </div>
          )}

          {loading ? (
            <div className="flex-1 grid place-items-center text-xs text-[#a0aab8]">
              <div className="flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                <span>Loading effective {domain} corpus…</span>
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 overflow-auto custom-scrollbar">
              <table className="w-full border-collapse text-left text-[11px] font-mono">
                <thead className="sticky top-0 z-10 bg-[#141820] border-b border-[#262c36] text-[#a0aab8]">
                  <tr>
                    {schema.contextColumns.map(col => (
                      <th key={col.id} className="px-2.5 py-2 whitespace-nowrap font-semibold">
                        <button
                          type="button"
                          data-testid={`balance-sort-${col.id}`}
                          onClick={() => toggleSort(col.id)}
                          className="flex items-center gap-1 hover:text-white cursor-pointer"
                        >
                          <span>{col.label}</span>
                          {renderSortIcon(col.id)}
                        </button>
                      </th>
                    ))}
                    {schema.numericColumns.map(col => (
                      <th key={col.id} className="px-2.5 py-2 whitespace-nowrap font-semibold">
                        <button
                          type="button"
                          data-testid={`balance-sort-${col.id}`}
                          onClick={() => toggleSort(col.id)}
                          className="flex items-center gap-1 hover:text-white cursor-pointer"
                        >
                          <span>{col.label}</span>
                          {renderSortIcon(col.id)}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {pageRows.length === 0 ? (
                    <tr>
                      <td
                        colSpan={schema.contextColumns.length + schema.numericColumns.length}
                        className="px-4 py-8 text-center text-[#687385]"
                      >
                        {allRows.length === 0
                          ? 'No effective XML rows loaded for this category. Configure an X4 reference corpus in Directory Settings.'
                          : 'No rows match the active filter.'}
                      </td>
                    </tr>
                  ) : pageRows.map(row => (
                    <tr
                      key={row.rowKey}
                      className={`border-b border-white/[0.06] hover:bg-white/[0.03] ${
                        dirtyRowKeys.has(row.rowKey) ? 'bg-blue-500/[0.05]' : row.hasActivePatch ? 'bg-emerald-500/[0.04]' : ''
                      }`}
                    >
                      {schema.contextColumns.map(col => (
                        <td
                          key={col.id}
                          className={`px-2.5 py-1.5 whitespace-nowrap ${
                            col.id === 'id' ? 'text-[#eef2f7] font-semibold max-w-[220px] truncate' : 'text-[#a0aab8] max-w-[130px] truncate'
                          }`}
                          title={`${col.id === 'id' ? `${row.entityId} (${row.targetFile})` : row.context[col.id] || ''}`}
                        >
                          {col.id === 'id' ? row.entityId : (row.context[col.id] || '—')}
                        </td>
                      ))}
                      {schema.numericColumns.map(col => {
                        const cell = row.cells[col.id];
                        if (!cell || !cell.available) {
                          return <td key={col.id} className="px-2.5 py-1.5 text-[#525b6b]">—</td>;
                        }
                        const dKey = editMapKey(row.rowKey, col.id);
                        const draft = draftEdits.get(dKey);
                        const activeOrBase = cell.activePatchValue ?? cell.baseValue;
                        const displayVal = draft ? draft.newValue : activeOrBase;
                        const cellErr = cellFindingMap.get(dKey);
                        const isDirty = Boolean(draft);
                        const isPatched = cell.activePatchValue !== undefined && !isDirty;

                        return (
                          <td key={col.id} className="px-1.5 py-1 whitespace-nowrap">
                            <div className="flex items-center gap-1">
                              <input
                                type="text"
                                data-testid={`balance-cell-${row.entityId}-${col.id}`}
                                value={displayVal}
                                placeholder={cell.hadAttrInBase ? cell.baseValue : 'unset'}
                                onChange={e => updateCellDraft(
                                  row.rowKey,
                                  row.targetFile,
                                  row.sourceSignature,
                                  cell.baseValue,
                                  cell.activePatchValue,
                                  col.id,
                                  e.target.value,
                                )}
                                title={
                                  cellErr
                                  || `${cell.effectiveSelector || ''}\nBase: ${cell.hadAttrInBase ? cell.baseValue : '(absent)'}${cell.activePatchValue !== undefined ? `\nPatched: ${cell.activePatchValue}` : ''}`
                                }
                                className={`w-24 rounded border px-1.5 py-1 text-[11px] text-[#eef2f7] focus:outline-none ${
                                  cellErr
                                    ? 'border-rose-500 bg-rose-500/15'
                                    : isDirty
                                      ? 'border-blue-400 bg-blue-500/15'
                                      : isPatched
                                        ? 'border-emerald-500/60 bg-emerald-500/10'
                                        : 'border-[#262c36] bg-[#090b0f] focus:border-blue-500'
                                }`}
                              />
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="border-t border-[#262c36] bg-[#141820] px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#a0aab8] shrink-0">
            <div>
              Showing <span className="text-[#eef2f7] font-semibold">{pageRows.length}</span> of{' '}
              <span className="text-[#eef2f7] font-semibold">{sortedRows.length}</span> row(s)
              {draftEdits.size > 0 && <span className="ml-2 text-blue-300">· {draftEdits.size} pending cell edit(s)</span>}
              {balanceOwnedCount > 0 && <span className="ml-2 text-emerald-300">· {balanceOwnedCount} active workspace patch(es)</span>}
            </div>
            {totalPages > 1 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={safePage === 0}
                  onClick={() => setPage(p => Math.max(0, p - 1))}
                  className="rounded border border-[#262c36] bg-[#090b0f] px-2 py-0.5 disabled:opacity-35 cursor-pointer"
                >
                  Prev
                </button>
                <span>Page {safePage + 1} / {totalPages}</span>
                <button
                  type="button"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                  className="rounded border border-[#262c36] bg-[#090b0f] px-2 py-0.5 disabled:opacity-35 cursor-pointer"
                >
                  Next
                </button>
              </div>
            )}
          </div>
        </div>

        <aside className="w-[380px] xl:w-[430px] shrink-0 border-l border-[#262c36] bg-[#11141a] flex flex-col overflow-hidden">
          <div className="border-b border-[#262c36] bg-[#141820] px-3 py-2 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[#eef2f7]">
              <GitCompare className="w-4 h-4 text-emerald-400" />
              <span>Diff Patch Preview</span>
            </div>
            <button
              type="button"
              data-testid="balance-preview-btn"
              onClick={runPreview}
              disabled={loading || draftEdits.size === 0}
              className="rounded border border-blue-500/40 bg-blue-500/15 px-2.5 py-1 text-[11px] font-semibold text-blue-200 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer"
            >
              Preview Diff Patch
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar p-3 space-y-3" data-testid="balance-diff-preview">
            {applyError && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-300 flex gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>{applyError}</span>
              </div>
            )}

            {!previewPlan ? (
              <div className="text-xs text-[#687385] leading-relaxed">
                Edit cells inline on the left, then click <span className="text-blue-300 font-semibold">Preview Diff Patch</span> to simulate minimal X4 &lt;diff&gt; operations and verify zero conflicts before applying to your workspace.
              </div>
            ) : (
              <>
                <div className={`rounded border px-2.5 py-2 text-xs font-semibold flex items-center justify-between ${
                  previewPlan.ok
                    ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                    : 'border-rose-500/35 bg-rose-500/12 text-rose-300'
                }`}>
                  <span>{previewPlan.ok ? `VALIDATED (${previewPlan.changes.length} change(s))` : `BLOCKED (${previewPlan.findings.length} finding(s))`}</span>
                  <span className="font-mono text-[10px] opacity-80">{previewPlan.planHash.slice(0, 10)}</span>
                </div>

                {previewPlan.findings.length > 0 && (
                  <div className="space-y-1.5">
                    {previewPlan.findings.map((finding, idx) => (
                      <div
                        key={`${finding.code}-${idx}`}
                        className="rounded border border-rose-500/35 bg-rose-500/10 p-2 font-mono text-[11px] text-rose-200"
                      >
                        <div className="font-bold">{finding.code}</div>
                        <div className="mt-0.5 text-rose-200/90">{finding.message}</div>
                      </div>
                    ))}
                  </div>
                )}

                {previewPlan.fileDiffs.map(fileDiff => (
                  <div key={fileDiff.targetFile} className="rounded border border-[#262c36] bg-[#090b0f] overflow-hidden">
                    <div className="border-b border-[#262c36] bg-[#141820] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="truncate text-[#eef2f7]" title={fileDiff.targetFile}>{fileDiff.targetFile}</span>
                      <span className={fileDiff.simulationOk ? 'text-emerald-400' : 'text-rose-400'}>
                        {fileDiff.simulationOk ? 'SIM PASS' : 'SIM FAIL'}
                      </span>
                    </div>
                    <pre className="p-2.5 text-[11px] font-mono text-emerald-200/90 overflow-x-auto whitespace-pre-wrap break-all">
                      {fileDiff.diffXml}
                    </pre>
                  </div>
                ))}
              </>
            )}
          </div>

          <div className="border-t border-[#262c36] bg-[#141820] p-3 space-y-2 shrink-0">
            <button
              type="button"
              data-testid="balance-apply-btn"
              onClick={applyPlan}
              disabled={!previewPlan || !previewPlan.ok}
              className="w-full flex items-center justify-center gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/15 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-35 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              Apply to Patch Workbench
            </button>
            {onInspectSinglePatch && (
              <button
                type="button"
                onClick={() => onInspectSinglePatch(domain === 'jobs' ? 'libraries/jobs.xml' : 'libraries/wares.xml')}
                className="w-full flex items-center justify-center gap-1.5 rounded border border-[#262c36] bg-[#171b23] py-1.5 text-[11px] text-[#a0aab8] hover:text-white cursor-pointer"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Inspect Applied Blocks in Single Patch
              </button>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
