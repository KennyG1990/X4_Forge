/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * UI-P6A — Docs & Pattern Library.
 * Consolidates X4 9.00 guides (`forgeKnowledge.ts`), proven MD patterns (`modPatterns.ts`),
 * guarded Lua snippets (`luaSnippets.ts`), and interactive starter recipes (`modRecipes.ts`)
 * under one Concept A workspace view with readable Markdown and syntax-highlighted code blocks.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Compass,
  Copy,
  ExternalLink,
  FileCode,
  GitBranch,
  History,
  Layers,
  Pin,
  Plus,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Upload,
  Wand2,
} from 'lucide-react';
import { generateMDXML, type MDNode, type ModWorkspace } from '../types';
import { WIKI_TOPICS, type WikiCategory, type WikiTopic } from '../lib/forgeKnowledge';
import { MOD_PATTERNS, stampPatternIntoWorkspace } from '../lib/modPatterns';
import { LUA_SNIPPETS, fillLuaSnippet, type LuaSnippetCategory } from '../lib/luaSnippets';
import { MOD_RECIPES, buildRecipeWorkspace } from '../lib/modRecipes';
import {
  PATTERN_DOMAINS,
  buildBuiltinSeedPatterns,
  checkPatternPortability,
  patternStatusRank,
  type PatternDomain,
  type PatternMetric,
  type PatternReceipt,
  type PatternRecord,
  type PatternRevision,
  type PatternStatus,
} from '../lib/patternLibrary';
import { EmptyState, PanelHeader, StatusPill } from './ui';
import DocsCodeBlock from './docs/DocsCodeBlock';
import DocsMarkdown from './docs/DocsMarkdown';

export { WIKI_TOPICS, type WikiTopic };

type LibrarySection = 'guides' | 'patterns' | 'lua' | 'recipes';

const PATTERN_DOMAIN_FILTERS: ReadonlyArray<{ id: 'all' | PatternDomain; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'md', label: 'MD' },
  { id: 'aiscript', label: 'AI Scripts' },
  { id: 'lua', label: 'Lua' },
  { id: 'xmlpatch', label: 'XML Patch' },
  { id: 'wares', label: 'Wares' },
  { id: 'jobs', label: 'Jobs' },
];

const BUILTIN_MD_PATTERN_IDS = new Set(MOD_PATTERNS.map(p => p.id));

function patternStatusTone(status: PatternStatus): 'success' | 'info' | 'warning' | 'neutral' {
  switch (status) {
    case 'canonical':
      return 'success';
    case 'proven_in_game':
    case 'verified_static':
      return 'info';
    case 'superseded':
      return 'warning';
    case 'draft':
    default:
      return 'neutral';
  }
}

function patternStatusLabel(status: PatternStatus): string {
  switch (status) {
    case 'canonical':
      return 'Canonical';
    case 'proven_in_game':
      return 'Proven In-Game';
    case 'verified_static':
      return 'Verified Static';
    case 'superseded':
      return 'Superseded';
    case 'draft':
    default:
      return 'Draft';
  }
}

function slugifyCandidateId(raw: string): string {
  const collapsed = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 128)
    .replace(/^[._-]+|[._-]+$/g, '');
  return collapsed || 'custom_pattern';
}

interface WikiBrowserProps {
  selectedNode: MDNode | null;
  setSelectedNode: React.Dispatch<React.SetStateAction<MDNode | null>>;
  setWorkspace: React.Dispatch<React.SetStateAction<ModWorkspace>>;
  workspace?: ModWorkspace;
  onOpenBlueprint?: () => void;
  focusPatternRequest?: { patternId?: string; nonce: number } | null;
}

const GUIDE_CATEGORIES: ReadonlyArray<{ id: 'all' | WikiCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'mdscript', label: 'MD Scripting' },
  { id: 'aiscript', label: 'AI Scripts' },
  { id: 'xmlpatch', label: 'XML Patching' },
  { id: 'luaui', label: 'HUD & Lua' },
  { id: 'reference', label: 'Reference' },
];

const LUA_CATEGORIES: ReadonlyArray<{ id: 'all' | LuaSnippetCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'events', label: 'Events' },
  { id: 'http', label: 'HTTP' },
  { id: 'menu', label: 'Menu' },
  { id: 'lifecycle', label: 'Lifecycle' },
];

const GUIDE_CATEGORY_LABELS: Record<WikiCategory, string> = {
  mdscript: 'MD Scripting',
  aiscript: 'AI Scripts',
  xmlpatch: 'XML Patching',
  luaui: 'HUD & Lua',
  reference: 'Reference',
};

const TAB_ITEMS: ReadonlyArray<{ id: LibrarySection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'guides', label: 'Guides & Reference', icon: BookOpen },
  { id: 'patterns', label: 'MD Patterns', icon: Puzzle },
  { id: 'lua', label: 'Lua Snippets', icon: FileCode },
  { id: 'recipes', label: 'Starter Recipes', icon: Wand2 },
];

export default function WikiBrowser({
  selectedNode,
  setSelectedNode,
  setWorkspace,
  onOpenBlueprint,
  focusPatternRequest,
}: WikiBrowserProps) {
  const [section, setSection] = useState<LibrarySection>('guides');
  const [guideCategory, setGuideCategory] = useState<'all' | WikiCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTopicId, setSelectedTopicId] = useState<string>(WIKI_TOPICS[0]?.id || '');

  const [livePatterns, setLivePatterns] = useState<PatternRecord[]>(() => buildBuiltinSeedPatterns());
  const [patternDomainFilter, setPatternDomainFilter] = useState<'all' | PatternDomain>('all');
  const [showSuperseded, setShowSuperseded] = useState(false);
  const [selectedPatternId, setSelectedPatternId] = useState<string>(MOD_PATTERNS[0]?.id || 'kill_capture_group');
  const [stampedNotice, setStampedNotice] = useState<string | null>(null);
  const [patternNotice, setPatternNotice] = useState<string | null>(null);
  const [patternError, setPatternError] = useState<string | null>(null);
  const [patternRefreshNonce, setPatternRefreshNonce] = useState(0);
  const [selectedPatternDetail, setSelectedPatternDetail] = useState<{
    patternId: string;
    revisions: PatternRevision[];
    receipts: PatternReceipt[];
    metrics: PatternMetric[];
  } | null>(null);
  const [revertBusy, setRevertBusy] = useState(false);

  // UI-P8C: Record candidate drawer state
  const [recordOpen, setRecordOpen] = useState(false);
  const [candDomain, setCandDomain] = useState<PatternDomain>('md');
  const [candTitle, setCandTitle] = useState('');
  const [candId, setCandId] = useState('');
  const [candIdEdited, setCandIdEdited] = useState(false);
  const [candIntent, setCandIntent] = useState('');
  const [candSnippet, setCandSnippet] = useState('');
  const [candAntiPattern, setCandAntiPattern] = useState('');
  const [candRationale, setCandRationale] = useState('');
  const [candBusy, setCandBusy] = useState(false);
  const [candError, setCandError] = useState<string | null>(null);

  // UI-P8C: Team Sync JSON drawer state (zero browser disk/download writes)
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncJsonText, setSyncJsonText] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncStatusMsg, setSyncStatusMsg] = useState<string | null>(null);
  const [syncErrorMsg, setSyncErrorMsg] = useState<string | null>(null);

  const refreshPatternList = useCallback(async () => {
    try {
      const response = await fetch('/api/agent/patterns?includeSuperseded=true');
      if (!response.ok) return;
      const data = await response.json() as { ok?: boolean; patterns?: PatternRecord[] };
      if (data.ok && Array.isArray(data.patterns) && data.patterns.length > 0) {
        setLivePatterns(data.patterns);
        setPatternRefreshNonce(n => n + 1);
      }
    } catch {
      // Keep optimistic/builtin seed patterns visible when sidecar is offline
    }
  }, []);

  const livePatternsRef = useRef<PatternRecord[]>(livePatterns);
  livePatternsRef.current = livePatterns;

  useEffect(() => {
    void refreshPatternList();
    const handleUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string }>).detail;
      if (detail?.id) {
        setSelectedPatternId(detail.id);
      }
      void refreshPatternList();
    };
    const handleOpenPatterns = (event: Event) => {
      const detail = (event as CustomEvent<{ patternId?: string }>).detail;
      setSection('patterns');
      if (detail?.patternId) {
        const target = livePatternsRef.current.find(p => p.id === detail.patternId);
        if (target?.status === 'superseded') setShowSuperseded(true);
        setSelectedPatternId(detail.patternId);
      }
      void refreshPatternList();
    };
    window.addEventListener('forge-patterns-updated', handleUpdated);
    window.addEventListener('open-pattern-library', handleOpenPatterns);
    return () => {
      window.removeEventListener('forge-patterns-updated', handleUpdated);
      window.removeEventListener('open-pattern-library', handleOpenPatterns);
    };
  }, [refreshPatternList]);

  useEffect(() => {
    if (!focusPatternRequest) return;
    setSection('patterns');
    if (focusPatternRequest.patternId) {
      const target = livePatternsRef.current.find(p => p.id === focusPatternRequest.patternId);
      if (target?.status === 'superseded') setShowSuperseded(true);
      setSelectedPatternId(focusPatternRequest.patternId);
    }
    void refreshPatternList();
  }, [focusPatternRequest, refreshPatternList]);

  const [luaCategory, setLuaCategory] = useState<'all' | LuaSnippetCategory>('all');
  const [selectedSnippetId, setSelectedSnippetId] = useState<string>(LUA_SNIPPETS[0]?.id || '');
  const [luaValuesById, setLuaValuesById] = useState<Record<string, Record<string, string>>>({});
  const [luaAppendedNotice, setLuaAppendedNotice] = useState<string | null>(null);

  const [selectedRecipeId, setSelectedRecipeId] = useState<string>(MOD_RECIPES[0]?.id || '');
  const [recipeAnswersById, setRecipeAnswersById] = useState<Record<string, Record<string, string>>>({});
  const [confirmLoadRecipe, setConfirmLoadRecipe] = useState(false);
  const [recipeLoadedNotice, setRecipeLoadedNotice] = useState<string | null>(null);

  const filteredTopics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return WIKI_TOPICS.filter(topic => {
      if (guideCategory !== 'all' && topic.category !== guideCategory) return false;
      if (!q) return true;
      return (
        topic.title.toLowerCase().includes(q)
        || topic.summary.toLowerCase().includes(q)
        || topic.content.toLowerCase().includes(q)
        || (topic.codeTemplate ? topic.codeTemplate.toLowerCase().includes(q) : false)
      );
    });
  }, [guideCategory, searchQuery]);

  const activeTopic = useMemo(
    () => filteredTopics.find(topic => topic.id === selectedTopicId) || filteredTopics[0] || null,
    [filteredTopics, selectedTopicId],
  );

  const filteredPatterns = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = livePatterns.filter(pattern => {
      if (!showSuperseded && pattern.status === 'superseded') return false;
      if (patternDomainFilter !== 'all' && pattern.domain !== patternDomainFilter) return false;
      if (!q) return true;
      const provValues = Object.values(pattern.provenance || {}).map(v => String(v ?? '')).join(' ').toLowerCase();
      return (
        pattern.id.toLowerCase().includes(q)
        || pattern.title.toLowerCase().includes(q)
        || pattern.intentSignature.toLowerCase().includes(q)
        || pattern.rationale.toLowerCase().includes(q)
        || pattern.snippetBody.toLowerCase().includes(q)
        || pattern.antiPatternBody.toLowerCase().includes(q)
        || provValues.includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const rankDiff = patternStatusRank(a.status) - patternStatusRank(b.status);
      if (rankDiff !== 0) return rankDiff;
      if (a.domain === 'md' && b.domain !== 'md') return -1;
      if (a.domain !== 'md' && b.domain === 'md') return 1;
      return a.id.localeCompare(b.id);
    });
  }, [livePatterns, showSuperseded, patternDomainFilter, searchQuery]);

  const activePattern = useMemo(
    () => filteredPatterns.find(pattern => pattern.id === selectedPatternId) || filteredPatterns[0] || null,
    [filteredPatterns, selectedPatternId],
  );

  const activePatternId = activePattern?.id || '';

  useEffect(() => {
    if (section !== 'patterns' || !activePatternId) return;
    let cancelled = false;
    void fetch(`/api/agent/patterns?id=${encodeURIComponent(activePatternId)}`)
      .then(async res => {
        if (!res.ok) return null;
        return res.json() as Promise<{
          ok?: boolean;
          revisions?: PatternRevision[];
          receipts?: PatternReceipt[];
          metrics?: PatternMetric[];
        }>;
      })
      .then(data => {
        if (cancelled || !data?.ok) return;
        setSelectedPatternDetail({
          patternId: activePatternId,
          revisions: Array.isArray(data.revisions) ? data.revisions : [],
          receipts: Array.isArray(data.receipts) ? data.receipts : [],
          metrics: Array.isArray(data.metrics) ? data.metrics : [],
        });
      })
      .catch(() => {
        // Ignore offline detail fetch errors cleanly
      });
    return () => {
      cancelled = true;
    };
  }, [section, activePatternId, patternRefreshNonce]);

  const candidatePortability = useMemo(
    () => checkPatternPortability(candSnippet),
    [candSnippet],
  );

  const filteredSnippets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return LUA_SNIPPETS.filter(snippet => {
      if (luaCategory !== 'all' && snippet.category !== luaCategory) return false;
      if (!q) return true;
      return (
        snippet.title.toLowerCase().includes(q)
        || snippet.description.toLowerCase().includes(q)
        || snippet.lua.toLowerCase().includes(q)
      );
    });
  }, [luaCategory, searchQuery]);

  const activeSnippet = useMemo(
    () => filteredSnippets.find(snippet => snippet.id === selectedSnippetId) || filteredSnippets[0] || null,
    [filteredSnippets, selectedSnippetId],
  );

  const activeSnippetValues = useMemo(
    () => (activeSnippet ? (luaValuesById[activeSnippet.id] || {}) : {}),
    [activeSnippet, luaValuesById],
  );

  const filledLuaPreview = useMemo(() => {
    if (!activeSnippet) return '';
    return fillLuaSnippet(activeSnippet.id, activeSnippetValues);
  }, [activeSnippet, activeSnippetValues]);

  const filteredRecipes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return MOD_RECIPES;
    return MOD_RECIPES.filter(recipe =>
      recipe.title.toLowerCase().includes(q)
      || recipe.blurb.toLowerCase().includes(q),
    );
  }, [searchQuery]);

  const activeRecipe = useMemo(
    () => filteredRecipes.find(recipe => recipe.id === selectedRecipeId) || filteredRecipes[0] || null,
    [filteredRecipes, selectedRecipeId],
  );

  const activeRecipeAnswers = useMemo(() => {
    if (!activeRecipe) return {};
    const saved = recipeAnswersById[activeRecipe.id] || {};
    const merged: Record<string, string> = {};
    for (const q of activeRecipe.questions) {
      merged[q.key] = saved[q.key] !== undefined ? saved[q.key] : q.default;
    }
    return merged;
  }, [activeRecipe, recipeAnswersById]);

  const activeRecipePreview = useMemo(() => {
    if (!activeRecipe) return null;
    const ws = buildRecipeWorkspace(activeRecipe.id, activeRecipeAnswers);
    return { workspace: ws, xml: generateMDXML(ws) };
  }, [activeRecipe, activeRecipeAnswers]);

  const triggerAICopilot = (topicTitle: string, template?: string) => {
    const aiPrompt = `Hi! I was reading the X4 9.00 documentation about "${topicTitle}" inside Forge. Can you explain how this applies to my active mod?${
      template ? `\n\nReference snippet:\n${template}` : ''
    }`;
    window.dispatchEvent(new CustomEvent('open-ai-chat', { detail: { prompt: aiPrompt } }));
  };

  const handlePinTopic = (topicId: string) => {
    if (!selectedNode) return;
    const isPinnedNow = selectedNode.properties?.pinnedArticleId === topicId;
    const nextArticleId = isPinnedNow ? null : topicId;

    setWorkspace(prev => ({
      ...prev,
      nodes: prev.nodes.map(n =>
        n.id === selectedNode.id
          ? { ...n, properties: { ...n.properties, pinnedArticleId: nextArticleId } }
          : n,
      ),
    }));
    setSelectedNode(prev => (prev ? { ...prev, properties: { ...prev.properties, pinnedArticleId: nextArticleId } } : null));
  };

  const handleStampPattern = () => {
    if (!activePattern) return;
    if (BUILTIN_MD_PATTERN_IDS.has(activePattern.id)) {
      setWorkspace(prev => stampPatternIntoWorkspace(prev, activePattern.id));
      setStampedNotice(`Stamped "${activePattern.title}" into workspace.`);
      return;
    }
    if (activePattern.domain === 'lua' && activePattern.snippetBody.trim()) {
      const code = activePattern.snippetBody.trim();
      setWorkspace(prev => {
        const existing = (prev.customLua || '').trimEnd();
        const separator = existing ? '\n\n' : '';
        return { ...prev, customLua: `${existing}${separator}${code}\n` };
      });
      setStampedNotice(`Appended "${activePattern.title}" to customLua.`);
    }
  };

  const handleRevertPromotion = async () => {
    if (!activePattern || revertBusy) return;
    setRevertBusy(true);
    setPatternError(null);
    setPatternNotice(null);
    try {
      const response = await fetch('/api/agent/patterns/revert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patternId: activePattern.id,
          reason: 'Studio WikiBrowser revert promotion',
        }),
      });
      const data = await response.json() as {
        ok?: boolean;
        error?: string;
        pattern?: PatternRecord;
        restoredIncumbentIds?: string[];
      };
      if (!response.ok || !data.pattern) {
        throw new Error(data.error || `Revert failed (${response.status}).`);
      }
      const restored = (data.restoredIncumbentIds || []).length > 0
        ? ` · Restored incumbents: ${data.restoredIncumbentIds!.join(', ')}`
        : '';
      setPatternNotice(`Reverted "${data.pattern.id}" to ${data.pattern.status}${restored}.`);
      await refreshPatternList();
      window.dispatchEvent(new CustomEvent('forge-patterns-updated', { detail: { id: data.pattern.id } }));
    } catch (err) {
      setPatternError(err instanceof Error ? err.message : 'Revert promotion failed.');
    } finally {
      setRevertBusy(false);
    }
  };

  const handleRecordCandidateSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (candBusy) return;
    setCandError(null);
    setPatternNotice(null);
    const id = candId.trim() || slugifyCandidateId(candTitle);
    const title = candTitle.trim();
    const intentSignature = candIntent.trim() || `${candDomain}.custom.${id}`;
    const snippetBody = candSnippet;
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(id)) {
      setCandError('Pattern ID must match [A-Za-z0-9_.-] (1..128 characters).');
      return;
    }
    if (!title) {
      setCandError('Title is required.');
      return;
    }
    if (!snippetBody.trim()) {
      setCandError('Snippet body is required.');
      return;
    }
    setCandBusy(true);
    try {
      const response = await fetch('/api/agent/patterns/record', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id,
          domain: candDomain,
          title,
          intentSignature,
          snippetBody,
          antiPatternBody: candAntiPattern.trim(),
          rationale: candRationale.trim(),
          staticClean: candidatePortability.portable,
          provenance: { source: 'studio-wikibrowser' },
        }),
      });
      const data = await response.json() as {
        ok?: boolean;
        error?: string;
        pattern?: PatternRecord;
      };
      if (!response.ok || !data.pattern) {
        throw new Error(data.error || `Record failed (${response.status}).`);
      }
      setRecordOpen(false);
      setPatternDomainFilter('all');
      setSelectedPatternId(data.pattern.id);
      setCandTitle('');
      setCandId('');
      setCandIdEdited(false);
      setCandIntent('');
      setCandSnippet('');
      setCandAntiPattern('');
      setCandRationale('');
      setPatternNotice(`Recorded "${data.pattern.id}" (${data.pattern.status} · v${data.pattern.version}).`);
      await refreshPatternList();
      window.dispatchEvent(new CustomEvent('forge-patterns-updated', { detail: { id: data.pattern.id } }));
    } catch (err) {
      setCandError(err instanceof Error ? err.message : 'Could not record pattern candidate.');
    } finally {
      setCandBusy(false);
    }
  };

  const handleExportSnapshot = async () => {
    setSyncBusy(true);
    setSyncErrorMsg(null);
    setSyncStatusMsg(null);
    try {
      const response = await fetch('/api/agent/patterns/export');
      const data = await response.json() as { error?: string; patterns?: unknown[]; schemaVersion?: string };
      if (!response.ok) {
        throw new Error(data.error || `Export failed (${response.status}).`);
      }
      setSyncJsonText(JSON.stringify(data, null, 2));
      setSyncStatusMsg(`Exported ${Array.isArray(data.patterns) ? data.patterns.length : 0} patterns (${data.schemaVersion || 'v1'}).`);
    } catch (err) {
      setSyncErrorMsg(err instanceof Error ? err.message : 'Could not export pattern snapshot.');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleImportSnapshot = async () => {
    setSyncBusy(true);
    setSyncErrorMsg(null);
    setSyncStatusMsg(null);
    try {
      let parsed: unknown;
      try {
        parsed = JSON.parse(syncJsonText);
      } catch {
        throw new Error('Snapshot text is not valid JSON.');
      }
      const response = await fetch('/api/agent/patterns/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = await response.json() as {
        ok?: boolean;
        error?: string;
        mergedPatterns?: number;
        skippedPatterns?: number;
      };
      if (!response.ok || !data.ok) {
        throw new Error(data.error || `Sync failed (${response.status}).`);
      }
      setSyncStatusMsg(`Synced snapshot: ${data.mergedPatterns ?? 0} merged, ${data.skippedPatterns ?? 0} unchanged/skipped.`);
      await refreshPatternList();
      window.dispatchEvent(new CustomEvent('forge-patterns-updated'));
    } catch (err) {
      setSyncErrorMsg(err instanceof Error ? err.message : 'Snapshot sync failed.');
    } finally {
      setSyncBusy(false);
    }
  };

  const handleAppendLua = () => {
    if (!activeSnippet) return;
    const snippetCode = fillLuaSnippet(activeSnippet.id, activeSnippetValues).trim();
    if (!snippetCode) return;
    setWorkspace(prev => {
      const existing = (prev.customLua || '').trimEnd();
      const separator = existing ? '\n\n' : '';
      return {
        ...prev,
        customLua: `${existing}${separator}${snippetCode}\n`,
      };
    });
    setLuaAppendedNotice(`Appended "${activeSnippet.title}" to customLua.`);
  };

  const handleConfirmLoadRecipe = () => {
    if (!activeRecipe) return;
    const built = buildRecipeWorkspace(activeRecipe.id, activeRecipeAnswers);
    setWorkspace(() => built);
    setConfirmLoadRecipe(false);
    setRecipeLoadedNotice(`Loaded starter recipe "${built.name}".`);
  };

  return (
    <div id="wiki-browser-panel" data-testid="docs-pattern-library" className="flex flex-col h-full min-h-0 bg-[#0c0e12] text-[#eef2f7]">
      <PanelHeader
        title="Docs & Pattern Library"
        subtitle="X4 9.00 guides, proven MD patterns, Lua snippets, and starter recipes"
        icon={<BookOpen className="w-4 h-4 text-[#93c5fd]" />}
        badge={
          <StatusPill tone="info">
            {WIKI_TOPICS.length} guides · {MOD_PATTERNS.length} patterns · {LUA_SNIPPETS.length} snippets · {MOD_RECIPES.length} recipes
          </StatusPill>
        }
      />

      <div className="shrink-0 border-b border-[#262c36] bg-[#11141a] px-3 py-2 flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Docs and pattern library sections" className="flex flex-wrap items-center gap-1.5">
          {TAB_ITEMS.map(({ id, label, icon: Icon }) => {
            const active = section === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`docs-tab-${id}`}
                onClick={() => {
                  setSection(id);
                  setConfirmLoadRecipe(false);
                }}
                className={`h-8 px-3 rounded-md border inline-flex items-center gap-1.5 text-xs font-medium transition-colors cursor-pointer ${
                  active
                    ? 'border-[#3b82f6]/50 bg-[#3b82f6]/15 text-[#93c5fd]'
                    : 'border-[#262c36] bg-[#0c0e12] text-[#a0aab8] hover:text-[#eef2f7] hover:border-[#3b82f6]/35'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
              </button>
            );
          })}
        </div>

        <label className="relative w-full sm:w-72">
          <span className="sr-only">Search docs and patterns</span>
          <Search className="pointer-events-none absolute left-2.5 top-2 w-3.5 h-3.5 text-[#687385]" />
          <input
            type="text"
            data-testid="docs-search-input"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Search guides, patterns, Lua, recipes..."
            className="w-full h-8 rounded-md border border-[#262c36] bg-[#0a0c10] pl-8 pr-3 text-xs text-[#eef2f7] placeholder:text-[#687385] focus:outline-none focus:border-[#3b82f6]"
          />
        </label>
      </div>

      {section === 'guides' && (
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          <aside className="w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-[#262c36] bg-[#0a0c10] flex flex-col min-h-0 max-h-64 md:max-h-none">
            <div className="p-2.5 border-b border-[#262c36] flex flex-wrap gap-1.5 shrink-0">
              {GUIDE_CATEGORIES.map(cat => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setGuideCategory(cat.id)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    guideCategory === cat.id
                      ? 'border-[#3b82f6]/50 bg-[#3b82f6]/15 text-[#93c5fd]'
                      : 'border-[#262c36] bg-[#11141a] text-[#a0aab8] hover:text-[#eef2f7]'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <div className="px-3 py-1.5 text-[11px] font-medium text-[#687385] border-b border-[#262c36]/60 shrink-0">
              Guides ({filteredTopics.length})
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
              {filteredTopics.length === 0 ? (
                <div className="rounded-md border border-[#262c36] bg-[#11141a] p-3 text-xs text-[#687385] text-center">
                  No matching guides.
                </div>
              ) : (
                filteredTopics.map(topic => {
                  const isActive = activeTopic?.id === topic.id;
                  return (
                    <button
                      key={topic.id}
                      type="button"
                      data-testid={`docs-guide-item-${topic.id}`}
                      onClick={() => setSelectedTopicId(topic.id)}
                      className={`w-full text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'border-[#3b82f6]/60 bg-[#3b82f6]/12 text-[#eef2f7]'
                          : 'border-[#262c36] bg-[#11141a] text-[#cbd5e1] hover:border-[#3b82f6]/35'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-1">
                        <span className="text-[11px] font-medium text-[#93c5fd]">{GUIDE_CATEGORY_LABELS[topic.category]}</span>
                      </div>
                      <div className="text-xs font-semibold text-[#eef2f7] leading-snug">{topic.title}</div>
                      <p className="mt-1 text-[11px] text-[#a0aab8] line-clamp-2 leading-relaxed">{topic.summary}</p>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <main className="flex-1 min-w-0 min-h-0 overflow-y-auto p-5 bg-[#0c0e12]">
            {!activeTopic ? (
              <EmptyState
                title="No documentation guides matched"
                description="Clear the search filter or choose another X4 category to inspect guides and code templates."
                icon={<Compass className="w-5 h-5" />}
                dataTestId="docs-empty-state"
              >
                <button
                  type="button"
                  onClick={() => { setSearchQuery(''); setGuideCategory('all'); }}
                  className="rounded-md border border-[#3b82f6]/40 bg-[#3b82f6]/15 px-3 py-1.5 text-xs font-medium text-[#93c5fd] hover:bg-[#3b82f6]/25 cursor-pointer"
                >
                  Reset filters
                </button>
              </EmptyState>
            ) : (
              <article className="max-w-3xl mx-auto rounded-lg border border-[#262c36] bg-[#11141a] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#262c36] pb-4">
                  <div className="min-w-0 space-y-1.5">
                    <StatusPill tone="info">{GUIDE_CATEGORY_LABELS[activeTopic.category]}</StatusPill>
                    <h3 className="text-base font-semibold text-[#eef2f7] leading-snug">{activeTopic.title}</h3>
                    <p className="text-xs text-[#a0aab8] leading-relaxed">{activeTopic.summary}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handlePinTopic(activeTopic.id)}
                      disabled={!selectedNode}
                      title={
                        !selectedNode
                          ? 'Select a node on the Canvas to pin this reference'
                          : selectedNode.properties?.pinnedArticleId === activeTopic.id
                            ? `Unpin from ${selectedNode.label}`
                            : `Pin to ${selectedNode.label}`
                      }
                      className={`h-8 px-2.5 rounded-md border inline-flex items-center gap-1.5 text-[11px] font-medium transition-colors ${
                        !selectedNode
                          ? 'border-[#262c36] bg-[#0a0c10] text-[#687385] cursor-not-allowed'
                          : selectedNode.properties?.pinnedArticleId === activeTopic.id
                            ? 'border-rose-500/40 bg-rose-500/12 text-rose-300 hover:bg-rose-500/20 cursor-pointer'
                            : 'border-[#3b82f6]/40 bg-[#3b82f6]/15 text-[#93c5fd] hover:bg-[#3b82f6]/25 cursor-pointer'
                      }`}
                    >
                      <Pin className="w-3.5 h-3.5" />
                      <span>
                        {!selectedNode
                          ? 'No node selected'
                          : selectedNode.properties?.pinnedArticleId === activeTopic.id
                            ? 'Unpin from node'
                            : `Pin to ${selectedNode.label}`}
                      </span>
                    </button>

                    {activeTopic.egosoftUrl && (
                      <a
                        href={activeTopic.egosoftUrl}
                        target="_blank"
                        rel="noreferrer"
                        referrerPolicy="no-referrer"
                        className="h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] hover:border-[#3b82f6]/40 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#cbd5e1] hover:text-[#eef2f7] transition-colors"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>Official Wiki</span>
                      </a>
                    )}

                    <button
                      type="button"
                      onClick={() => triggerAICopilot(activeTopic.title, activeTopic.codeTemplate)}
                      className="h-8 px-2.5 rounded-md border border-amber-500/35 bg-amber-500/12 hover:bg-amber-500/20 inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-300 transition-colors cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>Ask AI Helper</span>
                    </button>
                  </div>
                </div>

                <DocsMarkdown content={activeTopic.content} />

                {activeTopic.codeTemplate && (
                  <DocsCodeBlock
                    code={activeTopic.codeTemplate}
                    lang={activeTopic.category === 'luaui' ? 'lua' : 'xml'}
                    label={activeTopic.category === 'luaui' ? 'Lua / UIX Example' : 'XML Example'}
                  />
                )}
              </article>
            )}
          </main>
        </div>
      )}

      {section === 'patterns' && (
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          <aside className="w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-[#262c36] bg-[#0a0c10] flex flex-col min-h-0 max-h-72 md:max-h-none">
            <div className="p-2 border-b border-[#262c36] flex flex-wrap gap-1 shrink-0">
              {PATTERN_DOMAIN_FILTERS.map(dom => (
                <button
                  key={dom.id}
                  type="button"
                  data-testid={`patterns-domain-${dom.id}`}
                  onClick={() => setPatternDomainFilter(dom.id)}
                  className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                    patternDomainFilter === dom.id
                      ? 'border-[#3b82f6]/50 bg-[#3b82f6]/15 text-[#93c5fd]'
                      : 'border-[#262c36] bg-[#11141a] text-[#a0aab8] hover:text-[#eef2f7]'
                  }`}
                >
                  {dom.label}
                </button>
              ))}
            </div>
            <div className="px-3 py-1.5 text-[11px] font-medium text-[#687385] border-b border-[#262c36]/60 shrink-0 flex items-center justify-between gap-2">
              <span>Shared WAL patterns ({filteredPatterns.length})</span>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-[#a0aab8] cursor-pointer select-none">
                <input
                  type="checkbox"
                  data-testid="patterns-toggle-superseded"
                  checked={showSuperseded}
                  onChange={e => setShowSuperseded(e.target.checked)}
                  className="accent-[#3b82f6]"
                />
                <span>Superseded</span>
              </label>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
              {filteredPatterns.length === 0 ? (
                <div className="rounded-md border border-[#262c36] bg-[#11141a] p-3 text-xs text-[#687385] text-center">
                  No patterns matched.
                </div>
              ) : (
                filteredPatterns.map(pattern => {
                  const isActive = activePattern?.id === pattern.id;
                  const provenMod = typeof pattern.provenance?.provenMod === 'string'
                    ? pattern.provenance.provenMod
                    : pattern.intentSignature;
                  return (
                    <button
                      key={pattern.id}
                      type="button"
                      data-testid={`docs-pattern-item-${pattern.id}`}
                      onClick={() => {
                        setSelectedPatternId(pattern.id);
                        setStampedNotice(null);
                        setPatternNotice(null);
                        setPatternError(null);
                      }}
                      className={`w-full text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'border-[#3b82f6]/60 bg-[#3b82f6]/12 text-[#eef2f7]'
                          : 'border-[#262c36] bg-[#11141a] text-[#cbd5e1] hover:border-[#3b82f6]/35'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 mb-1">
                        <span className="text-[11px] font-mono uppercase text-[#93c5fd]">{pattern.domain} · v{pattern.version}</span>
                        <StatusPill tone={patternStatusTone(pattern.status)}>{patternStatusLabel(pattern.status)}</StatusPill>
                      </div>
                      <div className="text-xs font-semibold text-[#eef2f7]">{pattern.title}</div>
                      {pattern.rationale && (
                        <p className="mt-1 text-[11px] text-[#a0aab8] line-clamp-2 leading-relaxed">{pattern.rationale}</p>
                      )}
                      <div className="mt-1.5 text-[11px] font-mono text-[#93c5fd] truncate">{provenMod}</div>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <main className="flex-1 min-w-0 min-h-0 overflow-y-auto p-5 bg-[#0c0e12] space-y-4">
            <div className="max-w-3xl mx-auto flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] text-[#a0aab8]">
                SQLite WAL Shared Pattern Library · Evidence-gated 3-tier promotion & reversible rollback
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="patterns-refresh-btn"
                  onClick={() => void refreshPatternList()}
                  className="h-8 px-2.5 rounded-md border border-[#262c36] bg-[#11141a] hover:border-[#3b82f6]/40 inline-flex items-center gap-1.5 text-[11px] text-[#cbd5e1] cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  data-testid="patterns-new-candidate-btn"
                  onClick={() => {
                    setRecordOpen(prev => !prev);
                    setSyncOpen(false);
                    setCandError(null);
                  }}
                  className="h-8 px-3 rounded-md border border-[#3b82f6]/45 bg-[#3b82f6]/15 hover:bg-[#3b82f6]/25 inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#eef2f7] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-[#93c5fd]" />
                  <span>Record Candidate</span>
                </button>
                <button
                  type="button"
                  data-testid="patterns-sync-toggle-btn"
                  onClick={() => {
                    setSyncOpen(prev => !prev);
                    setRecordOpen(false);
                    setSyncErrorMsg(null);
                    setSyncStatusMsg(null);
                  }}
                  className="h-8 px-3 rounded-md border border-[#262c36] bg-[#11141a] hover:border-[#3b82f6]/40 inline-flex items-center gap-1.5 text-[11px] font-medium text-[#cbd5e1] cursor-pointer"
                >
                  <GitBranch className="w-3.5 h-3.5 text-[#93c5fd]" />
                  <span>Team Sync</span>
                </button>
              </div>
            </div>

            {recordOpen && (
              <form
                onSubmit={handleRecordCandidateSubmit}
                data-testid="patterns-record-drawer"
                className="max-w-3xl mx-auto rounded-lg border border-[#3b82f6]/40 bg-[#11141a] p-4 space-y-3 text-xs"
              >
                <div className="flex items-center justify-between gap-2 border-b border-[#262c36] pb-2">
                  <span className="font-semibold text-[#eef2f7]">Record Pattern Candidate</span>
                  <button
                    type="button"
                    onClick={() => setRecordOpen(false)}
                    className="text-[11px] text-[#a0aab8] hover:text-[#eef2f7] cursor-pointer"
                  >
                    Close
                  </button>
                </div>

                {candError && (
                  <div data-testid="patterns-record-error" className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-rose-200">
                    {candError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[#cbd5e1]">Domain</span>
                    <select
                      data-testid="patterns-record-domain"
                      value={candDomain}
                      onChange={e => setCandDomain(e.target.value as PatternDomain)}
                      className="w-full h-8 px-2 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#eef2f7]"
                    >
                      {PATTERN_DOMAINS.map(d => (
                        <option key={d} value={d}>{d}</option>
                      ))}
                    </select>
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[#cbd5e1]">Title</span>
                    <input
                      type="text"
                      data-testid="patterns-record-title"
                      value={candTitle}
                      onChange={e => {
                        const v = e.target.value;
                        setCandTitle(v);
                        if (!candIdEdited) {
                          const s = slugifyCandidateId(v);
                          setCandId(s);
                          if (!candIntent.trim()) setCandIntent(`${candDomain}.custom.${s}`);
                        }
                      }}
                      className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#eef2f7]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[#cbd5e1]">Pattern ID</span>
                    <input
                      type="text"
                      data-testid="patterns-record-id"
                      value={candId}
                      onChange={e => {
                        setCandIdEdited(true);
                        setCandId(e.target.value);
                      }}
                      className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7]"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[#cbd5e1]">Intent Signature</span>
                    <input
                      type="text"
                      data-testid="patterns-record-intent"
                      value={candIntent}
                      onChange={e => setCandIntent(e.target.value)}
                      placeholder="e.g. md.group.kill_listener"
                      className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-[11px] text-[#cbd5e1]">Anti-Pattern Matcher (optional)</span>
                    <input
                      type="text"
                      data-testid="patterns-record-antipattern"
                      value={candAntiPattern}
                      onChange={e => setCandAntiPattern(e.target.value)}
                      placeholder="Deprecated substring flagged in Diagnostics"
                      className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-xs text-[#eef2f7]"
                    />
                  </label>
                </div>

                <label className="block space-y-1">
                  <span className="text-[11px] text-[#cbd5e1]">Snippet Body (XML or Lua)</span>
                  <textarea
                    rows={4}
                    data-testid="patterns-record-snippet"
                    value={candSnippet}
                    onChange={e => setCandSnippet(e.target.value)}
                    className="w-full p-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-[11px] text-[#eef2f7]"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] text-[#cbd5e1]">Rationale</span>
                  <input
                    type="text"
                    data-testid="patterns-record-rationale"
                    value={candRationale}
                    onChange={e => setCandRationale(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#eef2f7]"
                  />
                </label>

                {candSnippet.trim() && (
                  <div className={`rounded-md border px-3 py-2 flex items-center gap-2 text-[11px] ${
                    candidatePortability.portable
                      ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                      : 'border-amber-500/35 bg-amber-500/10 text-amber-200'
                  }`}>
                    {candidatePortability.portable ? (
                      <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span>
                      {candidatePortability.portable
                        ? 'Portability check passed -> stored as verified_static.'
                        : `Portability flagged (${candidatePortability.violations.join('; ')}) -> stored as draft.`}
                    </span>
                  </div>
                )}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setRecordOpen(false)}
                    className="h-8 px-3 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#cbd5e1] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    data-testid="patterns-record-submit"
                    disabled={candBusy}
                    className="h-8 px-3.5 rounded-md border border-[#3b82f6]/55 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 text-xs font-semibold text-[#eef2f7] cursor-pointer disabled:opacity-40"
                  >
                    {candBusy ? 'Saving...' : 'Save Candidate'}
                  </button>
                </div>
              </form>
            )}

            {syncOpen && (
              <div
                data-testid="patterns-sync-drawer"
                className="max-w-3xl mx-auto rounded-lg border border-[#262c36] bg-[#11141a] p-4 space-y-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#262c36] pb-2">
                  <div>
                    <span className="font-semibold text-[#eef2f7]">Git-JSON Pattern Snapshot Exchange</span>
                    <p className="text-[11px] text-[#a0aab8]">
                      Conflict-free WAL merge via <code className="font-mono">x4forge.pattern-library.v1</code> JSON (never copy raw .db files over network shares).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSyncOpen(false)}
                    className="text-[11px] text-[#a0aab8] hover:text-[#eef2f7] cursor-pointer"
                  >
                    Close
                  </button>
                </div>

                {syncErrorMsg && (
                  <div data-testid="patterns-sync-error" className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-rose-200">
                    {syncErrorMsg}
                  </div>
                )}
                {syncStatusMsg && (
                  <div data-testid="patterns-sync-status" className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-emerald-200">
                    {syncStatusMsg}
                  </div>
                )}

                <textarea
                  rows={6}
                  data-testid="patterns-sync-json"
                  placeholder='Click "Export Snapshot" or paste an x4forge.pattern-library.v1 JSON bundle here...'
                  value={syncJsonText}
                  onChange={e => setSyncJsonText(e.target.value)}
                  className="w-full p-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] font-mono text-[11px] text-[#cbd5e1]"
                />

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    data-testid="patterns-export-btn"
                    disabled={syncBusy}
                    onClick={() => void handleExportSnapshot()}
                    className="h-8 px-3 rounded-md border border-[#262c36] bg-[#0a0c10] hover:border-[#3b82f6]/40 inline-flex items-center gap-1.5 text-xs text-[#cbd5e1] cursor-pointer disabled:opacity-40"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Export Snapshot</span>
                  </button>
                  {syncJsonText.trim() && (
                    <button
                      type="button"
                      data-testid="patterns-copy-snapshot-btn"
                      onClick={() => {
                        void navigator.clipboard?.writeText(syncJsonText);
                        setSyncStatusMsg('Copied snapshot JSON to clipboard.');
                      }}
                      className="h-8 px-3 rounded-md border border-[#262c36] bg-[#0a0c10] hover:border-[#3b82f6]/40 text-xs text-[#cbd5e1] cursor-pointer"
                    >
                      Copy JSON
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="patterns-import-btn"
                    disabled={syncBusy || !syncJsonText.trim()}
                    onClick={() => void handleImportSnapshot()}
                    className="h-8 px-3.5 rounded-md border border-[#3b82f6]/55 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 inline-flex items-center gap-1.5 text-xs font-semibold text-[#eef2f7] cursor-pointer disabled:opacity-40"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Import / Merge JSON</span>
                  </button>
                </div>
              </div>
            )}

            {!activePattern ? (
              <EmptyState
                title="No shared WAL patterns matched"
                description="Clear the search filter or toggle Superseded to browse canonical X4 patterns."
                icon={<Puzzle className="w-5 h-5" />}
                dataTestId="docs-empty-state"
              />
            ) : (
              <div className="max-w-3xl mx-auto rounded-lg border border-[#262c36] bg-[#11141a] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#262c36] pb-4">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusPill tone={patternStatusTone(activePattern.status)} dot>
                        {patternStatusLabel(activePattern.status)} · v{activePattern.version}
                      </StatusPill>
                      <span className="text-[11px] font-mono text-[#93c5fd]">{activePattern.domain} · {activePattern.intentSignature}</span>
                    </div>
                    <h3 className="text-base font-semibold text-[#eef2f7]">{activePattern.title}</h3>
                    {activePattern.rationale && (
                      <p className="text-xs text-[#a0aab8] leading-relaxed">{activePattern.rationale}</p>
                    )}
                    {activePattern.supersededBy && (
                      <div className="text-[11px] text-amber-300 font-mono">
                        Superseded by: {activePattern.supersededBy}
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {(BUILTIN_MD_PATTERN_IDS.has(activePattern.id) || activePattern.domain === 'lua') && (
                      <button
                        type="button"
                        data-testid="docs-stamp-pattern-btn"
                        onClick={handleStampPattern}
                        className="h-8 px-3 rounded-md border border-[#3b82f6]/50 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 inline-flex items-center gap-1.5 text-xs font-semibold text-[#eef2f7] transition-colors cursor-pointer"
                      >
                        <Layers className="w-3.5 h-3.5 text-[#93c5fd]" />
                        <span>{BUILTIN_MD_PATTERN_IDS.has(activePattern.id) ? 'Stamp into Workspace' : 'Append Lua'}</span>
                      </button>
                    )}
                    {activePattern.createdBy !== 'builtin' && activePattern.status !== 'draft' && (
                      <button
                        type="button"
                        data-testid="patterns-revert-btn"
                        disabled={revertBusy}
                        onClick={() => void handleRevertPromotion()}
                        className="h-8 px-3 rounded-md border border-amber-500/45 bg-amber-500/15 hover:bg-amber-500/25 inline-flex items-center gap-1.5 text-xs font-semibold text-amber-200 cursor-pointer disabled:opacity-40"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>{revertBusy ? 'Reverting...' : 'Revert Promotion'}</span>
                      </button>
                    )}
                    {onOpenBlueprint && stampedNotice && (
                      <button
                        type="button"
                        onClick={onOpenBlueprint}
                        className="h-8 px-3 rounded-md border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-xs font-medium text-emerald-200 cursor-pointer"
                      >
                        Open MD Canvas
                      </button>
                    )}
                  </div>
                </div>

                {stampedNotice && (
                  <div className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>{stampedNotice}</span>
                  </div>
                )}

                {patternNotice && (
                  <div data-testid="patterns-action-notice" className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>{patternNotice}</span>
                  </div>
                )}

                {patternError && (
                  <div data-testid="patterns-action-error" className="rounded-md border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                    {patternError}
                  </div>
                )}

                <div className="rounded-lg border border-[#262c36] bg-[#0a0c10] p-3.5 space-y-1.5 text-xs">
                  <div className="text-[11px] font-semibold text-[#eef2f7]">Provenance & Metadata</div>
                  <div className="text-[#cbd5e1]"><span className="text-[#687385]">ID:</span> <span className="font-mono">{activePattern.id}</span> · <span className="text-[#687385]">Created by:</span> {activePattern.createdBy}</div>
                  {typeof activePattern.provenance?.provenMod === 'string' && (
                    <div className="text-[#cbd5e1]"><span className="text-[#687385]">Source mod:</span> {activePattern.provenance.provenMod}</div>
                  )}
                  {typeof activePattern.provenance?.file === 'string' && (
                    <div className="font-mono text-[11px] text-[#93c5fd] break-all"><span className="font-sans text-[#687385]">Reference file:</span> {activePattern.provenance.file}</div>
                  )}
                  {typeof activePattern.provenance?.note === 'string' && (
                    <p className="text-[#a0aab8] leading-relaxed pt-1">{activePattern.provenance.note}</p>
                  )}
                  {activePattern.antiPatternBody && (
                    <div className="pt-1 text-[11px] text-amber-300">
                      <span className="text-[#687385]">Deprecated anti-pattern matcher:</span>{' '}
                      <code className="font-mono">{activePattern.antiPatternBody}</code>
                    </div>
                  )}
                </div>

                <DocsCodeBlock
                  code={activePattern.snippetBody}
                  lang={activePattern.domain === 'lua' ? 'lua' : 'xml'}
                  label={activePattern.domain === 'lua' ? 'Canonical Lua Snippet' : 'Compiled Pattern XML Preview'}
                />

                {selectedPatternDetail && selectedPatternDetail.patternId === activePattern.id && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="rounded-lg border border-[#262c36] bg-[#0a0c10] p-3 space-y-2">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#eef2f7]">
                        <ShieldCheck className="w-3.5 h-3.5 text-[#93c5fd]" />
                        <span>Evidence Receipts ({selectedPatternDetail.receipts.length})</span>
                      </div>
                      {selectedPatternDetail.receipts.length === 0 ? (
                        <div className="text-[11px] text-[#687385]">No runtime receipts recorded yet.</div>
                      ) : (
                        <ul className="space-y-1.5">
                          {selectedPatternDetail.receipts.slice(0, 5).map(rc => (
                            <li key={rc.receiptId} className="rounded border border-[#262c36] bg-[#11141a] p-2 text-[11px]">
                              <div className="font-mono text-[#eef2f7]">{rc.modId || 'mod'} · {rc.sourceHash}</div>
                              <div className="text-[#a0aab8]">
                                staticClean={String(rc.staticClean)} · debugLogClean={String(rc.debugLogClean)} · portable={String(rc.portable)}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                      {selectedPatternDetail.metrics.length > 0 && (
                        <div className="pt-1 border-t border-[#262c36]/70 text-[11px] text-[#cbd5e1] font-mono">
                          Latest metric: pitfalls={selectedPatternDetail.metrics[0].pitfallCount}, timers={selectedPatternDetail.metrics[0].pollingTimerCount}, cost={selectedPatternDetail.metrics[0].runtimeCostMs}ms
                        </div>
                      )}
                    </div>

                    <div className="rounded-lg border border-[#262c36] bg-[#0a0c10] p-3 space-y-2">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#eef2f7]">
                        <History className="w-3.5 h-3.5 text-[#93c5fd]" />
                        <span>Revision History ({selectedPatternDetail.revisions.length})</span>
                      </div>
                      {selectedPatternDetail.revisions.length === 0 ? (
                        <div className="text-[11px] text-[#687385]">Builtin seed revision.</div>
                      ) : (
                        <ul className="space-y-1.5">
                          {selectedPatternDetail.revisions.slice(0, 5).map(rev => (
                            <li key={rev.revisionId} className="rounded border border-[#262c36] bg-[#11141a] p-2 text-[11px]">
                              <div className="font-mono text-[#93c5fd]">{rev.previousStatus} → {rev.nextStatus}</div>
                              <div className="text-[#cbd5e1]">{rev.diffSummary}</div>
                              <div className="text-[#687385]">{rev.actor}</div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </main>
        </div>
      )}

      {section === 'lua' && (
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          <aside className="w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-[#262c36] bg-[#0a0c10] flex flex-col min-h-0 max-h-64 md:max-h-none">
            <div className="p-2.5 border-b border-[#262c36] flex flex-wrap gap-1.5 shrink-0">
              {LUA_CATEGORIES.map(cat => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setLuaCategory(cat.id)}
                  className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    luaCategory === cat.id
                      ? 'border-[#3b82f6]/50 bg-[#3b82f6]/15 text-[#93c5fd]'
                      : 'border-[#262c36] bg-[#11141a] text-[#a0aab8] hover:text-[#eef2f7]'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
            <div className="px-3 py-1.5 text-[11px] font-medium text-[#687385] border-b border-[#262c36]/60 shrink-0">
              Guarded Lua snippets ({filteredSnippets.length})
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
              {filteredSnippets.length === 0 ? (
                <div className="rounded-md border border-[#262c36] bg-[#11141a] p-3 text-xs text-[#687385] text-center">
                  No snippets matched.
                </div>
              ) : (
                filteredSnippets.map(snippet => {
                  const isActive = activeSnippet?.id === snippet.id;
                  return (
                    <button
                      key={snippet.id}
                      type="button"
                      data-testid={`docs-lua-item-${snippet.id}`}
                      onClick={() => {
                        setSelectedSnippetId(snippet.id);
                        setLuaAppendedNotice(null);
                      }}
                      className={`w-full text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'border-[#3b82f6]/60 bg-[#3b82f6]/12 text-[#eef2f7]'
                          : 'border-[#262c36] bg-[#11141a] text-[#cbd5e1] hover:border-[#3b82f6]/35'
                      }`}
                    >
                      <div className="text-[11px] font-medium text-[#93c5fd] mb-0.5">{snippet.category}</div>
                      <div className="text-xs font-semibold text-[#eef2f7]">{snippet.title}</div>
                      <p className="mt-1 text-[11px] text-[#a0aab8] line-clamp-2 leading-relaxed">{snippet.description}</p>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <main className="flex-1 min-w-0 min-h-0 overflow-y-auto p-5 bg-[#0c0e12]">
            {!activeSnippet ? (
              <EmptyState
                title="No Lua snippets matched"
                description="Reset filters to inspect guarded RegisterEvent, AddUITriggeredEvent, and Helper.registerMenu snippets."
                icon={<FileCode className="w-5 h-5" />}
                dataTestId="docs-empty-state"
              />
            ) : (
              <div className="max-w-3xl mx-auto rounded-lg border border-[#262c36] bg-[#11141a] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#262c36] pb-4">
                  <div className="min-w-0 space-y-1">
                    <StatusPill tone="info">{activeSnippet.category}</StatusPill>
                    <h3 className="text-base font-semibold text-[#eef2f7]">{activeSnippet.title}</h3>
                    <p className="text-xs text-[#a0aab8] leading-relaxed">{activeSnippet.description}</p>
                  </div>
                  <button
                    type="button"
                    data-testid="docs-append-lua-btn"
                    onClick={handleAppendLua}
                    className="h-8 px-3 rounded-md border border-[#3b82f6]/50 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 inline-flex items-center gap-1.5 text-xs font-semibold text-[#eef2f7] transition-colors cursor-pointer shrink-0"
                  >
                    <FileCode className="w-3.5 h-3.5 text-[#93c5fd]" />
                    <span>Append to Custom Lua</span>
                  </button>
                </div>

                {luaAppendedNotice && (
                  <div className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>{luaAppendedNotice}</span>
                  </div>
                )}

                {activeSnippet.placeholders.length > 0 && (
                  <div className="rounded-lg border border-[#262c36] bg-[#0a0c10] p-3.5 space-y-3">
                    <div className="text-xs font-semibold text-[#eef2f7]">Fill template placeholders</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {activeSnippet.placeholders.map(token => {
                        const key = token.replace(/[<>]/g, '');
                        return (
                          <label key={key} className="block space-y-1">
                            <span className="block text-[11px] font-mono text-[#a0aab8]">{key}</span>
                            <input
                              type="text"
                              data-testid={`docs-lua-placeholder-${key}`}
                              value={activeSnippetValues[key] ?? ''}
                              onChange={e => {
                                const val = e.target.value;
                                setLuaValuesById(prev => ({
                                  ...prev,
                                  [activeSnippet.id]: {
                                    ...(prev[activeSnippet.id] || {}),
                                    [key]: val,
                                  },
                                }));
                              }}
                              placeholder={token}
                              className="w-full h-8 rounded-md border border-[#262c36] bg-[#11141a] px-2.5 text-xs font-mono text-[#eef2f7] placeholder:text-[#687385] focus:outline-none focus:border-[#3b82f6]"
                            />
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                <DocsCodeBlock code={filledLuaPreview} lang="lua" label="Guarded X4 Lua Output" />
              </div>
            )}
          </main>
        </div>
      )}

      {section === 'recipes' && (
        <div className="flex-1 min-h-0 flex flex-col md:flex-row">
          <aside className="w-full md:w-80 shrink-0 border-b md:border-b-0 md:border-r border-[#262c36] bg-[#0a0c10] flex flex-col min-h-0 max-h-64 md:max-h-none">
            <div className="px-3 py-2 text-[11px] font-medium text-[#687385] border-b border-[#262c36]/60 shrink-0">
              Starter recipes ({filteredRecipes.length})
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
              {filteredRecipes.length === 0 ? (
                <div className="rounded-md border border-[#262c36] bg-[#11141a] p-3 text-xs text-[#687385] text-center">
                  No starter recipes matched.
                </div>
              ) : (
                filteredRecipes.map(recipe => {
                  const isActive = activeRecipe?.id === recipe.id;
                  return (
                    <button
                      key={recipe.id}
                      type="button"
                      data-testid={`docs-recipe-item-${recipe.id}`}
                      onClick={() => {
                        setSelectedRecipeId(recipe.id);
                        setConfirmLoadRecipe(false);
                        setRecipeLoadedNotice(null);
                      }}
                      className={`w-full text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'border-[#3b82f6]/60 bg-[#3b82f6]/12 text-[#eef2f7]'
                          : 'border-[#262c36] bg-[#11141a] text-[#cbd5e1] hover:border-[#3b82f6]/35'
                      }`}
                    >
                      <div className="text-xs font-semibold text-[#eef2f7]">{recipe.title}</div>
                      <p className="mt-1 text-[11px] text-[#a0aab8] line-clamp-2 leading-relaxed">{recipe.blurb}</p>
                    </button>
                  );
                })
              )}
            </div>
          </aside>

          <main className="flex-1 min-w-0 min-h-0 overflow-y-auto p-5 bg-[#0c0e12]">
            {!activeRecipe || !activeRecipePreview ? (
              <EmptyState
                title="No starter recipes matched"
                description="Clear search filters to customize validated X4 starter recipes."
                icon={<Wand2 className="w-5 h-5" />}
                dataTestId="docs-empty-state"
              />
            ) : (
              <div className="max-w-3xl mx-auto rounded-lg border border-[#262c36] bg-[#11141a] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#262c36] pb-4">
                  <div className="min-w-0 space-y-1">
                    <StatusPill tone="success" dot>Validated recipe generator</StatusPill>
                    <h3 className="text-base font-semibold text-[#eef2f7]">{activeRecipe.title}</h3>
                    <p className="text-xs text-[#a0aab8] leading-relaxed">{activeRecipe.blurb}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {!confirmLoadRecipe ? (
                      <button
                        type="button"
                        data-testid="docs-load-recipe-btn"
                        onClick={() => setConfirmLoadRecipe(true)}
                        className="h-8 px-3 rounded-md border border-[#3b82f6]/50 bg-[#3b82f6]/20 hover:bg-[#3b82f6]/30 inline-flex items-center gap-1.5 text-xs font-semibold text-[#eef2f7] transition-colors cursor-pointer"
                      >
                        <Wand2 className="w-3.5 h-3.5 text-[#93c5fd]" />
                        <span>Load Recipe Workspace</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid="docs-confirm-recipe-btn"
                          onClick={handleConfirmLoadRecipe}
                          className="h-8 px-3 rounded-md border border-amber-500/50 bg-amber-500/20 hover:bg-amber-500/30 text-xs font-semibold text-amber-200 cursor-pointer"
                        >
                          Confirm Replace Workspace
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmLoadRecipe(false)}
                          className="h-8 px-2.5 rounded-md border border-[#262c36] bg-[#0a0c10] text-xs text-[#a0aab8] hover:text-[#eef2f7] cursor-pointer"
                        >
                          Cancel
                        </button>
                      </>
                    )}
                    {onOpenBlueprint && recipeLoadedNotice && (
                      <button
                        type="button"
                        onClick={onOpenBlueprint}
                        className="h-8 px-3 rounded-md border border-emerald-500/40 bg-emerald-500/15 hover:bg-emerald-500/25 text-xs font-medium text-emerald-200 cursor-pointer"
                      >
                        Open MD Canvas
                      </button>
                    )}
                  </div>
                </div>

                {recipeLoadedNotice && (
                  <div className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200 flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span>{recipeLoadedNotice}</span>
                  </div>
                )}

                <div className="rounded-lg border border-[#262c36] bg-[#0a0c10] p-3.5 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#eef2f7]">Parameters</span>
                    <span className="text-[11px] font-mono text-[#93c5fd]">Workspace: {activeRecipePreview.workspace.name}</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {activeRecipe.questions.map(q => (
                      <label key={q.key} className="block space-y-1">
                        <span className="block text-xs font-medium text-[#cbd5e1]">{q.label}</span>
                        <input
                          type={q.type === 'number' ? 'number' : 'text'}
                          data-testid={`docs-recipe-input-${q.key}`}
                          value={activeRecipeAnswers[q.key] ?? ''}
                          onChange={e => {
                            const val = e.target.value;
                            setRecipeAnswersById(prev => ({
                              ...prev,
                              [activeRecipe.id]: {
                                ...(prev[activeRecipe.id] || {}),
                                [q.key]: val,
                              },
                            }));
                            setConfirmLoadRecipe(false);
                          }}
                          className="w-full h-8 rounded-md border border-[#262c36] bg-[#11141a] px-2.5 text-xs text-[#eef2f7] focus:outline-none focus:border-[#3b82f6]"
                        />
                        <span className="block text-[11px] text-[#687385]">{q.help}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <DocsCodeBlock code={activeRecipePreview.xml} lang="xml" label="Compiled Recipe XML Preview" />
              </div>
            )}
          </main>
        </div>
      )}
    </div>
  );
}
