import type { ModWorkspace } from '../types';
import type { DeployEvidence, ReadinessStage, ReadinessStatus } from './readiness';

function detectSourceBackedContent(workspace: Pick<ModWorkspace, 'passthroughFiles'>) {
  let hasSourceAiScripts = false;
  let hasSourceLibraries = false;
  let hasSourceDiffs = false;
  for (const pf of workspace.passthroughFiles || []) {
    if (!pf || typeof pf.path !== 'string' || pf.omitted || pf.contentEncoding === 'base64') continue;
    if (typeof pf.content !== 'string' || !pf.content.trim()) continue;
    const rel = pf.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!/\.xml$/i.test(rel)) continue;
    if (/^aiscripts\/.+\.xml$/i.test(rel)) hasSourceAiScripts = true;
    if (/^libraries\/(wares|baskets|jobs|god)\.xml$/i.test(rel)) hasSourceLibraries = true;
    if (/<diff\b/i.test(pf.content)) hasSourceDiffs = true;
  }
  return { hasSourceAiScripts, hasSourceLibraries, hasSourceDiffs };
}

export const EXPERIENCE_MODE_KEY = 'x4_forge_experience_mode';
export type ExperienceMode = 'beginner' | 'expert';
export type BeginnerStep = 'idea' | 'customize' | 'validate' | 'deploy' | 'confirm';
export type WorkspaceView = 'blueprint' | 'ui-designer' | 'aiscripts' | 'libraries' | 'xmlpatch' | 'contracts' | 'translation' | 'wiki' | 'project' | 'galaxy';

export const BEGINNER_STEPS: Array<{ id: BeginnerStep; label: string; description: string }> = [
  { id: 'idea', label: 'Choose idea', description: 'Start from a proven template or keep the current mod.' },
  { id: 'customize', label: 'Customize', description: 'Edit the selected part in its real visual editor.' },
  { id: 'validate', label: 'Validate', description: 'Resolve graph and package blockers before shipping.' },
  { id: 'deploy', label: 'Deploy', description: 'Review the package and deploy through the guarded wizard.' },
  { id: 'confirm', label: 'Confirm in game', description: 'Use machine evidence, then confirm what you saw.' },
];

export function parseExperienceMode(raw: string | null | undefined): ExperienceMode {
  return raw === 'expert' ? 'expert' : 'beginner';
}

export function workspaceHasBeginnerContent(workspace: ModWorkspace): boolean {
  const source = detectSourceBackedContent(workspace);
  return workspace.nodes.some(node => node.type !== 'comment')
    || workspace.uiWidgets.length > 0
    || (workspace.xmlPatches?.length ?? 0) > 0
    || source.hasSourceDiffs
    || (workspace.tFiles?.length ?? 0) > 0
    || (workspace.aiScripts?.length ?? 0) > 0
    || source.hasSourceAiScripts
    || (workspace.wares?.length ?? 0) > 0
    || (workspace.jobs?.length ?? 0) > 0
    || source.hasSourceLibraries
    || Boolean(workspace.customLua?.trim());
}

export function beginnerEditorForWorkspace(
  workspace: ModWorkspace,
  selection: 'node' | 'widget' | null = null,
): WorkspaceView {
  const source = detectSourceBackedContent(workspace);
  const editablePatches = workspace.xmlPatches?.length ?? 0;
  if (selection === 'widget') return 'ui-designer';
  if (selection === 'node') return 'blueprint';
  if (workspace.nodes.some(node => node.type !== 'comment')) return 'blueprint';
  if (workspace.uiWidgets.length > 0 || workspace.customLua?.trim()) return 'ui-designer';
  if (((workspace.aiScripts?.length ?? 0) > 0 || source.hasSourceAiScripts) && editablePatches === 0) return 'aiscripts';
  if (((workspace.wares?.length ?? 0) > 0 || (workspace.jobs?.length ?? 0) > 0 || source.hasSourceLibraries) && editablePatches === 0) return 'libraries';
  if (editablePatches > 0 || source.hasSourceDiffs) return 'xmlpatch';
  if ((workspace.tFiles?.length ?? 0) > 0) return 'translation';
  if ((workspace.aiScripts?.length ?? 0) > 0 || source.hasSourceAiScripts) return 'aiscripts';
  if ((workspace.wares?.length ?? 0) > 0 || (workspace.jobs?.length ?? 0) > 0 || source.hasSourceLibraries) return 'libraries';
  return 'blueprint';
}

const severity: Record<ReadinessStatus, number> = {
  fail: 6,
  unavailable: 5,
  stale: 4,
  pending: 3,
  warning: 2,
  pass: 1,
};

export function combinedValidationStatus(stages: ReadinessStage[]): ReadinessStatus {
  const relevant = stages.filter(stage => stage.id === 'graph' || stage.id === 'package');
  return relevant.reduce<ReadinessStatus>((worst, stage) => severity[stage.status] > severity[worst] ? stage.status : worst, 'pass');
}

/**
 * DA-2 (#140, owner decision 2026-11-29): Beginner mode shows one status line
 * (Validated / Deployed / Seen in game) plus one next action. Graph, warnings and the
 * readiness pills belong to Expert mode.
 */
export type BeginnerStatusState = 'done' | 'todo' | 'problem' | 'checking';
export interface BeginnerStatusItem {
  id: 'validated' | 'deployed' | 'seen';
  label: string;
  state: BeginnerStatusState;
  detail: string;
}
export type BeginnerNextActionId =
  | 'choose-idea' | 'show-problems' | 'wait' | 'deploy' | 'load-in-game' | 'show-game-errors' | 'confirm' | 'none';
export interface BeginnerNextAction {
  id: BeginnerNextActionId;
  label: string;
  hint: string;
  /** False for an instruction the player carries out outside the Studio. */
  actionable: boolean;
}
export interface BeginnerStatus {
  items: BeginnerStatusItem[];
  line: string;
  next: BeginnerNextAction;
}

const OUTCOME_NOTES: Record<string, string> = {
  'incomplete-checks': 'some checks could not run',
  'accepted-findings': 'with reviewed findings',
  'outstanding-findings': 'with open findings',
};

export function buildBeginnerStatus(
  stages: ReadinessStage[],
  options: { hasContent: boolean; deploy?: DeployEvidence | null },
): BeginnerStatus {
  const byId = (id: ReadinessStage['id']) => stages.find(item => item.id === id);
  const pkg = byId('package');
  const deployed = byId('deployed');
  const seen = byId('seen');
  const experience = byId('experience');
  const deployCurrent = deployed?.status === 'pass' || deployed?.status === 'warning';

  let validated: BeginnerStatusItem;
  const outcome = options.deploy?.validationOutcome;
  if (deployCurrent && outcome) {
    const note = outcome === 'validation-clean' ? '' : (OUTCOME_NOTES[outcome] || outcome.replace(/-/g, ' '));
    validated = { id: 'validated', label: 'Validated', state: 'done',
      detail: `Validated by the deploy check${note ? ` (${note})` : ''}.` };
  } else if (!pkg || pkg.status === 'pending') {
    validated = { id: 'validated', label: 'Checking', state: 'checking', detail: 'The mod on disk is being checked.' };
  } else if (pkg.status === 'pass' || pkg.status === 'warning') {
    validated = { id: 'validated', label: 'Validated', state: 'done', detail: 'The current files on disk pass validation.' };
  } else if (pkg.status === 'fail') {
    validated = { id: 'validated', label: `Not valid: ${pkg.summary}`, state: 'problem', detail: pkg.evidence };
  } else {
    validated = { id: 'validated', label: 'Not validated', state: 'todo', detail: pkg.evidence };
  }

  let deployedItem: BeginnerStatusItem;
  if (deployCurrent) {
    deployedItem = { id: 'deployed', label: 'Deployed', state: 'done', detail: deployed!.evidence };
  } else if (deployed?.status === 'stale') {
    deployedItem = { id: 'deployed', label: 'Changed since the last deploy', state: 'todo', detail: deployed.evidence };
  } else if (deployed?.status === 'unavailable') {
    deployedItem = { id: 'deployed', label: 'Deploy record unavailable', state: 'todo', detail: deployed.evidence };
  } else {
    deployedItem = {
      id: 'deployed', label: 'Not deployed', state: deployed?.summary === 'Checking' ? 'checking' : 'todo',
      detail: deployed?.evidence || 'No deploy yet.',
    };
  }

  let seenItem: BeginnerStatusItem;
  if (seen?.status === 'pass') {
    seenItem = { id: 'seen', label: 'Seen in game', state: 'done', detail: seen.evidence };
  } else if (seen?.status === 'fail') {
    seenItem = { id: 'seen', label: 'Errors in game', state: 'problem', detail: seen.evidence };
  } else {
    seenItem = { id: 'seen', label: 'Not seen in game yet', state: 'todo', detail: seen?.evidence || 'Waiting for the game.' };
  }

  const items = [validated, deployedItem, seenItem];
  let next: BeginnerNextAction;
  if (!options.hasContent) {
    next = { id: 'choose-idea', label: 'Choose a starting template', hint: 'Pick one from the template menu at the top of the Studio.', actionable: false };
  } else if (validated.state === 'problem') {
    next = { id: 'show-problems', label: 'Show the problems', hint: 'Opens Expert mode at the validation results.', actionable: true };
  } else if (validated.state === 'checking') {
    next = { id: 'wait', label: 'Checking the mod…', hint: 'This updates by itself.', actionable: false };
  } else if (deployedItem.state !== 'done') {
    next = { id: 'deploy', label: 'Deploy to X4…', hint: 'Opens the guarded deploy wizard; nothing is written until you confirm.', actionable: true };
  } else if (seenItem.state === 'problem') {
    next = { id: 'show-game-errors', label: 'Show the game errors', hint: 'Opens Expert mode at the playtest evidence.', actionable: true };
  } else if (seenItem.state !== 'done') {
    next = { id: 'load-in-game', label: 'Start X4 and load a save', hint: 'This line updates by itself once the game loads the mod.', actionable: false };
  } else if (experience?.status !== 'pass') {
    next = { id: 'confirm', label: 'I saw it and it worked', hint: 'Confirm only what you personally saw in game.', actionable: true };
  } else {
    next = { id: 'none', label: 'Nothing to do', hint: 'Switch to Expert mode to edit the mod.', actionable: false };
  }
  return { items, line: items.map(item => item.label).join(' · '), next };
}

export function runExperienceModeSelftest() {
  const workspace = (over: Partial<ModWorkspace> = {}): ModWorkspace => ({
    id: 'w', name: 'W', version: '1', author: 'A', description: '', nodes: [], links: [], uiWidgets: [],
    uiTheme: { backgroundColor: '#000', borderColor: '#000', accentColor: '#000', opacity: 1, showIcons: true },
    ...over,
  });
  const stage = (id: ReadinessStage['id'], status: ReadinessStatus): ReadinessStage => ({
    id, status, label: id, shortLabel: id, summary: status, evidence: status, owner: id === 'graph' ? 'canvas' : 'diagnostics',
  });
  const checks: Array<{ name: string; pass: boolean; detail?: unknown }> = [];
  const ok = (name: string, pass: boolean, detail?: unknown) => checks.push({ name, pass, detail });

  ok('default_is_beginner', parseExperienceMode(null) === 'beginner');
  ok('corrupt_preference_fails_to_beginner', parseExperienceMode('power-user') === 'beginner');
  ok('expert_preference_round_trips', parseExperienceMode('expert') === 'expert');
  ok('empty_routes_to_template_canvas', beginnerEditorForWorkspace(workspace()) === 'blueprint');
  ok('node_routes_to_blueprint', beginnerEditorForWorkspace(workspace({ nodes: [{ id: 'n', type: 'action', xmlTag: 'set_value', label: 'Set', x: 0, y: 0, properties: {}, propertiesSchema: [], inputs: [], outputs: [], includeInBuild: true }] })) === 'blueprint');
  ok('ui_routes_to_ui_designer', beginnerEditorForWorkspace(workspace({ uiWidgets: [{ id: 'u', type: 'button', label: 'Button', x: 0, y: 0, w: 1, h: 1, properties: {} }] })) === 'ui-designer');
  ok('patch_routes_to_patch_editor', beginnerEditorForWorkspace(workspace({ xmlPatches: [{ id: 'p', targetFile: 'libraries/wares.xml', sel: '/wares/ware', action: 'add', content: '<ware/>', note: '' }] })) === 'xmlpatch');
  ok('translation_routes_to_tfile_editor', beginnerEditorForWorkspace(workspace({ tFiles: [{ languageId: '44', fileName: '0001-L044.xml', pages: [] }] })) === 'translation');
  ok('selected_widget_wins_in_mixed_workspace', beginnerEditorForWorkspace(workspace({ nodes: [{ id: 'n', type: 'action', xmlTag: 'set_value', label: 'Set', x: 0, y: 0, properties: {}, propertiesSchema: [], inputs: [], outputs: [], includeInBuild: true }], uiWidgets: [{ id: 'u', type: 'button', label: 'Button', x: 0, y: 0, w: 1, h: 1, properties: {} }] }), 'widget') === 'ui-designer');
  ok('comment_only_is_empty', !workspaceHasBeginnerContent(workspace({ nodes: [{ id: 'c', type: 'comment', xmlTag: 'comment', label: 'Note', x: 0, y: 0, properties: {}, propertiesSchema: [], inputs: [], outputs: [], includeInBuild: false }] })));
  const passthroughAiWs = workspace({ passthroughFiles: [{ path: 'aiscripts/order.custom.xml', content: '<aiscript name="order.custom"><attention min="unknown"><actions/></attention></aiscript>', reason: 'partial' }] });
  ok('passthrough_aiscript_has_beginner_content', workspaceHasBeginnerContent(passthroughAiWs));
  ok('passthrough_aiscript_routes_to_aiscripts', beginnerEditorForWorkspace(passthroughAiWs) === 'aiscripts');
  ok('package_failure_cannot_be_green', combinedValidationStatus([stage('graph', 'pass'), stage('package', 'fail')]) === 'fail');
  ok('offline_package_cannot_be_green', combinedValidationStatus([stage('graph', 'pass'), stage('package', 'unavailable')]) === 'unavailable');
  // DA-2 (#140): one status line plus one next action.
  const ladder = (pkg: ReadinessStatus, dep: ReadinessStatus, seen: ReadinessStatus, exp: ReadinessStatus = 'pending') =>
    [stage('graph', 'fail'), stage('package', pkg), stage('deployed', dep), stage('seen', seen), stage('experience', exp)];
  const empty = buildBeginnerStatus(ladder('pass', 'pending', 'pending'), { hasContent: false });
  ok('beginner_empty_workspace_asks_for_a_template', empty.next.id === 'choose-idea' && empty.items.length === 3);
  const broken = buildBeginnerStatus(ladder('fail', 'pending', 'pending'), { hasContent: true });
  ok('beginner_problems_come_first', broken.next.id === 'show-problems' && broken.items[0].state === 'problem');
  ok('beginner_ignores_graph_heuristics', buildBeginnerStatus(ladder('pass', 'pending', 'pending'), { hasContent: true }).next.id === 'deploy');
  ok('beginner_stale_deploy_asks_to_deploy', buildBeginnerStatus(ladder('pass', 'stale', 'stale'), { hasContent: true }).next.id === 'deploy');
  const receipt = buildBeginnerStatus(ladder('fail', 'warning', 'pending'), { hasContent: true, deploy: { validationOutcome: 'incomplete-checks' } });
  ok('beginner_validated_comes_from_the_deploy_receipt_when_deploy_is_current',
    receipt.items[0].state === 'done' && receipt.items[0].detail.includes('deploy check') && receipt.next.id === 'load-in-game' && !receipt.next.actionable);
  const seenClean = buildBeginnerStatus(ladder('pass', 'pass', 'pass'), { hasContent: true, deploy: { validationOutcome: 'validation-clean' } });
  ok('beginner_seen_then_confirm', seenClean.line === 'Validated · Deployed · Seen in game' && seenClean.next.id === 'confirm');
  ok('beginner_game_errors_route_to_expert', buildBeginnerStatus(ladder('pass', 'pass', 'fail'), { hasContent: true }).next.id === 'show-game-errors');
  ok('beginner_all_done', buildBeginnerStatus(ladder('pass', 'pass', 'pass', 'pass'), { hasContent: true }).next.id === 'none');

  const passed = checks.filter(check => check.pass).length;
  return { allPassed: passed === checks.length, passed, total: checks.length, checks };
}
