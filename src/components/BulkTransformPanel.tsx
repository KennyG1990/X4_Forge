import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Loader2, Play, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { sanitizeWorkspace, type ModWorkspace } from '../types';
import type { BulkTransformOperation, BulkTransformOperationRule } from '../lib/bulkCorpusTransform';
import {
  BUILT_IN_BULK_RECIPES,
  BULK_RECIPE_MAX_BYTES,
  BULK_RECIPE_MAX_OPERATIONS,
  readBulkTransformRecipe,
  suggestBulkRecipeFilename,
  writeBulkTransformRecipe,
} from '../lib/bulkTransformRecipe';
import { workspaceContentHash, workspaceSnapshotHash } from '../lib/workspaceIdentity';
import XPathInput from './XPathInput';

interface OperationDraft {
  id: string;
  selector: string;
  operation: BulkTransformOperation;
  operand: string;
  upperOperand: string;
  rounding: 'none' | 'round' | 'floor' | 'ceil';
  roundingIncrement: string;
}
interface PreviewRow {
  targetFile: string;
  sourceSignature?: string;
  status?: 'matched' | 'skipped' | 'error';
  matchCount?: number;
  selector?: string;
  oldValue?: string;
  newValue?: string;
  simulationOk?: boolean;
  sources: Array<{ source: string; mode: string }>;
  findings: Array<{ severity: string; code: string; message: string }>;
  changes?: Array<{ operationId: string; selector: string; oldValue: string; newValue: string }>;
}
interface PreviewPlan {
  ok: boolean;
  workspaceId: string;
  rule: Record<string, unknown>;
  planHash: string;
  candidateCount: number;
  matchedFiles: number;
  skippedFiles: number;
  droppedCount: number;
  rows: PreviewRow[];
  files?: PreviewRow[];
  conflicts: Array<{ targetFile: string; selector: string }>;
  findings: Array<{ severity: string; code: string; message: string; path?: string }>;
  workspaceHash: string;
  snapshotHash: string;
}

export interface GuidedHullTarget {
  targetFile: string;
  macroName: string;
  selector: string;
  currentValue: string;
  sourceSignature: string;
  sourceLabel: string;
}

export interface BulkWorkspaceBinding {
  workspaceId: string;
  revision: number;
  authorityEpoch: number;
  pending: boolean;
}

interface Props {
  workspace: ModWorkspace;
  readWorkspaceBinding: () => BulkWorkspaceBinding;
  setWorkspace: React.Dispatch<React.SetStateAction<ModWorkspace>>;
  saveCheckpoint?: (customTarget?: ModWorkspace) => void;
  onServerWorkspaceApplied?: (workspace: ModWorkspace, metadata: { workspaceHash: string; snapshotHash: string; version: number }) => void;
  guidedHull?: GuidedHullTarget;
}

function sameWorkspaceBinding(expected: BulkWorkspaceBinding, current: BulkWorkspaceBinding): boolean {
  return expected.workspaceId === current.workspaceId && expected.revision === current.revision
    && expected.authorityEpoch === current.authorityEpoch && !current.pending;
}

const ROW_HEIGHT = 44;
const MAX_OPERATIONS = BULK_RECIPE_MAX_OPERATIONS;

function newOperation(index: number, copy?: OperationDraft): OperationDraft {
  return copy
    ? { ...copy, id: `operation-${Date.now()}-${index}` }
    : {
        id: `operation-${Date.now()}-${index}`,
        selector: index === 1 ? '/macros/macro/properties/hull/@max' : '',
        operation: 'multiply', operand: '1.5', upperOperand: '2', rounding: 'none', roundingIncrement: '1',
      };
}

function logicalPath(path: string): string {
  const parts = String(path || '').replace(/\\/g, '/').split('/');
  return parts[0]?.toLowerCase() === 'extensions' && parts.length > 2 ? parts.slice(2).join('/') : parts.join('/');
}

function pathMatchesPrefix(candidate: string, prefix: string): boolean {
  const normalized = prefix.replace(/\/+$/, '');
  return candidate === normalized || candidate.startsWith(`${normalized}/`);
}

async function jsonResponse(response: Response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.message || body.error || `Request failed (${response.status})`), { body });
  return body;
}

export default function BulkTransformPanel({ workspace, readWorkspaceBinding, setWorkspace, saveCheckpoint, onServerWorkspaceApplied, guidedHull }: Props) {
  const [pathPrefix, setPathPrefix] = useState(guidedHull?.targetFile ?? 'assets/units/size_xl/macros');
  const [samplePath, setSamplePath] = useState('');
  const [operations, setOperations] = useState<OperationDraft[]>(() => [guidedHull
    ? { ...newOperation(1), id: 'maximum-hull', selector: guidedHull.selector, operation: 'set', operand: guidedHull.currentValue }
    : newOperation(1)]);
  const [recipeName, setRecipeName] = useState('');
  const [recipeDescription, setRecipeDescription] = useState('');
  const [recipeTags, setRecipeTags] = useState<string[] | undefined>(undefined);
  const [recipeGameVersion, setRecipeGameVersion] = useState<string | undefined>(undefined);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [maxFiles, setMaxFiles] = useState(guidedHull ? 1 : 250);
  const [preview, setPreview] = useState<(PreviewPlan & { binding: BulkWorkspaceBinding }) | null>(null);
  const [busy, setBusy] = useState<'sample' | 'preview' | 'apply' | 'recipe' | null>(null);
  const [error, setError] = useState('');
  const [scrollTop, setScrollTop] = useState(0);
  const [expandedTarget, setExpandedTarget] = useState<string | null>(null);
  const recipeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (guidedHull) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const prefix = pathPrefix.trim();
      if (!prefix) return setSamplePath('');
      setBusy(current => current || 'sample');
      try {
        const response = await fetch(`/api/reference/manifest?q=${encodeURIComponent(prefix)}&extension=xml&limit=100`, { signal: controller.signal });
        const data = await jsonResponse(response);
        const files = Array.isArray(data.files) ? data.files : [];
        // XPath completion needs a representative document with enough structure to be useful.
        // The first alphabetic file is often a tiny cockpit/helper macro with none of the
        // elements present in the ships the user actually intends to transform. Prefer the
        // largest official XML under the scope; base wins an exact-size tie for determinism.
        const hit = files
          .filter((file: any) => (file.source === 'base' || String(file.source || '').startsWith('ego_dlc_')) && pathMatchesPrefix(logicalPath(file.path), prefix))
          .sort((left: any, right: any) => (Number(right.bytes) - Number(left.bytes))
            || ((left.source === 'base' ? 0 : 1) - (right.source === 'base' ? 0 : 1))
            || String(left.path).localeCompare(String(right.path)))[0];
        setSamplePath(hit ? logicalPath(hit.path) : '');
      } catch (sampleError) {
        if ((sampleError as Error).name !== 'AbortError') setSamplePath('');
      } finally { setBusy(current => current === 'sample' ? null : current); }
    }, 180);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [guidedHull, pathPrefix]);

  const rule = useMemo(() => {
    const normalized = operations.map<BulkTransformOperationRule>(operation => ({
      id: operation.id,
      selector: operation.selector.trim(),
      operation: operation.operation,
      operand: operation.operation === 'clamp' ? [Number(operation.operand), Number(operation.upperOperand)] : Number(operation.operand),
      rounding: operation.rounding,
      roundingIncrement: Number(operation.roundingIncrement),
    }));
    const first = normalized[0];
    return {
      pathPrefix: pathPrefix.trim(),
      selector: first?.selector || '', operation: first?.operation || 'multiply', operand: first?.operand ?? 0,
      rounding: first?.rounding || 'none', roundingIncrement: first?.roundingIncrement ?? 1,
      operations: normalized,
      maxFiles,
    };
  }, [pathPrefix, operations, maxFiles]);

  const updateOperation = (id: string, change: Partial<OperationDraft>) => {
    setOperations(current => current.map(operation => operation.id === id ? { ...operation, ...change } : operation));
    setPreview(null);
  };

  const addOperation = (copy?: OperationDraft) => {
    setOperations(current => current.length >= MAX_OPERATIONS ? current : [...current, newOperation(current.length + 1, copy)]);
    setPreview(null);
  };

  const removeOperation = (id: string) => {
    setOperations(current => current.length === 1 ? current : current.filter(operation => operation.id !== id));
    setPreview(null);
  };

  const saveRecipe = () => {
    setError('');
    try {
      const content = writeBulkTransformRecipe({
        ...rule,
        ...(recipeName.trim() ? { name: recipeName.trim() } : {}),
        ...(recipeDescription.trim() ? { description: recipeDescription.trim() } : {}),
        ...(recipeTags?.length ? { tags: recipeTags } : {}),
        ...(recipeGameVersion?.trim() ? { gameVersion: recipeGameVersion.trim() } : {}),
      });
      const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = suggestBulkRecipeFilename(recipeName);
        link.click();
      } finally { URL.revokeObjectURL(url); }
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not save the recipe.'); }
  };

  const applyPreset = (presetId: string) => {
    if (!presetId) {
      setSelectedPresetId('');
      return;
    }
    const preset = BUILT_IN_BULK_RECIPES.find(candidate => candidate.id === presetId);
    if (!preset) {
      setSelectedPresetId('');
      return;
    }
    if (preset.pathPrefix !== pathPrefix) setSamplePath('');
    setSelectedPresetId(preset.id);
    setRecipeName(preset.name);
    setRecipeDescription(preset.description);
    setRecipeTags([...preset.tags]);
    setRecipeGameVersion(preset.gameVersion);
    setPathPrefix(preset.pathPrefix);
    setMaxFiles(preset.maxFiles);
    setOperations(preset.operations.map(operation => ({
      id: operation.id,
      selector: operation.selector,
      operation: operation.operation,
      operand: String(Array.isArray(operation.operand) ? operation.operand[0] : operation.operand),
      upperOperand: String(Array.isArray(operation.operand) ? operation.operand[1] : 2),
      rounding: operation.rounding ?? 'none',
      roundingIncrement: String(operation.roundingIncrement ?? 1),
    })));
    setPreview(null);
    setError('');
    setExpandedTarget(null);
    setScrollTop(0);
  };

  const openRecipe = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || busy !== null) return;
    setBusy('recipe'); setError('');
    try {
      if (file.size > BULK_RECIPE_MAX_BYTES) throw new Error('A bulk transform recipe must be 2 MiB or smaller.');
      const recipe = readBulkTransformRecipe(await file.text());
      if (recipe.pathPrefix !== pathPrefix) setSamplePath('');
      setSelectedPresetId('');
      setRecipeName(recipe.name ?? '');
      setRecipeDescription(recipe.description ?? '');
      setRecipeTags(recipe.tags);
      setRecipeGameVersion(recipe.gameVersion);
      setPathPrefix(recipe.pathPrefix);
      setMaxFiles(recipe.maxFiles);
      setOperations(recipe.operations.map(operation => ({
        id: operation.id,
        selector: operation.selector,
        operation: operation.operation,
        operand: String(Array.isArray(operation.operand) ? operation.operand[0] : operation.operand),
        upperOperand: String(Array.isArray(operation.operand) ? operation.operand[1] : 2),
        rounding: operation.rounding ?? 'none',
        roundingIncrement: String(operation.roundingIncrement ?? 1),
      })));
      setPreview(null);
      setExpandedTarget(null);
      setScrollTop(0);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Could not open the recipe.'); }
    finally { setBusy(null); }
  };

  const runPreview = async () => {
    const binding = readWorkspaceBinding();
    setBusy('preview'); setError(''); setPreview(null);
    try {
      const response = await fetch('/api/agent/bulk-transform/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rule }),
      });
      const body = await response.json().catch(() => ({}));
      const plan = (body.plan || body) as PreviewPlan;
      if (response.ok && (plan.workspaceId !== binding.workspaceId || !sameWorkspaceBinding(binding, readWorkspaceBinding()))) {
        setError('The workspace changed during preview. Wait for it to synchronize, then preview again.');
        return;
      }
      const row = plan.rows?.[0];
      if (response.ok && guidedHull && (plan.rows?.length !== 1 || plan.candidateCount !== 1 || !row?.simulationOk
        || row.targetFile !== guidedHull.targetFile || row.selector !== guidedHull.selector
        || row.sourceSignature !== guidedHull.sourceSignature || row.oldValue !== guidedHull.currentValue)) {
        setError('The hull preview does not match the selected macro and source revision. Reopen the target before applying.');
        return;
      }
      if (plan?.rows) setPreview({ ...plan, binding });
      const localHash = workspaceContentHash(sanitizeWorkspace(workspace));
      const localSnapshotHash = workspaceSnapshotHash(sanitizeWorkspace(workspace));
      if (response.ok && (plan.workspaceHash !== localHash || plan.snapshotHash !== localSnapshotHash)) {
        setError('The canvas has not finished synchronizing to the server. Wait a moment, then preview again; no patches were applied.');
        setPreview({ ...plan, binding, ok: false });
      } else if (!response.ok) setError(body.message || body.error || plan.findings?.[0]?.message || `Preview failed (${response.status})`);
    } catch (previewError) { setError(previewError instanceof Error ? previewError.message : String(previewError)); }
    finally { setBusy(null); }
  };

  const apply = async () => {
    if (!preview?.ok) return;
    const binding = readWorkspaceBinding();
    if (!sameWorkspaceBinding(preview.binding, binding)) {
      setPreview(null);
      setError('The workspace changed after preview. Wait for it to synchronize, then preview again.');
      return;
    }
    setBusy('apply'); setError('');
    try {
      const response = await fetch('/api/agent/bulk-transform/apply', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rule,
          expectedPlanHash: preview.planHash,
          expectedHead: preview.workspaceHash,
          expectedSnapshotHash: preview.snapshotHash,
        }),
      });
      const body = await jsonResponse(response);
      if (body.workspaceId !== binding.workspaceId) {
        setPreview(null);
        setError('The apply response belongs to another workspace. Review the current workspace before retrying.');
        return;
      }
      if (body.success !== true || !body.workspace || !Number.isInteger(body.version) || !Array.isArray(body.plan?.rows)) {
        setPreview(null);
        throw new Error('The apply response did not include a complete workspace result.');
      }
      const next = sanitizeWorkspace(body.workspace);
      if (workspaceContentHash(next) !== body.workspaceHash || workspaceSnapshotHash(next) !== body.snapshotHash) {
        setPreview(null);
        throw new Error('The apply response did not match its workspace revision.');
      }
      if (!sameWorkspaceBinding(binding, readWorkspaceBinding())) {
        setPreview(null);
        setError('The patch was saved on the server. The canvas changed before the reply arrived, so Forge kept your current work. Review the workspace before continuing.');
        return;
      }
      saveCheckpoint?.(workspace);
      if (onServerWorkspaceApplied) onServerWorkspaceApplied(next, {
        workspaceHash: body.workspaceHash,
        snapshotHash: body.snapshotHash,
        version: body.version,
      });
      else setWorkspace(next);
      setPreview({ ...body.plan, workspaceId: body.workspaceId, workspaceHash: body.workspaceHash,
        snapshotHash: body.snapshotHash, binding: readWorkspaceBinding() });
    } catch (applyError) {
      const body = (applyError as Error & { body?: any }).body;
      if (body?.plan?.rows && sameWorkspaceBinding(binding, readWorkspaceBinding())) {
        setPreview({ ...body.plan, workspaceId: binding.workspaceId, workspaceHash: body.currentHead || preview.workspaceHash, binding });
      }
      setError(applyError instanceof Error ? applyError.message : String(applyError));
    } finally { setBusy(null); }
  };

  const visibleRows = useMemo(() => {
    // New plans expose one result per scanned logical file. Keep rows as a compatibility
    // fallback for workspaces produced by an older sidecar during an extension reload.
    const rows = preview?.files?.length ? preview.files : (preview?.rows || []);
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 4);
    return { start, rows: rows.slice(start, start + 32), total: rows.length };
  }, [preview, scrollTop]);

  const hullDraft = operations[0];
  const hullValueReady = hullDraft.operand.trim() !== '' && Number.isFinite(Number(hullDraft.operand));

  return (
    <div className="flex-1 min-h-0 flex gap-3 p-3 bg-[#0c0e12] overflow-hidden">
      <section className="w-[344px] xl:w-[388px] shrink-0 rounded-lg border border-[#262c36] bg-[#11141a] p-3.5 overflow-y-auto custom-scrollbar">
        <div className="flex items-center gap-2 text-blue-300 text-xs font-semibold"><ShieldCheck className="w-4 h-4" /> {guidedHull ? 'Edit maximum hull' : 'Canonical Bulk Transform'}</div>
        {guidedHull ? <>
          <div className="mt-3 break-all font-mono text-xs text-[#eef2f7]">{guidedHull.macroName}</div>
          <div className="mt-1 break-all font-mono text-[11px] text-[#687385]">{guidedHull.targetFile} · {guidedHull.sourceLabel}</div>
          <label className="mt-4 block text-xs text-[#eef2f7]">
            Maximum hull <span className="text-[#687385]">(current {guidedHull.currentValue})</span>
            <input type="number" step="any" disabled={busy !== null} value={hullDraft.operand}
              onChange={event => updateOperation(hullDraft.id, { operand: event.target.value })}
              className="mt-1 block w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-2 font-mono text-sm text-[#eef2f7]" />
          </label>
        </> : <fieldset disabled={busy === 'recipe'} className="min-w-0">
        <p className="mt-2 text-[11px] leading-relaxed text-[#a0aab8]">Build numeric X4 diff patches from the effective base + DLC corpus. Preview is mandatory; vanilla and game folders remain read-only.</p>
        <div className="mt-3 flex gap-2">
          <button type="button" onClick={saveRecipe} disabled={busy !== null} className="rounded border border-[#262c36] bg-[#171b23] px-3 py-1.5 text-[11px] text-[#eef2f7] hover:border-blue-500/40 disabled:opacity-40 cursor-pointer">Save recipe</button>
          <button type="button" onClick={() => recipeInput.current?.click()} disabled={busy !== null} className="rounded border border-[#262c36] bg-[#171b23] px-3 py-1.5 text-[11px] text-[#eef2f7] hover:border-blue-500/40 disabled:opacity-40 cursor-pointer">Open recipe</button>
          <input ref={recipeInput} type="file" accept=".json,application/json" data-testid="bulk-recipe-file" onChange={openRecipe} hidden />
        </div>
        <label className="block mt-3 text-[11px] font-medium text-[#a0aab8]">Starter preset
          <select
            data-testid="bulk-preset-select"
            aria-label="Starter rebalance preset"
            value={selectedPresetId}
            disabled={busy !== null}
            onChange={event => applyPreset(event.target.value)}
            className="mt-1 w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-1.5 text-xs text-[#eef2f7] focus:border-blue-500 focus:outline-none"
          >
            <option value="">Choose a starter preset…</option>
            {BUILT_IN_BULK_RECIPES.map(preset => (
              <option key={preset.id} value={preset.id}>{preset.name}</option>
            ))}
          </select>
        </label>
        <div className="mt-3 grid grid-cols-1 gap-2">
          <input
            data-testid="bulk-recipe-name"
            aria-label="Recipe name"
            maxLength={120}
            value={recipeName}
            disabled={busy !== null}
            onChange={event => setRecipeName(event.target.value)}
            placeholder="Optional shareable recipe name…"
            className="w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-1.5 text-xs text-[#eef2f7] focus:border-blue-500 focus:outline-none"
          />
          <input
            data-testid="bulk-recipe-description"
            aria-label="Recipe description"
            maxLength={1000}
            value={recipeDescription}
            disabled={busy !== null}
            onChange={event => setRecipeDescription(event.target.value)}
            placeholder="Optional notes or X4 version…"
            className="w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-1.5 text-[11px] text-[#a0aab8] focus:border-blue-500 focus:outline-none"
          />
        </div>
        <label className="block mt-4 text-[11px] font-medium text-[#a0aab8]">Corpus path scope</label>
        <input data-testid="bulk-path-prefix" value={pathPrefix} onChange={event => { setPathPrefix(event.target.value); setPreview(null); }} className="mt-1 w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-2 font-mono text-xs text-[#eef2f7] focus:border-blue-500 focus:outline-none" />
        <div className="mt-1 min-h-4 truncate font-mono text-[11px] text-[#687385]" title={samplePath}>{busy === 'sample' ? 'Finding a canonical sample…' : samplePath ? `sample: ${samplePath}` : 'No canonical XML sample found under this scope.'}</div>

        <div className="mt-4 flex items-center justify-between">
          <span className="text-[11px] font-medium text-[#a0aab8]">Numeric operations ({operations.length}/{MAX_OPERATIONS})</span>
          <button data-testid="bulk-add-operation" onClick={() => addOperation()} disabled={operations.length >= MAX_OPERATIONS} className="flex items-center gap-1 rounded border border-blue-500/35 bg-blue-500/15 px-2.5 py-1 text-[11px] font-medium text-blue-200 disabled:opacity-35 cursor-pointer"><Plus className="h-3 w-3" /> Add field</button>
        </div>
        <div className="mt-2 space-y-3">
          {operations.map((draft, index) => <div key={draft.id} data-testid={`bulk-operation-row-${index}`} className="rounded-md border border-[#262c36] bg-[#090b0f] p-2.5">
            <div className="mb-2 flex items-center justify-between text-[11px] font-medium text-[#a0aab8]">
              <span>Field {index + 1}</span>
              <div className="flex gap-1">
                <button title="Duplicate operation" onClick={() => addOperation(draft)} disabled={operations.length >= MAX_OPERATIONS} className="rounded p-1 text-[#687385] hover:bg-white/5 hover:text-blue-300 disabled:opacity-30 cursor-pointer"><Copy className="h-3.5 w-3.5" /></button>
                <button title="Remove operation" onClick={() => removeOperation(draft.id)} disabled={operations.length === 1} className="rounded p-1 text-[#687385] hover:bg-white/5 hover:text-rose-300 disabled:opacity-30 cursor-pointer"><Trash2 className="h-3.5 w-3.5" /></button>
              </div>
            </div>
            {samplePath ? <XPathInput testId={index === 0 ? 'bulk-selector' : `bulk-selector-${index}`} targetPath={samplePath} value={draft.selector} onChange={value => updateOperation(draft.id, { selector: value })} className="w-full rounded border border-[#262c36] bg-[#11141a] px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 focus:border-blue-500 focus:outline-none" />
              : <input data-testid={index === 0 ? 'bulk-selector' : `bulk-selector-${index}`} value={draft.selector} onChange={event => updateOperation(draft.id, { selector: event.target.value })} className="w-full rounded border border-[#262c36] bg-[#11141a] px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 focus:border-blue-500 focus:outline-none" />}
            <div className="mt-2 grid grid-cols-2 gap-2">
              <select data-testid={index === 0 ? 'bulk-operation' : `bulk-operation-${index}`} value={draft.operation} onChange={event => updateOperation(draft.id, { operation: event.target.value as BulkTransformOperation })} className="rounded border border-[#262c36] bg-[#11141a] px-2 py-1.5 text-[11px] text-[#eef2f7]">
                <option value="multiply">Multiply</option><option value="add">Add</option><option value="set">Set</option><option value="round">Round value</option><option value="min">Minimum</option><option value="max">Maximum</option><option value="clamp">Clamp</option>
              </select>
              <input aria-label={`Field ${index + 1} operand`} type="number" step="any" disabled={draft.operation === 'round'} value={draft.operand} onChange={event => updateOperation(draft.id, { operand: event.target.value })} className="rounded border border-[#262c36] bg-[#11141a] px-2 py-1.5 text-[11px] text-[#eef2f7] disabled:opacity-40" />
              {draft.operation === 'clamp' && <input aria-label={`Field ${index + 1} maximum`} type="number" step="any" value={draft.upperOperand} onChange={event => updateOperation(draft.id, { upperOperand: event.target.value })} className="rounded border border-[#262c36] bg-[#11141a] px-2 py-1.5 text-[11px] text-[#eef2f7]" />}
              <select data-testid={index === 0 ? 'bulk-rounding' : `bulk-rounding-${index}`} aria-label={`Field ${index + 1} rounding`} value={draft.rounding} onChange={event => updateOperation(draft.id, { rounding: event.target.value as OperationDraft['rounding'] })} className="rounded border border-[#262c36] bg-[#11141a] px-2 py-1.5 text-[11px] text-[#eef2f7]"><option value="none">No rounding</option><option value="round">Nearest</option><option value="floor">Floor</option><option value="ceil">Ceiling</option></select>
              <input data-testid={index === 0 ? 'bulk-rounding-increment' : `bulk-rounding-increment-${index}`} aria-label={`Field ${index + 1} rounding increment`} type="number" min="0" step="any" value={draft.roundingIncrement} onChange={event => updateOperation(draft.id, { roundingIncrement: event.target.value })} className="rounded border border-[#262c36] bg-[#11141a] px-2 py-1.5 text-[11px] text-[#eef2f7]" title="Round to this quantum, e.g. 100 or 1000. Use 1 for whole units." />
            </div>
          </div>)}
        </div>

        <label className="mt-4 block text-[11px] font-medium text-[#a0aab8]">Safety cap
          <input type="number" min={1} max={500} value={maxFiles} onChange={event => { setMaxFiles(Number(event.target.value)); setPreview(null); }} className="mt-1 block w-full rounded-md border border-[#262c36] bg-[#090b0f] px-2.5 py-1.5 text-xs text-[#eef2f7]" />
        </label>
        </fieldset>}
        <button onClick={runPreview} disabled={busy !== null || Boolean(guidedHull && !hullValueReady)} className="mt-4 flex w-full items-center justify-center gap-2 rounded-md border border-blue-500/40 bg-blue-500/15 py-2.5 text-xs font-semibold text-blue-200 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer">{busy === 'preview' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />} Preview against corpus</button>
        <div className="mt-3 rounded border border-amber-500/25 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-200/80">Apply changes workspace patch state only. Compile and Deploy remain separate validated operations.</div>
      </section>

      <section className="min-w-0 flex-1 rounded-lg border border-[#262c36] bg-[#11141a] flex flex-col overflow-hidden">
        <header className="border-b border-[#262c36] bg-[#141820] px-3.5 py-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0"><div className="text-xs font-semibold text-[#eef2f7]">Mandatory dry-run</div><div className="mt-0.5 text-[11px] text-[#687385] truncate">file · effective source · canonical old → proposed new · simulation</div></div>
          {preview && <div className={`rounded border px-3 py-1 text-[11px] font-semibold shrink-0 ${preview.ok ? 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300' : 'border-rose-500/35 bg-rose-500/15 text-rose-300'}`}>{preview.ok ? `${preview.matchedFiles} VALIDATED` : 'BLOCKED — ZERO WRITES'}</div>}
        </header>
        {error && <div className="m-3 flex gap-2 rounded border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-300"><AlertTriangle className="w-4 h-4 shrink-0" />{error}</div>}
        {!preview ? <div className="flex-1 grid place-items-center text-center text-[#687385]"><div><Play className="mx-auto mb-3 h-8 w-8 opacity-40" /><div className="text-sm font-medium text-[#a0aab8]">Preview before applying</div><div className="mt-1 text-xs">No workspace or game files are written during preview.</div></div></div> : <>
          <div className="grid grid-cols-4 gap-2 border-b border-[#262c36] p-3 text-center text-[11px]"><div><b className="block text-lg text-[#eef2f7]">{preview.candidateCount}</b><span className="text-[#687385]">candidates</span></div><div><b className="block text-lg text-emerald-300">{preview.matchedFiles}</b><span className="text-[#687385]">matched</span></div><div><b className="block text-lg text-[#a0aab8]">{preview.skippedFiles}</b><span className="text-[#687385]">no match</span></div><div><b className={`block text-lg ${preview.droppedCount ? 'text-rose-300' : 'text-[#a0aab8]'}`}>{preview.droppedCount}</b><span className="text-[#687385]">over cap</span></div></div>
          {preview.findings.length > 0 && <div className="max-h-24 overflow-y-auto border-b border-[#262c36] p-2.5 font-mono text-[11px]">{preview.findings.map((finding, index) => <div key={`${finding.code}-${index}`} className={finding.severity === 'error' ? 'text-rose-300' : 'text-amber-300'}>{finding.code}: {finding.path ? `${finding.path} — ` : ''}{finding.message}</div>)}</div>}
          <div className="grid grid-cols-[minmax(180px,1fr)_130px_110px_80px] border-b border-[#262c36] bg-[#090b0f] px-3 py-2 text-[11px] font-semibold text-[#a0aab8]"><span>Canonical file</span><span>Effective source</span><span>Value</span><span>Simulation</span></div>
          <div className="relative flex-1 overflow-y-auto custom-scrollbar" onScroll={event => setScrollTop(event.currentTarget.scrollTop)}>
            <div style={{ height: visibleRows.total * ROW_HEIGHT, position: 'relative' }}>
              {visibleRows.rows.map((row, offset) => {
                const status = row.status || (row.simulationOk ? 'matched' : 'error');
                const sourceLabel = row.sources.map(source => `${source.source}${source.mode === 'base' ? '' : ` (${source.mode})`}`).join(' + ') || 'unavailable';
                const findingTitle = row.findings.map(finding => `${finding.code}: ${finding.message}`).join('\n');
                const value = status === 'matched'
                  ? row.changes && row.changes.length > 1
                    ? <span className="text-emerald-300">{row.changes.length} fields</span>
                    : <><span className="text-[#687385]">{row.oldValue}</span> <span className="text-[#687385]">→</span> <span className="text-emerald-300">{row.newValue}</span></>
                  : <span className={status === 'error' ? 'text-rose-300' : 'text-[#687385]'}>{status === 'skipped' ? `${row.matchCount || 0} matches` : 'inspect error'}</span>;
                const resultLabel = status === 'matched' ? (row.simulationOk ? 'PASS' : 'FAIL') : status === 'skipped' ? 'SKIP' : 'ERROR';
                const resultClass = status === 'matched' && row.simulationOk ? 'text-emerald-400' : status === 'skipped' ? 'text-[#a0aab8]' : 'text-rose-400';
                return <button type="button" onClick={() => setExpandedTarget(current => current === row.targetFile ? null : row.targetFile)} key={row.targetFile} title={findingTitle || 'Click to inspect every field change'} style={{ position: 'absolute', top: (visibleRows.start + offset) * ROW_HEIGHT, height: ROW_HEIGHT, left: 0, right: 0 }} className="grid grid-cols-[minmax(180px,1fr)_130px_110px_80px] items-center border-b border-white/[0.06] px-3 text-left font-mono text-[11px] hover:bg-white/[0.03]"><span className="truncate text-[#eef2f7]" title={row.targetFile}>{row.targetFile}</span><span className="truncate text-blue-300" title={sourceLabel}>{sourceLabel}</span><span className="truncate">{value}</span><span className={resultClass}>{resultLabel}</span></button>;
              })}
            </div>
          </div>
          {expandedTarget && (() => {
            const row = (preview.files || []).find(file => file.targetFile === expandedTarget);
            if (!row?.changes?.length) return null;
            return <div className="max-h-36 overflow-y-auto border-t border-blue-500/25 bg-blue-500/[0.05] p-3 font-mono text-[11px]">
              <div className="mb-2 truncate font-bold text-blue-300" title={row.targetFile}>{row.targetFile} · combined atomic preview</div>
              {row.changes.map(change => <div key={change.operationId} className="grid grid-cols-[minmax(180px,1fr)_140px] gap-3 border-t border-white/[0.06] py-1"><span className="truncate text-[#a0aab8]" title={change.selector}>{change.selector}</span><span><span className="text-[#687385]">{change.oldValue}</span> <span className="text-[#687385]">→</span> <span className="text-emerald-300">{change.newValue}</span></span></div>)}
            </div>;
          })()}
          <footer className="border-t border-[#262c36] bg-[#141820] px-3.5 py-2.5 flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] text-[#687385]">plan {preview.planHash?.slice(0, 12)} · conflicts {preview.conflicts.length}</span>
            <button onClick={apply} disabled={!preview.ok || busy !== null} className="flex items-center gap-2 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-4 py-2 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-35 cursor-pointer">
              {busy === 'apply' ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
              {guidedHull ? 'Apply hull change to workspace' : preview.rows.length === preview.matchedFiles
                ? `Add ${preview.matchedFiles} validated patches to workspace` : `Add ${preview.rows.length} validated field patches to workspace`}
            </button>
          </footer>
        </>}
      </section>
    </div>
  );
}
