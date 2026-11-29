/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useRef } from 'react';
import {
  Search,
  Check,
  Copy,
  RefreshCw,
} from 'lucide-react';
import {
  DEFAULT_BUILTIN_OBJECT_COUNTS,
  buildObjectBrowserCategories,
  resolveObjectBrowserReferences,
  type ObjectBrowserCategoryKind,
  type ObjectBrowserIndexData,
  type ObjectBrowserOverrideOrderItem,
} from '../lib/objectBrowserModel';

// Module-level cache so switching panels doesn't refetch the same index query
// (the index itself is SQLite-cached server-side; this kills the UI round-trip).
const OBJECT_INDEX_CACHE = new Map<string, ObjectBrowserIndexData>();

export default function ObjectBrowser() {
  const [refSearch, setRefSearch] = useState<string>('');
  const [refType, setRefType] = useState<ObjectBrowserCategoryKind>('ship');
  const [objectIndex, setObjectIndex] = useState<ObjectBrowserIndexData | null>(null);
  const [overrideOrderItems, setOverrideOrderItems] = useState<ObjectBrowserOverrideOrderItem[]>([]);
  const [overrideOrderTotal, setOverrideOrderTotal] = useState<number>(0);
  const [objectIndexLoading, setObjectIndexLoading] = useState<boolean>(false);
  const [objectIndexError, setObjectIndexError] = useState<string>('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  const handleCopyCode = (code: string, id: string) => {
    navigator.clipboard.writeText(code);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1500);
  };

  const loadObjectIndex = async () => {
    const seq = ++requestSeqRef.current;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    if (refType === 'override_order') {
      setObjectIndexLoading(true);
      setObjectIndexError('');
      try {
        const params = new URLSearchParams();
        if (refSearch.trim()) params.set('q', refSearch.trim());
        const response = await fetch(`/api/agent/reference/override-orders?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = await response.json();
        if (seq !== requestSeqRef.current) return;
        if (!response.ok) {
          throw new Error(data.error || 'Failed to load canonical X4 override-order issuers.');
        }
        setOverrideOrderItems(Array.isArray(data.items) ? data.items : []);
        setOverrideOrderTotal(typeof data.total === 'number' ? data.total : 0);
      } catch (err: unknown) {
        if ((err as { name?: string })?.name === 'AbortError' || seq !== requestSeqRef.current) return;
        const msg = err instanceof Error ? err.message : 'Failed to load canonical X4 override-order issuers.';
        setObjectIndexError(msg);
        setOverrideOrderItems([]);
      } finally {
        if (seq === requestSeqRef.current) {
          setObjectIndexLoading(false);
        }
      }
      return;
    }

    // QoL panel cache: serve the last result for this query instantly (no
    // spinner flash on remount), then refresh in the background.
    const cacheKey = `${refType}|${refSearch}`;
    const cached = OBJECT_INDEX_CACHE.get(cacheKey);
    if (cached) {
      setObjectIndex(cached);
      setObjectIndexLoading(false);
    } else {
      setObjectIndexLoading(true);
    }
    setObjectIndexError('');
    try {
      const params = new URLSearchParams({
        kind: refType,
        q: refSearch,
        limit: '500',
      });
      const response = await fetch(`/api/agent/object-index?${params.toString()}`, {
        signal: controller.signal,
      });
      const data = await response.json();
      if (seq !== requestSeqRef.current) return;
      if (!response.ok) {
        throw new Error(data.error || 'Failed to load local X4 object index.');
      }
      setObjectIndex(data);
      OBJECT_INDEX_CACHE.set(cacheKey, data);
      if (OBJECT_INDEX_CACHE.size > 40) {
        OBJECT_INDEX_CACHE.delete(OBJECT_INDEX_CACHE.keys().next().value as string);
      }
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'AbortError' || seq !== requestSeqRef.current) return;
      const msg = err instanceof Error ? err.message : 'Failed to load local X4 object index.';
      setObjectIndexError(msg);
      setObjectIndex(null);
    } finally {
      if (seq === requestSeqRef.current) {
        setObjectIndexLoading(false);
      }
    }
  };

  useEffect(() => {
    const timer = window.setTimeout(loadObjectIndex, 250);
    return () => window.clearTimeout(timer);
    // reason: loadObjectIndex is a non-memoized component-body function; the debounced load should re-fire only when the query inputs (refType/refSearch) change, not every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refType, refSearch]);

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      activeAbortRef.current?.abort();
    };
  }, []);

  const categories = useMemo(
    () => buildObjectBrowserCategories(objectIndex?.counts, overrideOrderTotal, DEFAULT_BUILTIN_OBJECT_COUNTS),
    [objectIndex, overrideOrderTotal],
  );

  const viewState = useMemo(
    () => resolveObjectBrowserReferences({
      refType,
      refSearch,
      objectIndex,
      objectIndexError,
      overrideOrderItems,
      overrideOrderTotal,
    }),
    [refType, refSearch, objectIndex, objectIndexError, overrideOrderItems, overrideOrderTotal],
  );
  const filteredReferences = viewState.rows;

  return (
    <div data-testid="object-browser" className="flex flex-col h-full p-3 space-y-3 bg-[#0c0e12] text-[#eef2f7]">
      {/* Category selector */}
      <div className="flex flex-col gap-1.5 bg-[#11141a] p-2.5 rounded-lg border border-[#262c36]">
        <label className="text-[11px] font-medium text-[#a0aab8]">Index Category</label>
        <select
          data-testid="object-browser-category"
          value={refType}
          onChange={(e) => { setRefType(e.target.value as ObjectBrowserCategoryKind); setRefSearch(''); }}
          className="w-full bg-[#0a0c10] border border-[#262c36] rounded px-2.5 py-1.5 text-xs text-[#eef2f7] focus:outline-none focus:border-[#3b82f6] font-mono"
        >
          {categories.map(cat => (
            <option key={cat.value} value={cat.value}>
              {cat.optionLabel}
            </option>
          ))}
        </select>
      </div>

      {/* Filter and metadata */}
      <div className="space-y-2">
        <div className="relative">
          <Search className="absolute left-2.5 top-2.5 w-3.5 h-3.5 text-[#687385]" />
          <input
            type="text"
            value={refSearch}
            onChange={(e) => setRefSearch(e.target.value)}
            placeholder="Search entries..."
            className="w-full bg-[#0a0c10] border border-[#262c36] rounded-lg px-2.5 py-1.5 pl-8 text-xs font-mono text-[#eef2f7] placeholder-[#687385] focus:outline-none focus:border-[#3b82f6]"
          />
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-[#a0aab8] px-0.5">
          <span className="truncate">
            {objectIndexLoading
              ? 'Indexing XML...'
              : objectIndex && !viewState.usingBuiltinFallback
                ? `Generated ${new Date(objectIndex.generatedAt).toLocaleTimeString()}`
                : viewState.usingBuiltinFallback
                  ? 'Built-in presets active'
                  : 'Ready'}
          </span>
          <button
            onClick={loadObjectIndex}
            disabled={objectIndexLoading}
            className="shrink-0 px-2 py-0.5 bg-[#11141a] border border-[#262c36] rounded text-[#cbd5e1] hover:text-[#eef2f7] hover:border-[#3b82f6]/50 disabled:opacity-50 cursor-pointer flex items-center gap-1 transition-colors"
          >
            <RefreshCw className={`w-3 h-3 ${objectIndexLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Scanned files brief info card */}
      <div
        data-testid="object-browser-status"
        className="p-2.5 border border-[#262c36] bg-[#11141a] rounded text-[11px] leading-relaxed text-[#a0aab8] font-mono"
      >
        {viewState.statusBanner}
      </div>

      {/* Grid container scrolls list of references */}
      <div className="flex-1 overflow-y-auto custom-scrollbar pr-1 -mr-1 min-h-0">
        {filteredReferences.length === 0 ? (
          <div className="py-8 text-center text-[#687385] italic text-xs font-mono bg-[#11141a] rounded-lg border border-[#262c36]">
            No objects fit this filter.
          </div>
        ) : (
          <div className="space-y-2 max-h-[calc(100vh-290px)] overflow-y-auto pr-1">
            {filteredReferences.map(ref => (
              <div
                key={ref.id}
                data-testid="object-browser-item"
                className="bg-[#11141a] border border-[#262c36] rounded-lg p-2.5 hover:border-[#3b82f6]/50 hover:bg-[#171b23] flex items-center justify-between group transition-colors"
              >
                <div className="flex flex-col gap-0.5 pr-2 overflow-hidden min-w-0">
                  <span className="font-semibold text-[#eef2f7] text-xs font-mono truncate cursor-text selection:bg-[#3b82f6]/30" title={ref.name}>
                    {ref.name}
                  </span>
                  <span className="text-[11px] text-[#93c5fd] font-mono select-all truncate shrink-0" title={ref.id}>
                    {ref.id}
                  </span>
                  {ref.desc && (
                    <span className="text-[11px] text-[#a0aab8] font-sans truncate leading-snug mt-0.5">
                      {ref.desc}
                    </span>
                  )}
                  {ref.sourceFile && (
                    <span className="text-[11px] text-[#687385] font-mono truncate" title={ref.sourceFile}>
                      {ref.sourceFile}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyCode(ref.id, ref.id)}
                  className="p-1.5 rounded bg-[#0a0c10] border border-[#262c36] group-hover:border-[#3b82f6]/40 group-hover:text-[#93c5fd] hover:bg-[#3b82f6]/15 transition-colors cursor-pointer shrink-0"
                  title="Copy reference string to Clipboard"
                >
                  {copiedId === ref.id ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-[#a0aab8] group-hover:text-[#93c5fd]" />
                  )}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
