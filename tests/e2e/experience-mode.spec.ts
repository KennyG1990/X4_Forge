import { expect, test, type Page } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { workspaceContentHash } from '../../src/lib/workspaceIdentity';
import { sanitizeWorkspace } from '../../src/types';
import { seedServerWorkspace } from './ephemeral';

type E2EWindow = Window & {
  AgentRuntime?: { getCurrentWorkspace: () => ReturnType<typeof buildTemplateWorkspace> };
};

async function liveWorkspaceHash(page: Page): Promise<string> {
  const value = await page.evaluate(() => (window as E2EWindow).AgentRuntime!.getCurrentWorkspace());
  return workspaceContentHash(sanitizeWorkspace(value));
}

const workspace = buildTemplateWorkspace('welcome');

async function bootBeginner(page: Page, corruptPreference = false) {
  await seedServerWorkspace(workspace);
  await page.addInitScript((corrupt: boolean) => {
    localStorage.removeItem('x4_mod_studio_workspace');
    localStorage.removeItem('x4_mod_studio_version');
    if (corrupt) localStorage.setItem('x4_forge_experience_mode', 'not-a-mode');
    else localStorage.removeItem('x4_forge_experience_mode');
  }, corruptPreference);
  await page.route('**/api/agent/compile', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ diagnostics: [], validation: { scope: 'full-project' } }) }));
  await page.route('**/api/agent/debug-watcher/brief**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, status: { lastDeploy: null }, verdict: { state: 'not_seen', detail: 'No current game evidence.', errorCount: 0 }, sinceDeploy: { hasDeploy: false, changedSinceDeploy: false, summary: 'No deploy.' } }) }));
  await page.goto('/');
  await expect(page.getByTestId('beginner-workspace')).toBeVisible();
  await page.waitForFunction((name: string) => (window as E2EWindow).AgentRuntime?.getCurrentWorkspace().name === name, workspace.name);
  const healthCard = page.getByTestId('health-card');
  await healthCard.waitFor({ state: 'visible', timeout: 1_500 }).catch(() => undefined);
  if (await healthCard.isVisible()) await page.getByTestId('health-card-dismiss').click();
}

// DA-2 (#140, owner decision): Beginner is one status line plus one next action; the graph,
// warnings and readiness pills appear only in Expert mode.
test('Beginner shows one status line and one next action; graph, warnings and pills stay in Expert', async ({ page }) => {
  await bootBeginner(page);

  const line = page.getByTestId('beginner-status-line');
  await expect(line).toBeVisible();
  await expect(line.locator('[data-testid^="beginner-status-"]')).toHaveCount(3);
  await expect(page.getByTestId('beginner-status-validated')).toHaveAttribute('data-state', 'done');
  await expect(page.getByTestId('beginner-status-deployed')).toContainText('Not deployed');
  await expect(page.getByTestId('beginner-status-seen')).toContainText('Not seen in game yet');
  await expect(page.getByTestId('beginner-next-action')).toHaveAttribute('data-action', 'deploy');
  await expect(page.getByTestId('beginner-next-action').getByRole('button')).toHaveCount(1);

  // Expert-only surfaces are absent.
  await expect(page.locator('[data-testid^="readiness-stage-"]')).toHaveCount(0);
  await expect(page.locator('[data-testid^="canvas-node-"]')).toHaveCount(0);
  await expect(page.locator('[data-testid^="beginner-step-"]')).toHaveCount(0);
  await expect(page.locator('#view_selection_modes')).toHaveCount(0);
  await expect(page.locator('#side_panel')).toHaveCount(0);
  await expect(page.getByTestId('native-project-files')).toHaveCount(0);
  const studioActions = page.getByTestId('studio-menu-button');
  await studioActions.click();
  const studioMenu = page.getByTestId('studio-menu');
  await expect(studioMenu.locator('[data-global-action="sync-mod"], [data-global-action="agent-api"], [data-global-action="ai-settings"]')).toHaveCount(0);
  await expect(studioMenu.getByRole('button', { name: 'Studio Settings' })).toBeVisible();
  await expect(studioMenu.getByRole('button', { name: 'Reset Workspace…' })).toBeVisible();
  await expect(studioMenu.getByTestId('report-bug-button')).toBeVisible();
  await studioActions.press('Escape');
  await expect(page.getByTestId('mode-beginner')).toHaveAttribute('aria-pressed', 'true');

  const initialHash = await liveWorkspaceHash(page);
  await page.getByTestId('mode-expert').click();
  await expect(page.locator('#view_selection_modes')).toBeVisible();
  await expect(page.locator('#side_panel')).toBeVisible();
  await expect(page.getByTestId('native-project-files')).toBeVisible();
  await expect(page.locator('[data-testid^="readiness-stage-"]').first()).toBeVisible();
  await expect(page.locator('#antigravity_ide_container')).toHaveCount(0);
  expect(await liveWorkspaceHash(page)).toBe(initialHash);

  await page.getByTestId('mode-beginner').click();
  await expect(page.getByTestId('beginner-status-line')).toBeVisible();
  await expect(page.getByTestId('native-project-files')).toHaveCount(0);
  expect(await liveWorkspaceHash(page)).toBe(initialHash);
});

test('corrupt preference falls back safely and a blocking error becomes the one next action', async ({ page }) => {
  await seedServerWorkspace(workspace);
  await page.addInitScript(() => {
    localStorage.removeItem('x4_mod_studio_workspace');
    localStorage.setItem('x4_forge_experience_mode', 'broken');
  });
  await page.route('**/api/agent/compile', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ diagnostics: [{ severity: 'error', category: 'syntax', code: 'test.blocker', domain: 'md', filePath: 'md/test.xml', message: 'Blocking package error' }], validation: { scope: 'full-project' } }) }));
  await page.route('**/api/agent/debug-watcher/brief**', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'watcher offline' }) }));
  await page.goto('/');
  await expect(page.getByTestId('beginner-workspace')).toBeVisible();
  await page.waitForFunction((name: string) => (window as E2EWindow).AgentRuntime?.getCurrentWorkspace().name === name, workspace.name);

  await expect(page.getByTestId('beginner-status-validated')).toHaveAttribute('data-state', 'problem');
  await expect(page.getByTestId('beginner-next-action')).toHaveAttribute('data-action', 'show-problems');
  await expect(page.getByTestId('beginner-open-deploy')).toHaveCount(0);
  await expect(page.getByTestId('beginner-confirm-experience')).toHaveCount(0);
  await expect(page.getByTestId('beginner-status-seen')).not.toHaveAttribute('data-state', 'done');

  // The next action hands the detail to Expert mode instead of showing warnings in Beginner.
  await page.getByTestId('beginner-next-action-button').click();
  await expect(page.getByTestId('mode-expert')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#side_panel')).toBeVisible();
});

test('Beginner deploy action opens the existing guarded wizard without deploying', async ({ page }) => {
  let deployCalls = 0;
  await page.route('**/api/schema/config', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ config: { modWorkspacePath: 'F:/scratch/x4-forge-e2e', x4GamePath: 'G:/X4' }, resolved: { mdExists: true }, loaded: true }) }));
  await page.route('**/api/agent/deploy-verify', route => { deployCalls += 1; return route.fulfill({ status: 500, body: '{}' }); });
  await bootBeginner(page);

  await page.getByTestId('beginner-open-deploy').click();
  await expect(page.getByText('Compile & Deploy Wizard', { exact: true })).toBeVisible();
  expect(deployCalls).toBe(0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(deployCalls).toBe(0);
});
