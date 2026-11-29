/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P8C — Save Canvas Selection to the shared SQLite WAL Pattern Library.
 * Reuses `buildNodeSelectionDocument` + `checkPatternPortability` and posts to
 * `POST /api/agent/patterns/record` with zero browser-file or localStorage writes.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, BookmarkPlus, CheckCircle2, ShieldCheck, X } from 'lucide-react';
import type { ModWorkspace } from '../types';
import { buildNodeSelectionDocument, isNodeSelectionFailure } from '../lib/nodeSelectionDocument';
import { checkPatternPortability, type PatternRecord } from '../lib/patternLibrary';

interface SavePatternModalProps {
  isOpen: boolean;
  onClose: () => void;
  workspace: ModWorkspace;
  selectedNodeIds: string[];
  onSaved?: (pattern: PatternRecord) => void;
}

function slugifyId(raw: string): string {
  const collapsed = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 128)
    .replace(/^[._-]+|[._-]+$/g, '');
  return collapsed || 'canvas_pattern';
}

export default function SavePatternModal({
  isOpen,
  onClose,
  workspace,
  selectedNodeIds,
  onSaved,
}: SavePatternModalProps) {
  const selectionDoc = useMemo(() => {
    if (!isOpen) return null;
    return buildNodeSelectionDocument(workspace, selectedNodeIds);
  }, [isOpen, workspace, selectedNodeIds]);

  const defaultTitle = useMemo(() => {
    const names = selectedNodeIds
      .map(id => workspace.nodes.find(n => n.id === id))
      .filter((n): n is NonNullable<typeof n> => Boolean(n))
      .map(n => n.label || n.properties?.name || n.xmlTag);
    if (names.length === 1) return `${names[0]} Pattern`;
    if (names.length > 1) return `${names[0]} + ${names.length - 1} more`;
    return 'Canvas MD Pattern';
  }, [workspace.nodes, selectedNodeIds]);

  const [title, setTitle] = useState('');
  const [id, setId] = useState('');
  const [idEditedManually, setIdEditedManually] = useState(false);
  const [intentSignature, setIntentSignature] = useState('');
  const [intentEditedManually, setIntentEditedManually] = useState(false);
  const [antiPatternBody, setAntiPatternBody] = useState('');
  const [rationale, setRationale] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savedResult, setSavedResult] = useState<{
    id: string;
    status: string;
    version: number;
    portable: boolean;
  } | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const slug = slugifyId(defaultTitle);
    setTitle(defaultTitle);
    setId(slug);
    setIdEditedManually(false);
    setIntentSignature(`md.custom.${slug}`);
    setIntentEditedManually(false);
    setAntiPatternBody('');
    setRationale('');
    setSubmitting(false);
    setErrorMsg(null);
    setSavedResult(null);
  }, [isOpen, defaultTitle]);

  const snippetBody = selectionDoc && !isNodeSelectionFailure(selectionDoc)
    ? selectionDoc.content
    : '';

  const portability = useMemo(
    () => checkPatternPortability(snippetBody, workspace.name),
    [snippetBody, workspace.name],
  );

  if (!isOpen) return null;

  const selectionError = selectionDoc && isNodeSelectionFailure(selectionDoc)
    ? selectionDoc.message
    : (!snippetBody ? 'Select one or more code-bearing nodes on the Canvas first.' : null);

  const handleTitleChange = (nextTitle: string) => {
    setTitle(nextTitle);
    if (!idEditedManually) {
      const nextSlug = slugifyId(nextTitle);
      setId(nextSlug);
      if (!intentEditedManually) {
        setIntentSignature(`md.custom.${nextSlug}`);
      }
    }
  };

  const handleIdChange = (nextId: string) => {
    setIdEditedManually(true);
    setId(nextId);
    if (!intentEditedManually) {
      setIntentSignature(`md.custom.${slugifyId(nextId)}`);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (selectionError || submitting) return;

    const cleanId = id.trim();
    const cleanTitle = title.trim();
    const cleanIntent = intentSignature.trim();
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(cleanId)) {
      setErrorMsg('Pattern ID must match [A-Za-z0-9_.-] (1..128 characters).');
      return;
    }
    if (!cleanTitle) {
      setErrorMsg('Pattern title is required.');
      return;
    }
    if (!cleanIntent) {
      setErrorMsg('Intent signature is required.');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const response = await fetch('/api/agent/patterns/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: cleanId,
          domain: 'md',
          title: cleanTitle,
          intentSignature: cleanIntent,
          snippetBody,
          antiPatternBody: antiPatternBody.trim(),
          rationale: rationale.trim(),
          modId: workspace.name,
          staticClean: portability.portable,
          provenance: {
            source: 'studio-canvas',
            workspaceName: workspace.name,
            nodeCount: selectedNodeIds.length,
          },
        }),
      });
      const data = await response.json() as {
        ok?: boolean;
        error?: string;
        pattern?: PatternRecord;
        portability?: { portable: boolean; violations?: string[] };
      };
      if (!response.ok || !data.pattern) {
        throw new Error(data.error || `Request failed (${response.status}).`);
      }
      setSavedResult({
        id: data.pattern.id,
        status: data.pattern.status,
        version: data.pattern.version,
        portable: data.portability?.portable ?? portability.portable,
      });
      window.dispatchEvent(new CustomEvent('forge-patterns-updated', { detail: { id: data.pattern.id } }));
      onSaved?.(data.pattern);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not save pattern to WAL library.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Save Selection to Pattern Library"
      data-testid="canvas-save-pattern-modal"
    >
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-[#262c36] bg-[#11141a] text-[#eef2f7] shadow-2xl overflow-hidden">
        <div className="shrink-0 flex items-center justify-between gap-3 border-b border-[#262c36] bg-[#0c0e12] px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <BookmarkPlus className="w-4 h-4 text-[#93c5fd] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#eef2f7] truncate">Save Selection to Pattern Library</h2>
              <p className="text-[11px] text-[#a0aab8]">
                Selected canvas node(s): {selectedNodeIds.length} · Domain: MD
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="canvas-save-pattern-close"
            onClick={onClose}
            aria-label="Close save pattern dialog"
            className="p-1.5 rounded-md text-[#a0aab8] hover:text-[#eef2f7] hover:bg-[#171b23] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 text-xs">
          {selectionError ? (
            <div
              data-testid="canvas-save-pattern-selection-error"
              className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-rose-200 flex items-start gap-2"
            >
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{selectionError}</span>
            </div>
          ) : (
            <div className={`rounded-lg border px-3 py-2 flex items-start gap-2 text-[11px] ${
              portability.portable
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
            }`}>
              {portability.portable ? (
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              )}
              <div>
                {portability.portable ? (
                  <span>Portability check clean — eligible for immediate <code className="font-mono">verified_static</code> status.</span>
                ) : (
                  <span>Portability check flagged: {portability.violations.join('; ')} — will store as <code className="font-mono">draft</code>.</span>
                )}
              </div>
            </div>
          )}

          {errorMsg && (
            <div
              data-testid="canvas-save-pattern-error"
              className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-rose-200"
            >
              {errorMsg}
            </div>
          )}

          {savedResult && (
            <div
              data-testid="canvas-save-pattern-success"
              className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-emerald-200 flex items-center gap-2"
            >
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              <span>
                Saved <code className="font-mono">{savedResult.id}</code> ({savedResult.status} · v{savedResult.version}) to SQLite WAL library.
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[#cbd5e1]">Title</span>
              <input
                type="text"
                data-testid="save-pattern-title"
                value={title}
                onChange={e => handleTitleChange(e.target.value)}
                disabled={Boolean(selectionError) || submitting}
                className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#eef2f7] focus:outline-none focus:border-[#3b82f6]"
              />
            </label>

            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[#cbd5e1]">Pattern ID</span>
              <input
                type="text"
                data-testid="save-pattern-id"
                value={id}
                onChange={e => handleIdChange(e.target.value)}
                disabled={Boolean(selectionError) || submitting}
                className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7] focus:outline-none focus:border-[#3b82f6]"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[#cbd5e1]">Intent Signature</span>
            <input
              type="text"
              data-testid="save-pattern-intent"
              value={intentSignature}
              onChange={e => {
                setIntentEditedManually(true);
                setIntentSignature(e.target.value);
              }}
              disabled={Boolean(selectionError) || submitting}
              className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7] focus:outline-none focus:border-[#3b82f6]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[#cbd5e1]">Anti-Pattern Matcher (optional)</span>
            <input
              type="text"
              data-testid="save-pattern-antipattern"
              placeholder="Substring flagged if replaced as canonical"
              value={antiPatternBody}
              onChange={e => setAntiPatternBody(e.target.value)}
              disabled={Boolean(selectionError) || submitting}
              className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7] placeholder:text-[#687385] focus:outline-none focus:border-[#3b82f6]"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[#cbd5e1]">Rationale</span>
            <textarea
              rows={2}
              data-testid="save-pattern-rationale"
              placeholder="Why this pattern works cleanly in X4 9.00"
              value={rationale}
              onChange={e => setRationale(e.target.value)}
              disabled={Boolean(selectionError) || submitting}
              className="w-full p-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#eef2f7] placeholder:text-[#687385] focus:outline-none focus:border-[#3b82f6]"
            />
          </label>

          {snippetBody && (
            <div className="space-y-1">
              <span className="text-[11px] font-medium text-[#cbd5e1]">Selected MD XML Preview</span>
              <pre
                data-testid="save-pattern-xml-preview"
                className="max-h-44 overflow-auto rounded-lg border border-[#262c36] bg-[#0a0c10] p-3 font-mono text-[11px] text-[#cbd5e1]"
              >
                {snippetBody}
              </pre>
            </div>
          )}

          <div className="pt-2 flex items-center justify-end gap-2 border-t border-[#262c36]">
            <button
              type="button"
              onClick={onClose}
              className="h-8 px-3 rounded-md border border-[#262c36] bg-[#0c0e12] text-xs text-[#cbd5e1] hover:text-[#eef2f7] cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              data-testid="canvas-save-pattern-submit"
              disabled={Boolean(selectionError) || submitting}
              className="h-8 px-3.5 rounded-md border border-[#3b82f6]/60 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 text-xs font-semibold text-[#eef2f7] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {submitting ? 'Saving...' : 'Save to Pattern Library'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
