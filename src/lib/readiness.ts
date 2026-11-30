import type { PackageDiagnostic } from '../types';
import type { WatcherVerdictState } from './watcherVerdict';
import { parseX4UiGameVerificationSnapshot, type X4UiGameVerificationSnapshot } from './x4UiGameVerification';

export const READINESS_STAGE_IDS = ['graph', 'package', 'deployed', 'seen', 'experience'] as const;
export type ReadinessStageId = typeof READINESS_STAGE_IDS[number];
export type ReadinessStatus = 'pass' | 'warning' | 'fail' | 'pending' | 'stale' | 'unavailable';
export type ReadinessOwner = 'canvas' | 'diagnostics' | 'playtest';

export interface DeployEvidence {
  validationOutcome?: string;
  deployReceiptId?: string;
  workspaceName?: string;
  workspaceHash?: string;
  deployedAt?: string;
  deployedPath?: string;
  stagingPath?: string;
  /** Optional exact fingerprint of the deployed regular file tree. */
  deployedFingerprint?: string;
  /** DA-2 (#140): source-folder fingerprint of the shipped files (compared with disk). */
  sourceFingerprint?: string;
}

export interface ReadinessWatcherEvidence {
  phase: 'loading' | 'ready' | 'error';
  error?: string;
  verdict?: { state: WatcherVerdictState; detail: string; errorCount: number };
  sinceDeploy?: { hasDeploy: boolean; changedSinceDeploy: boolean; summary: string; deployedAt?: string; logUpdatedAt?: string };
  lastDeploy?: DeployEvidence | null;
}

export interface ExperienceConfirmation {
  workspaceName: string;
  workspaceHash: string;
  deployedAt: string;
  confirmedAt: string;
  /** Optional X4 UI-specific binding; legacy global confirmations omit this. */
  x4UiSnapshot?: X4UiGameVerificationSnapshot;
}

export interface ReadinessStage {
  id: ReadinessStageId;
  label: string;
  shortLabel: string;
  status: ReadinessStatus;
  summary: string;
  evidence: string;
  owner: ReadinessOwner;
}

export interface BuildReadinessInput {
  workspaceName: string;
  workspaceHash: string;
  graphDiagnostics: PackageDiagnostic[];
  packageDiagnostics: PackageDiagnostic[];
  diagnosticSource: 'checking' | 'project' | 'local';
  watcher: ReadinessWatcherEvidence;
  confirmation?: ExperienceConfirmation | null;
  differentDiskFileCount?: number;
  diskSourceDrifted?: boolean;
  /**
   * DA-2 (#140): current source-folder fingerprint of a folder-backed mod. When both this
   * and the deploy's sourceFingerprint exist, Deploy and In game compare against disk.
   */
  diskSourceHash?: string;
}

export const EXPERIENCE_CONFIRMATIONS_KEY = 'x4_forge_experience_confirmations';

export function parseExperienceConfirmations(raw: string | null | undefined): Record<string, ExperienceConfirmation> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const valid: Record<string, ExperienceConfirmation> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const item = value as Partial<ExperienceConfirmation>;
      if (
        typeof item?.workspaceName === 'string' &&
        typeof item.workspaceHash === 'string' &&
        typeof item.deployedAt === 'string' &&
        typeof item.confirmedAt === 'string'
      ) {
        const confirmation: ExperienceConfirmation = {
          workspaceName: item.workspaceName,
          workspaceHash: item.workspaceHash,
          deployedAt: item.deployedAt,
          confirmedAt: item.confirmedAt,
        };
        if (Object.prototype.hasOwnProperty.call(item, 'x4UiSnapshot')) {
          const snapshot = parseX4UiGameVerificationSnapshot(item.x4UiSnapshot);
          if (snapshot !== null) confirmation.x4UiSnapshot = snapshot;
        }
        valid[key] = confirmation;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

/**
 * Identity an experience confirmation binds to: the disk fingerprint when the deploy is
 * proven against disk (DA-2, #140), otherwise the canvas workspace hash.
 */
export function readinessConfirmationIdentity(
  workspaceHash: string,
  diskSourceHash: string | undefined,
  deploy: DeployEvidence | null | undefined,
): string {
  return deploy?.sourceFingerprint && diskSourceHash && deploy.sourceFingerprint === diskSourceHash
    ? `disk:${diskSourceHash}`
    : workspaceHash;
}

const countSeverity = (items: PackageDiagnostic[], severity: PackageDiagnostic['severity']) =>
  items.filter(item => item.severity === severity).length;

function diagnosticStage(
  id: 'graph' | 'package',
  label: string,
  diagnostics: PackageDiagnostic[],
  owner: ReadinessOwner,
  differentDiskFileCount = 0,
  diskSourceDrifted = false,
): ReadinessStage {
  const errors = countSeverity(diagnostics, 'error');
  const warnings = countSeverity(diagnostics, 'warning');
  const coverageGaps = id === 'package' ? diagnostics.filter(item => item.coverageGap === true).length : 0;
  const driftNote = id === 'package'
    ? differentDiskFileCount > 0
      ? ` Snapshot differs from disk in ${differentDiskFileCount} file(s) — reload from disk to validate current files.`
      : diskSourceDrifted
        ? ' Workspace snapshot is behind disk — reload from disk to validate current files.'
        : ''
    : '';
  if (errors > 0) return {
    id, label: id === 'graph' ? 'Graph invalid' : 'Project validation failed',
    shortLabel: id === 'graph' ? 'Graph' : 'Validation', status: 'fail', owner,
    summary: `${errors} error${errors === 1 ? '' : 's'}`,
    evidence: `${errors} blocking error(s), ${warnings} warning(s) in current workspace evidence.${driftNote}`,
  };
  if (coverageGaps > 0) return {
    id, label: 'Project checks incomplete', shortLabel: 'Validation', status: 'warning', owner,
    summary: 'Coverage incomplete',
    evidence: `${coverageGaps} validation ${coverageGaps === 1 ? 'check is' : 'checks are'} incomplete.${warnings ? ` ${warnings} warning(s) need review.` : ''}${driftNote}`,
  };
  if (warnings > 0) return {
    id, label, shortLabel: id === 'graph' ? 'Graph' : 'Validation', status: 'warning', owner,
    summary: `Valid · ${warnings} warning${warnings === 1 ? '' : 's'}`,
    evidence: `No blocking errors; ${warnings} warning(s) need review.${driftNote}`,
  };
  return {
    id, label, shortLabel: id === 'graph' ? 'Graph' : 'Validation', status: 'pass', owner,
    summary: 'Valid', evidence: `Current workspace has zero blocking errors or warnings.${driftNote}`,
  };
}

export function buildReadinessStages(input: BuildReadinessInput): ReadinessStage[] {
  const graph = diagnosticStage('graph', 'Graph valid', input.graphDiagnostics, 'canvas');

  let pkg: ReadinessStage;
  if (input.diagnosticSource === 'checking') {
    pkg = { id: 'package', label: 'Project valid', shortLabel: 'Validation', status: 'pending', owner: 'diagnostics', summary: 'Checking', evidence: 'The full-project validator is checking the current workspace.' };
  } else if (input.diagnosticSource === 'local') {
    pkg = { id: 'package', label: 'Project valid', shortLabel: 'Validation', status: 'unavailable', owner: 'diagnostics', summary: 'Validator offline', evidence: 'Only local graph heuristics ran; schema, corpus, and cross-file validity are not proven.' };
  } else {
    pkg = diagnosticStage(
      'package',
      'Project valid',
      input.packageDiagnostics,
      'diagnostics',
      input.differentDiskFileCount || 0,
      Boolean(input.diskSourceDrifted),
    );
  }

  const deploy = input.watcher.lastDeploy;
  let deployed: ReadinessStage;
  if (input.watcher.phase === 'loading') {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'pending', owner: 'playtest', summary: 'Checking', evidence: 'Loading Studio deploy evidence.' };
  } else if (input.watcher.phase === 'error') {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'unavailable', owner: 'playtest', summary: 'Evidence offline', evidence: input.watcher.error || 'Deploy evidence is unavailable.' };
  } else if (!deploy || !input.watcher.sinceDeploy?.hasDeploy) {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'pending', owner: 'playtest', summary: 'Not deployed', evidence: 'No Studio deploy metadata exists for this mod in the current server session.' };
  } else if (!deploy.deployedPath) {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'pending', owner: 'playtest', summary: 'Staged only', evidence: deploy.stagingPath ? `Built to staging at ${deploy.stagingPath}, but no X4 extensions path was written.` : 'Deploy metadata has no game extensions path.' };
  } else if (deploy.sourceFingerprint && input.diskSourceHash && deploy.sourceFingerprint !== input.diskSourceHash) {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'stale', owner: 'playtest', summary: 'Disk changed', evidence: `The mod folder on disk changed after the ${deploy.deployedAt || 'previous'} deploy. Deploy again to ship the current files.` };
  } else if (!(deploy.sourceFingerprint && input.diskSourceHash) && !deploy.workspaceHash) {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'stale', owner: 'playtest', summary: 'Identity unknown', evidence: 'A deploy exists, but it predates workspace-hash evidence and cannot prove these current bytes.' };
  } else if (!(deploy.sourceFingerprint && input.diskSourceHash)
    && (deploy.workspaceHash !== input.workspaceHash || (deploy.workspaceName && deploy.workspaceName !== input.workspaceName))) {
    deployed = { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'stale', owner: 'playtest', summary: 'Workspace changed', evidence: `The current workspace differs from the ${deploy.deployedAt || 'previous'} deploy. Deploy again to refresh proof.` };
  } else {
    deployed = deploy.validationOutcome && deploy.validationOutcome !== 'validation-clean'
      ? { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'warning', owner: 'playtest',
        summary: 'Deployed with qualifications', evidence: `${deploy.validationOutcome}; receipt ${deploy.deployReceiptId || 'unavailable'}. Not a clean validation result.` }
      : { id: 'deployed', label: 'Deployed', shortLabel: 'Deploy', status: 'pass', owner: 'playtest', summary: 'Current bytes', evidence: `${deploy.deployedPath} · ${deploy.deployedAt || 'time unavailable'}` };
  }

  const verdict = input.watcher.verdict;
  let seen: ReadinessStage;
  if (deployed.status === 'stale') {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'stale', owner: 'playtest', summary: 'Deploy stale', evidence: 'Game evidence cannot certify workspace bytes newer than the last deploy.' };
  } else if (deployed.status !== 'pass' && deployed.status !== 'warning') {
    // A current deploy with validation qualifications still shipped these bytes, so the
    // game watcher may certify that they loaded (DA-2, #140).
    seen = {
      id: 'seen', label: 'Seen in game', shortLabel: 'In game',
      status: deployed.status === 'unavailable' ? 'unavailable' : 'pending', owner: 'playtest',
      summary: deployed.status === 'unavailable' ? 'Deploy proof offline' : 'Deploy first',
      evidence: 'A successful, current hash-matching deploy is required before log activity can certify these workspace bytes.',
    };
  } else if (input.watcher.phase !== 'ready' || !verdict) {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: input.watcher.phase === 'error' ? 'unavailable' : 'pending', owner: 'playtest', summary: input.watcher.phase === 'error' ? 'Watcher offline' : 'Checking', evidence: input.watcher.error || 'Loading the server watcher verdict.' };
  } else if (verdict.state === 'no_log') {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'unavailable', owner: 'playtest', summary: 'No debug log', evidence: verdict.detail };
  } else if (verdict.state === 'stale') {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'stale', owner: 'playtest', summary: 'Log predates deploy', evidence: verdict.detail };
  } else if (verdict.state === 'not_seen') {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'pending', owner: 'playtest', summary: 'Not seen yet', evidence: verdict.detail };
  } else if (verdict.state === 'loaded_with_errors') {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'fail', owner: 'playtest', summary: `Seen · ${verdict.errorCount} errors`, evidence: verdict.detail };
  } else {
    seen = { id: 'seen', label: 'Seen in game', shortLabel: 'In game', status: 'pass', owner: 'playtest', summary: 'Loaded clean', evidence: verdict.detail };
  }

  const confirmationMatches = Boolean(
    input.confirmation &&
    deploy?.deployedAt &&
    input.confirmation.workspaceName === input.workspaceName &&
    input.confirmation.workspaceHash === readinessConfirmationIdentity(input.workspaceHash, input.diskSourceHash, deploy) &&
    input.confirmation.deployedAt === deploy.deployedAt
  );
  const experience: ReadinessStage = seen.status !== 'pass'
    ? { id: 'experience', label: 'Experience confirmed', shortLabel: 'Experience', status: seen.status === 'stale' ? 'stale' : 'pending', owner: 'playtest', summary: 'Waiting', evidence: 'First obtain a current, clean in-game signal; then confirm what you personally saw and used.' }
    : confirmationMatches
      ? { id: 'experience', label: 'Experience confirmed', shortLabel: 'Experience', status: 'pass', owner: 'playtest', summary: 'User confirmed', evidence: `Confirmed ${input.confirmation?.confirmedAt} for this exact deploy.` }
      : { id: 'experience', label: 'Experience confirmed', shortLabel: 'Experience', status: 'pending', owner: 'playtest', summary: 'Needs your check', evidence: 'Machine evidence is clean. Confirm only after you personally see and use the intended experience.' };

  return [graph, pkg, deployed, seen, experience];
}

export function runReadinessSelftest() {
  const diag = (severity: PackageDiagnostic['severity']): PackageDiagnostic => ({ severity, category: 'syntax', code: `test.${severity}`, domain: 'md', filePath: 'md/test.xml', message: severity });
  const deploy: DeployEvidence = { workspaceName: 'W', workspaceHash: 'hash', deployedAt: '2026-07-14T12:00:00.000Z', deployedPath: 'G:/extensions/w' };
  const readyWatcher: ReadinessWatcherEvidence = {
    phase: 'ready', lastDeploy: deploy,
    sinceDeploy: { hasDeploy: true, changedSinceDeploy: true, summary: 'fresh' },
    verdict: { state: 'loaded_clean', detail: 'loaded clean', errorCount: 0 },
  };
  const base: BuildReadinessInput = { workspaceName: 'W', workspaceHash: 'hash', graphDiagnostics: [], packageDiagnostics: [], diagnosticSource: 'project', watcher: readyWatcher };
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });
  const stage = (over: Partial<BuildReadinessInput>, id: ReadinessStageId) => buildReadinessStages({ ...base, ...over }).find(item => item.id === id)!;

  ok('fixed_five_stage_order', buildReadinessStages(base).map(s => s.id).join(',') === READINESS_STAGE_IDS.join(','));
  ok('graph_error_fails', stage({ graphDiagnostics: [diag('error')] }, 'graph').status === 'fail');
  ok('graph_warning_not_green', stage({ graphDiagnostics: [diag('warning')] }, 'graph').status === 'warning');
  ok('package_checking_pending', stage({ diagnosticSource: 'checking' }, 'package').status === 'pending');
  ok('package_offline_unavailable', stage({ diagnosticSource: 'local' }, 'package').status === 'unavailable');
  const invalidProject = stage({ packageDiagnostics: [diag('error')] }, 'package');
  ok('package_error_fails', invalidProject.status === 'fail' && invalidProject.label === 'Project validation failed');
  const gap: PackageDiagnostic = { ...diag('info'), coverageGap: true };
  const incompleteProject = stage({ packageDiagnostics: [gap] }, 'package');
  ok('package_gap_is_nonblocking_and_incomplete', incompleteProject.status === 'warning' && incompleteProject.summary === 'Coverage incomplete');
  ok('package_info_without_gap_stays_pass', stage({ packageDiagnostics: [diag('info')] }, 'package').status === 'pass');
  ok('package_error_takes_precedence_over_gap', stage({ packageDiagnostics: [diag('error'), gap] }, 'package').status === 'fail');
  ok('no_deploy_pending', stage({ watcher: { phase: 'ready', lastDeploy: null, sinceDeploy: { hasDeploy: false, changedSinceDeploy: false, summary: 'none' }, verdict: { state: 'not_seen', detail: 'none', errorCount: 0 } } }, 'deployed').status === 'pending');
  ok('no_deploy_blocks_seen_even_if_log_has_markers', stage({ watcher: { phase: 'ready', lastDeploy: null, sinceDeploy: { hasDeploy: false, changedSinceDeploy: false, summary: 'none' }, verdict: { state: 'loaded_clean', detail: 'old marker', errorCount: 0 } } }, 'seen').status === 'pending');
  ok('staging_is_not_deployed', stage({ watcher: { ...readyWatcher, lastDeploy: { ...deploy, deployedPath: undefined, stagingPath: 'F:/stage' } } }, 'deployed').status === 'pending');
  ok('missing_hash_is_stale', stage({ watcher: { ...readyWatcher, lastDeploy: { ...deploy, workspaceHash: undefined } } }, 'deployed').status === 'stale');
  ok('workspace_edit_invalidates_deploy', stage({ workspaceHash: 'new-hash' }, 'deployed').status === 'stale');
  ok('matching_deploy_passes', stage({}, 'deployed').status === 'pass');
  ok('qualified_deploy_is_not_clean_green', stage({ watcher: { ...readyWatcher,
    lastDeploy: { ...deploy, validationOutcome: 'accepted-findings', deployReceiptId: 'ar_fixture' } } }, 'deployed').status === 'warning');
  ok('qualified_current_deploy_still_lets_the_game_watcher_certify_loading', stage({ watcher: { ...readyWatcher,
    lastDeploy: { ...deploy, validationOutcome: 'incomplete-checks', deployReceiptId: 'ar_fixture' } } }, 'seen').status === 'pass');
  ok('no_log_unavailable', stage({ watcher: { ...readyWatcher, verdict: { state: 'no_log', detail: 'no log', errorCount: 0 } } }, 'seen').status === 'unavailable');
  ok('stale_log_is_stale', stage({ watcher: { ...readyWatcher, verdict: { state: 'stale', detail: 'old', errorCount: 0 } } }, 'seen').status === 'stale');
  ok('runtime_errors_fail_seen', stage({ watcher: { ...readyWatcher, verdict: { state: 'loaded_with_errors', detail: 'bad', errorCount: 2 } } }, 'seen').status === 'fail');
  ok('clean_watcher_passes_seen', stage({}, 'seen').status === 'pass');
  ok('unconfirmed_experience_pending', stage({}, 'experience').status === 'pending');
  ok('matching_confirmation_passes', stage({ confirmation: { workspaceName: 'W', workspaceHash: 'hash', deployedAt: deploy.deployedAt!, confirmedAt: '2026-07-14T12:05:00.000Z' } }, 'experience').status === 'pass');
  ok('old_confirmation_invalidated', stage({ confirmation: { workspaceName: 'W', workspaceHash: 'old', deployedAt: deploy.deployedAt!, confirmedAt: '2026-07-14T12:05:00.000Z' } }, 'experience').status === 'pending');
  ok('corrupt_confirmation_store_fails_soft', Object.keys(parseExperienceConfirmations('{broken')).length === 0);
  ok('confirmation_store_filters_bad_rows', Object.keys(parseExperienceConfirmations(JSON.stringify({ good: { workspaceName: 'W', workspaceHash: 'h', deployedAt: 'd', confirmedAt: 'c' }, bad: { workspaceName: 2 } }))).join(',') === 'good');
  ok('disk_diff_note_surfaces_on_package_evidence', stage({ packageDiagnostics: [diag('error')], differentDiskFileCount: 3 }, 'package').evidence.includes('Snapshot differs from disk in 3 file(s)'));
  ok('disk_drift_note_surfaces_when_count_zero', stage({ packageDiagnostics: [diag('error')], diskSourceDrifted: true }, 'package').evidence.includes('Workspace snapshot is behind disk'));
  // DA-2 (#140): a folder-backed deploy is compared with disk, not with the canvas copy.
  const diskDeploy: DeployEvidence = { ...deploy, workspaceHash: 'deployed-import-hash', sourceFingerprint: '0123456789abcdef:800' };
  const diskWatcher: ReadinessWatcherEvidence = { ...readyWatcher, lastDeploy: diskDeploy };
  ok('deploy_matching_disk_passes_even_when_canvas_hash_differs',
    stage({ watcher: diskWatcher, workspaceHash: 'old-canvas-copy', diskSourceHash: '0123456789abcdef:800' }, 'deployed').status === 'pass');
  ok('seen_follows_a_disk_matching_deploy',
    stage({ watcher: diskWatcher, workspaceHash: 'old-canvas-copy', diskSourceHash: '0123456789abcdef:800' }, 'seen').status === 'pass');
  const diskChanged = stage({ watcher: diskWatcher, workspaceHash: 'deployed-import-hash', diskSourceHash: 'fedcba9876543210:801' }, 'deployed');
  ok('deploy_is_stale_when_disk_changed_after_it', diskChanged.status === 'stale' && diskChanged.summary === 'Disk changed');
  ok('disk_bound_confirmation_passes_experience',
    stage({ watcher: diskWatcher, workspaceHash: 'old-canvas-copy', diskSourceHash: '0123456789abcdef:800',
      confirmation: { workspaceName: 'W', workspaceHash: 'disk:0123456789abcdef:800', deployedAt: deploy.deployedAt!, confirmedAt: '2026-07-14T12:05:00.000Z' } }, 'experience').status === 'pass');
  ok('deploy_without_source_fingerprint_keeps_workspace_hash_rule',
    stage({ workspaceHash: 'new-hash', diskSourceHash: '0123456789abcdef:800' }, 'deployed').status === 'stale');

  const passed = checks.filter(check => check.pass).length;
  return { allPassed: passed === checks.length, passed, total: checks.length, checks };
}
