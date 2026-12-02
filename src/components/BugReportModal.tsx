/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * B52 & #88 — "Report a Bug" modal + Sanitized Troubleshooting Evidence Pack. Collects a title +
 * description, shows the exact technical context attached (nothing hidden), and hands off to a
 * PREFILLED GitHub new-issue page in the user's browser (they submit under their own account —
 * nothing is auto-uploaded). Also previews and exports a sanitized store-only `.zip` pack locally.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Archive, Bug, Check, Copy, Download, Eye, ExternalLink, FileText } from 'lucide-react';
import { buildBugReport, BUG_TRACKER_REPO } from '../lib/bugReport';
import { ModalShell } from './ui';

export interface BugReportModMetadata {
  forgeVersion?: string;
  modId?: string;
  modVersion?: string;
  sourceHash?: string;
}

interface BugReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Auto-gathered environment (version/build/platform/workspace…) shown to the user verbatim. */
  context: Record<string, string>;
  modMetadata?: BugReportModMetadata;
}

interface EvidencePackPayload {
  forgeVersion: string;
  modId?: string;
  modVersion?: string;
  sourceHash?: string;
  deployReceiptJson?: string;
  diagnosticsJson?: string;
  gameLog?: string;
  logAnchor?: string;
  reproSteps?: string;
}

interface EvidencePackPreviewState {
  payload: EvidencePackPayload;
  files: string[];
  unavailable: Array<{ item: string; reason: string }>;
}

export default function BugReportModal({ isOpen, onClose, context, modMetadata }: BugReportModalProps) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [includeContext, setIncludeContext] = useState(true);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');

  const [logAnchor, setLogAnchor] = useState('');
  const [selectedLogName, setSelectedLogName] = useState('');
  const [selectedLogText, setSelectedLogText] = useState<string | undefined>(undefined);
  const [packBusy, setPackBusy] = useState<'preview' | 'download' | null>(null);
  const [packError, setPackError] = useState('');
  const [packPreview, setPackPreview] = useState<EvidencePackPreviewState | null>(null);
  const [packDownloadedName, setPackDownloadedName] = useState('');

  const report = useMemo(
    () => buildBugReport({ title, description, context, includeContext }),
    [title, description, context, includeContext],
  );

  useEffect(() => {
    setPackPreview(null);
    setPackError('');
    setPackDownloadedName('');
  }, [description, logAnchor, selectedLogName, selectedLogText, isOpen]);

  if (!isOpen) return null;

  const openIssue = () => {
    if (!report.ok || !report.issueUrl) { setError(report.error || 'Could not build the report.'); return; }
    setError('');
    if (report.truncated) void navigator.clipboard?.writeText(report.body || '');
    window.open(report.issueUrl, '_blank', 'noopener,noreferrer');
  };

  const copyReport = async () => {
    const body = report.ok ? report.body || '' : `${title}\n\n${description}`;
    try {
      await navigator.clipboard.writeText(`Bug report for ${BUG_TRACKER_REPO}:\n\n# ${title}\n\n${body}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { setError('Clipboard unavailable — select and copy the text manually.'); }
  };

  const handleLogFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      setSelectedLogName('');
      setSelectedLogText(undefined);
      return;
    }
    try {
      const text = await file.text();
      setSelectedLogName(file.name);
      setSelectedLogText(text);
      setPackError('');
    } catch {
      setSelectedLogName('');
      setSelectedLogText(undefined);
      setPackError('Could not read selected log file.');
    }
  };

  const handlePreviewEvidencePack = async () => {
    setPackBusy('preview');
    setPackError('');
    setPackDownloadedName('');
    try {
      const [historyRes, diagRes, gameLogRes] = await Promise.all([
        fetch('/api/agent/history?kind=deploy&limit=1').catch(() => null),
        fetch('/api/agent/diagnostics').catch(() => null),
        selectedLogText === undefined ? fetch('/api/agent/runtime/game-log').catch(() => null) : Promise.resolve(null),
      ]);

      let deployReceiptJson: string | undefined;
      if (historyRes?.ok) {
        const histData = await historyRes.json() as {
          rows?: Array<{
            id?: string;
            receiptId?: string;
            receiptStatus?: string;
            ts?: string;
            durationMs?: number;
            outcome?: { status?: string; code?: string; stage?: string };
          }>;
        };
        const latest = histData.rows?.[0];
        if (latest) {
          deployReceiptJson = JSON.stringify({
            id: latest.receiptId || latest.id || 'deploy',
            status: latest.receiptStatus || (latest.outcome?.status === 'ok' ? 'committed' : 'failed'),
            schema: 'forge.history-deploy-summary.v1',
            metadata: { route: 'deploy', mode: 'deploy' },
            times: { at: latest.ts, durationMs: latest.durationMs },
            failure: latest.outcome?.status === 'error'
              ? { code: latest.outcome.code, stage: latest.outcome.stage }
              : undefined,
          });
        }
      }

      let diagnosticsJson: string | undefined;
      if (diagRes?.ok) {
        const diagData = await diagRes.json() as { diagnostics?: unknown[] };
        if (Array.isArray(diagData.diagnostics)) {
          diagnosticsJson = JSON.stringify(diagData.diagnostics);
        }
      }

      let gameLog: string | undefined = selectedLogText;
      if (gameLog === undefined && gameLogRes?.ok) {
        const gameLogData = await gameLogRes.json() as { logAvailable?: boolean; tailLines?: unknown[] };
        if (gameLogData.logAvailable && Array.isArray(gameLogData.tailLines) && gameLogData.tailLines.length > 0) {
          gameLog = gameLogData.tailLines.map(line => String(line)).join('\n');
        }
      }

      const trimmedSteps = [title.trim() ? `# ${title.trim()}` : '', description.trim()].filter(Boolean).join('\n\n');
      const payload: EvidencePackPayload = {
        forgeVersion: modMetadata?.forgeVersion || context['App version'] || 'unknown',
        ...(modMetadata?.modId ? { modId: modMetadata.modId } : {}),
        ...(modMetadata?.modVersion ? { modVersion: modMetadata.modVersion } : {}),
        ...(modMetadata?.sourceHash ? { sourceHash: modMetadata.sourceHash } : {}),
        ...(deployReceiptJson ? { deployReceiptJson } : {}),
        ...(diagnosticsJson ? { diagnosticsJson } : {}),
        ...(gameLog?.trim() ? { gameLog } : {}),
        ...(logAnchor.trim() ? { logAnchor: logAnchor.trim() } : {}),
        ...(trimmedSteps ? { reproSteps: trimmedSteps } : {}),
      };

      const previewRes = await fetch('/api/reference/evidence-pack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, preview: true }),
      });
      const previewData = await previewRes.json() as {
        files?: string[];
        unavailable?: Array<{ item: string; reason: string }>;
        error?: string;
      };
      if (!previewRes.ok || !Array.isArray(previewData.files)) {
        throw new Error(previewData.error || 'Could not prepare troubleshooting evidence pack preview.');
      }

      setPackPreview({
        payload,
        files: previewData.files,
        unavailable: Array.isArray(previewData.unavailable) ? previewData.unavailable : [],
      });
    } catch (err) {
      setPackPreview(null);
      setPackError(err instanceof Error ? err.message : 'Could not prepare troubleshooting evidence pack preview.');
    } finally {
      setPackBusy(null);
    }
  };

  const handleDownloadEvidencePack = async () => {
    if (!packPreview) return;
    setPackBusy('download');
    setPackError('');
    try {
      const res = await fetch('/api/reference/evidence-pack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(packPreview.payload),
      });
      const data = await res.json() as { zipBase64?: string; error?: string };
      if (!res.ok || typeof data.zipBase64 !== 'string' || !data.zipBase64) {
        throw new Error(data.error || 'Could not export sanitized troubleshooting evidence pack.');
      }
      const binary = atob(data.zipBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/zip' });
      const safeSlug = String(modMetadata?.modId || context['Workspace'] || 'mod')
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 48) || 'mod';
      const filename = `x4-forge-evidence-${safeSlug}.zip`;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setPackDownloadedName(filename);
    } catch (err) {
      setPackError(err instanceof Error ? err.message : 'Could not export sanitized troubleshooting evidence pack.');
    } finally {
      setPackBusy(null);
    }
  };

  return (
    <ModalShell
      title="Report a Bug"
      subtitle={`Pre-filled GitHub issue for ${BUG_TRACKER_REPO}`}
      icon={<Bug className="w-4 h-4 text-amber-400" />}
      borderTone="amber"
      onClose={onClose}
      dataTestId="bug-report-modal"
      maxWidthClass="max-w-[560px]"
      zIndexClass="z-[300]"
      bodyClassName="min-h-0 flex-1 overflow-y-auto custom-scrollbar p-4 space-y-3 text-xs text-slate-300"
      footer={(
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="bug-open-github"
              onClick={openIssue}
              disabled={!title.trim()}
              className="flex-1 px-3 py-2 rounded-md text-xs font-medium bg-amber-600/20 text-amber-200 border border-amber-500/35 hover:bg-amber-600/30 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer flex items-center justify-center gap-1.5 transition-colors"
            >
              <ExternalLink className="w-3.5 h-3.5" /> Open GitHub issue
            </button>
            <button
              type="button"
              data-testid="bug-copy"
              onClick={() => void copyReport()}
              className="px-3 py-2 rounded-md text-xs font-medium bg-white/[0.04] text-slate-200 border border-white/10 hover:bg-white/[0.08] cursor-pointer flex items-center gap-1.5 transition-colors"
              title="Copy the full report as text (fallback if you don't use GitHub)"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />} {copied ? 'Copied' : 'Copy report'}
            </button>
          </div>
          {report.ok && report.truncated && (
            <p className="text-[11px] text-amber-300/90 leading-snug">
              Long report: the GitHub page will show a shortened version — the full text is copied to your clipboard automatically; paste it into the issue.
            </p>
          )}
        </div>
      )}
    >
      <p className="text-slate-400 leading-relaxed">
        This opens a <span className="text-slate-200">pre-filled bug report</span> on the X4 Forge GitHub page
        (<span className="font-mono text-[11px] text-slate-300">{BUG_TRACKER_REPO}</span>) — review it there and press
        <span className="text-slate-200"> Submit</span>. Submitting needs a free GitHub account; no GitHub?
        Use <span className="text-slate-200">Copy report</span> and paste it in Discord instead.
      </p>

      <div>
        <label className="block text-[11px] font-medium text-slate-300 mb-1">Short title *</label>
        <input
          data-testid="bug-title"
          value={title}
          onChange={e => { setTitle(e.target.value); setError(''); }}
          placeholder="e.g. Deploy button does nothing after switching workspace"
          className="w-full bg-[#0a0d12] border border-white/10 rounded-md px-2.5 py-2 text-xs text-slate-100 outline-none focus:border-amber-500/50 transition-colors"
        />
      </div>

      <div>
        <label className="block text-[11px] font-medium text-slate-300 mb-1">What happened? Steps to reproduce?</label>
        <textarea
          data-testid="bug-description"
          value={description}
          onChange={e => setDescription(e.target.value)}
          rows={5}
          placeholder={'1. What you did\n2. What you expected\n3. What actually happened'}
          className="w-full bg-[#0a0d12] border border-white/10 rounded-md px-2.5 py-2 text-slate-100 outline-none focus:border-amber-500/50 resize-y font-mono text-[11.5px] leading-relaxed transition-colors"
        />
      </div>

      {/* Context — shown verbatim so nothing rides along invisibly */}
      <div className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3">
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input type="checkbox" checked={includeContext} onChange={e => setIncludeContext(e.target.checked)} className="accent-sky-500" />
          <span className="text-[11px] text-slate-300 font-medium">Attach technical details (recommended)</span>
        </label>
        {includeContext && (
          <div className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-[11px] text-slate-400">
            {Object.entries(context).map(([k, v]) => (
              <React.Fragment key={k}><span>{k}</span><span className="text-slate-300 truncate">{v}</span></React.Fragment>
            ))}
          </div>
        )}
      </div>

      {/* #88: Local sanitized troubleshooting evidence pack */}
      <div
        data-testid="evidence-pack-section"
        className="rounded-lg border border-white/[0.08] bg-white/[0.02] p-3 space-y-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-200">
            <Archive className="w-3.5 h-3.5 text-sky-400" />
            <span>Troubleshooting Evidence Pack (.zip)</span>
          </div>
          <span className="text-[10px] text-slate-400">Sanitized locally · preview before export</span>
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Gathers workspace diagnostics, latest deploy summary, runtime game-log excerpt, and your reproduction steps into a sanitized ZIP. User paths and API keys are removed; nothing is uploaded automatically.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="block space-y-1">
            <span className="block text-[10px] font-medium text-slate-400">Optional game-log anchor text</span>
            <input
              type="text"
              data-testid="evidence-pack-anchor"
              value={logAnchor}
              onChange={e => setLogAnchor(e.target.value)}
              placeholder="e.g. [mymod] booted"
              className="w-full bg-[#0a0d12] border border-white/10 rounded-md px-2 py-1.5 text-[11px] text-slate-100 outline-none focus:border-sky-500/50"
            />
          </label>
          <label className="block space-y-1">
            <span className="block text-[10px] font-medium text-slate-400">
              Optional debug log file {selectedLogName ? `(${selectedLogName})` : ''}
            </span>
            <input
              type="file"
              accept=".txt,.log"
              data-testid="evidence-pack-log-file"
              onChange={e => void handleLogFileChange(e)}
              className="block w-full text-[11px] text-slate-300 file:mr-2 file:rounded file:border file:border-white/10 file:bg-white/[0.06] file:px-2 file:py-1 file:text-[10px] file:text-slate-200 hover:file:bg-white/[0.1]"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="evidence-pack-preview-btn"
            onClick={() => void handlePreviewEvidencePack()}
            disabled={packBusy !== null}
            className="px-2.5 py-1.5 rounded-md text-[11px] font-medium border border-sky-500/35 bg-sky-500/15 text-sky-200 hover:bg-sky-500/25 disabled:opacity-50 cursor-pointer inline-flex items-center gap-1.5 transition-colors"
          >
            <Eye className="w-3.5 h-3.5" />
            <span>{packBusy === 'preview' ? 'Preparing preview...' : 'Preview Evidence Pack'}</span>
          </button>
          <button
            type="button"
            data-testid="evidence-pack-download-btn"
            onClick={() => void handleDownloadEvidencePack()}
            disabled={!packPreview || packBusy !== null}
            className="px-2.5 py-1.5 rounded-md text-[11px] font-medium border border-emerald-500/35 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5 transition-colors"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{packBusy === 'download' ? 'Packaging ZIP...' : 'Download Sanitized Pack (.zip)'}</span>
          </button>
        </div>

        {packPreview && (
          <div
            data-testid="evidence-pack-preview-list"
            className="rounded border border-white/10 bg-[#0a0d12] p-2.5 space-y-1.5 text-[11px] font-mono"
          >
            <div className="text-slate-300 font-sans font-semibold flex items-center gap-1.5">
              <FileText className="w-3.5 h-3.5 text-sky-400" />
              <span>Reviewed contents ({packPreview.files.length} file(s)):</span>
            </div>
            <ul className="space-y-0.5 text-emerald-300">
              {packPreview.files.map(file => (
                <li key={file}>+ {file}</li>
              ))}
            </ul>
            {packPreview.unavailable.length > 0 && (
              <ul className="space-y-0.5 text-slate-400 pt-1 border-t border-white/[0.06]">
                {packPreview.unavailable.map(entry => (
                  <li key={entry.item}>- unavailable: {entry.item} ({entry.reason})</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {packDownloadedName && (
          <div
            data-testid="evidence-pack-downloaded"
            className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
          >
            Downloaded <span className="font-mono">{packDownloadedName}</span> — open the ZIP to review its contents before sharing.
          </div>
        )}

        {packError && (
          <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-200">
            {packError}
          </div>
        )}
      </div>

      {error && <div className="rounded-md border border-rose-500/40 bg-rose-500/10 text-rose-200 px-3 py-2 text-[11px]">{error}</div>}
    </ModalShell>
  );
}
