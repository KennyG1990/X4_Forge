import React from 'react';
import { CheckCircle2, Circle, ExternalLink, Loader2, XCircle } from 'lucide-react';
import type { ModWorkspace } from '../types';
import type { DeployEvidence, ReadinessStage } from '../lib/readiness';
import { buildBeginnerStatus, workspaceHasBeginnerContent, type BeginnerStatusState } from '../lib/experienceMode';

/**
 * DA-2 (#140, owner decision 2026-11-29): Beginner mode is one status line
 * (Validated / Deployed / Seen in game, from the real deploy receipt and game watcher)
 * plus one next action. The graph, warnings and readiness pills live in Expert mode.
 */
interface BeginnerWorkspaceProps {
  workspace: ModWorkspace;
  readinessStages: ReadinessStage[];
  deploy: DeployEvidence | null | undefined;
  diskVersion?: string;
  compileStatus: 'idle' | 'compiling' | 'success' | 'error';
  compileMessage: string;
  onDeploy: () => void;
  onConfirmExperience: () => void;
  onOpenExpert: (target: 'diagnostics' | 'playtest' | 'editor') => void;
}

const stateClasses: Record<BeginnerStatusState, string> = {
  done: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200',
  todo: 'border-slate-500/35 bg-slate-500/10 text-slate-200',
  problem: 'border-red-500/45 bg-red-500/10 text-red-200',
  checking: 'border-sky-500/35 bg-sky-500/10 text-sky-200',
};

const stateIcon = (state: BeginnerStatusState) => {
  if (state === 'done') return <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />;
  if (state === 'problem') return <XCircle className="w-4 h-4 shrink-0" aria-hidden="true" />;
  if (state === 'checking') return <Loader2 className="w-4 h-4 shrink-0 animate-spin" aria-hidden="true" />;
  return <Circle className="w-4 h-4 shrink-0" aria-hidden="true" />;
};

export default function BeginnerWorkspace(props: BeginnerWorkspaceProps) {
  const {
    workspace, readinessStages, deploy, diskVersion, compileStatus, compileMessage,
    onDeploy, onConfirmExperience, onOpenExpert,
  } = props;
  const status = buildBeginnerStatus(readinessStages, { hasContent: workspaceHasBeginnerContent(workspace), deploy });
  const next = status.next;
  const runNext = () => {
    if (next.id === 'deploy') onDeploy();
    else if (next.id === 'confirm') onConfirmExperience();
    else if (next.id === 'show-problems') onOpenExpert('diagnostics');
    else if (next.id === 'show-game-errors') onOpenExpert('playtest');
  };
  const nextTestId = next.id === 'deploy'
    ? 'beginner-open-deploy'
    : next.id === 'confirm' ? 'beginner-confirm-experience' : 'beginner-next-action-button';

  return (
    <section data-testid="beginner-workspace" className="flex-1 min-h-0 overflow-y-auto bg-[#0c0e12] p-6 text-[#eef2f7]">
      <div className="mx-auto max-w-3xl space-y-5">
        <header>
          <div className="text-xs font-semibold text-sky-400">Beginner</div>
          <h1 className="mt-1 text-base font-semibold text-[#eef2f7]">{workspace.name || 'Untitled mod'}</h1>
          {(diskVersion || workspace.version) && (
            <div className="mt-0.5 text-[11px] font-mono text-[#a0aab8]" data-testid="beginner-mod-version">
              content.xml {diskVersion || workspace.version}
            </div>
          )}
        </header>

        <div
          data-testid="beginner-status-line"
          aria-label={status.line}
          className="flex flex-wrap items-stretch gap-2"
        >
          {status.items.map(item => (
            <div
              key={item.id}
              data-testid={`beginner-status-${item.id}`}
              data-state={item.state}
              title={item.detail}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded-md border px-3 py-2 text-xs font-semibold ${stateClasses[item.state]}`}
            >
              {stateIcon(item.state)}
              <span className="truncate">{item.label}</span>
            </div>
          ))}
        </div>

        <div
          data-testid="beginner-next-action"
          data-action={next.id}
          className="rounded-md border border-[#262c36] bg-[#11141a] p-4"
        >
          <div className="text-[11px] font-semibold uppercase tracking-wide text-[#687385]">Next</div>
          {next.actionable ? (
            <button
              type="button"
              data-testid={nextTestId}
              onClick={runNext}
              disabled={next.id === 'deploy' && compileStatus === 'compiling'}
              className="mt-2 w-full rounded-md border border-sky-500/40 bg-sky-600/20 px-3 py-2 text-sm font-semibold text-sky-100 hover:bg-sky-600/30 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            >
              {next.label}
              {next.id === 'deploy' && <ExternalLink className="ml-1 inline w-3.5 h-3.5" aria-hidden="true" />}
            </button>
          ) : (
            <div data-testid="beginner-next-instruction" className="mt-2 text-sm font-semibold text-[#eef2f7]">{next.label}</div>
          )}
          <p className="mt-1.5 text-[11px] leading-relaxed text-[#a0aab8]">{next.hint}</p>
          {compileMessage && next.id === 'deploy' && (
            <div
              data-testid="beginner-compile-message"
              className={`mt-2 text-[11px] ${compileStatus === 'error' ? 'text-red-300' : compileStatus === 'success' ? 'text-emerald-300' : 'text-slate-400'}`}
            >
              {compileMessage}
            </div>
          )}
        </div>

        <button
          type="button"
          data-testid="beginner-open-expert"
          onClick={() => onOpenExpert('editor')}
          className="text-[11px] text-[#a0aab8] underline-offset-2 hover:text-white hover:underline cursor-pointer"
        >
          Edit the mod in Expert mode
        </button>
      </div>
    </section>
  );
}
