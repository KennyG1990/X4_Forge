import { expect, test, type Page } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { workspaceContentHash } from '../../src/lib/workspaceIdentity';
import { sanitizeWorkspace } from '../../src/types';
import { seedServerWorkspace } from './ephemeral';

type WatcherResponse = Record<string, unknown>;
type E2EWindow = Window & {
  AgentRuntime?: { getCurrentWorkspace: () => ReturnType<typeof buildTemplateWorkspace> };
};

async function liveWorkspaceHash(page: Page): Promise<string> {
  const value = await page.evaluate(() => (window as E2EWindow).AgentRuntime!.getCurrentWorkspace());
  return workspaceContentHash(sanitizeWorkspace(value));
}

const workspace = buildTemplateWorkspace('welcome') as unknown as Record<string, unknown>;

async function waitForApp(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('readiness-ladder')).toBeVisible();
  await page.waitForFunction(() => Boolean((window as E2EWindow).AgentRuntime?.getCurrentWorkspace));
  await page.waitForFunction(
    expectedName => (window as E2EWindow).AgentRuntime?.getCurrentWorkspace().name === expectedName,
    workspace.name,
  );
}

test.beforeEach(async ({ page }) => {
  await seedServerWorkspace(workspace);
  // Beginner mode no longer shows the readiness pills (DA-2, #140); these flows are Expert flows.
  await page.addInitScript(() => {
    try {
      if (!localStorage.getItem('x4_forge_experience_mode')) localStorage.setItem('x4_forge_experience_mode', 'expert');
    } catch { /* opaque origins have no storage */ }
  });
  await page.addInitScript(() => {
    localStorage.removeItem('x4_forge_experience_confirmations');
    localStorage.removeItem('x4_mod_studio_workspace');
  });
});

test('readiness ladder routes to evidence, confirms experience, and invalidates after an edit', async ({ page }) => {
  let watcher: WatcherResponse = {
    ok: true,
    status: { lastDeploy: null },
    verdict: { state: 'not_seen', detail: 'No current game evidence.', errorCount: 0 },
    sinceDeploy: { hasDeploy: false, changedSinceDeploy: false, summary: 'No deploy.' },
  };
  await page.route('**/api/agent/debug-watcher/brief**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(watcher) }));
  await page.route('**/api/agent/compile', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ diagnostics: [], validation: { scope: 'full-project' } }) }));
  await waitForApp(page);

  await expect(page.getByTestId('readiness-stage-graph')).toHaveAttribute('data-status', 'pass');
  await expect(page.getByTestId('readiness-stage-package')).toHaveAttribute('data-status', 'pass');
  await expect(page.getByTestId('readiness-stage-deployed')).toHaveAttribute('data-status', 'pending');

  const workspaceHash = await liveWorkspaceHash(page);
  const deployedAt = '2026-07-14T18:00:00.000Z';
  watcher = {
    ok: true,
    status: { lastDeploy: { workspaceName: workspace.name, workspaceHash, deployedAt, deployedPath: 'G:/X4/extensions/x4_welcome_message' } },
    verdict: { state: 'loaded_clean', detail: 'The mod is loaded and running with zero attributed errors.', errorCount: 0 },
    sinceDeploy: { hasDeploy: true, changedSinceDeploy: true, summary: 'Fresh since deploy.', deployedAt, logUpdatedAt: '2026-07-14T18:01:00.000Z' },
  };
  // The App's existing watcher poll picks up the new evidence without a page reload;
  // this matches a real deploy and avoids a second fixture-normalization boot.
  await expect(page.getByTestId('readiness-stage-deployed')).toHaveAttribute('data-status', 'pass');
  await expect(page.getByTestId('readiness-stage-seen')).toHaveAttribute('data-status', 'pass');
  await expect(page.getByTestId('readiness-stage-experience')).toHaveAttribute('data-status', 'pending');

  const packageReadiness = page.getByTestId('readiness-stage-package');
  const validationTab = page.getByTestId('diagnostics-scope-package');
  const validation = page.getByText('FULL-PROJECT VALIDATION', { exact: true });
  await packageReadiness.click();
  await expect(validationTab).toHaveAttribute('aria-pressed', 'true');
  await expect(validation).toBeVisible();
  await expect(page.getByTestId('readiness-evidence')).toContainText('Project valid');

  const installTab = page.getByTestId('diagnostics-scope-install');
  const install = page.getByRole('button', { name: 'Scan Installed Extensions' });
  await installTab.click();
  await expect(installTab).toHaveAttribute('aria-pressed', 'true');
  await expect(install).toBeVisible();
  await expect(validation).toBeHidden();
  await packageReadiness.press('Enter');
  await expect(validationTab).toHaveAttribute('aria-pressed', 'true');
  await expect(validation).toBeVisible();
  await expect(install).toBeHidden();

  const performanceTab = page.getByTestId('diagnostics-scope-performance');
  const performancePanel = page.getByTestId('forge-performance-panel');
  await performanceTab.click();
  await expect(performanceTab).toHaveAttribute('aria-pressed', 'true');
  await expect(performancePanel).toBeVisible();
  await expect(validation).toBeHidden();
  await packageReadiness.click();
  await expect(validationTab).toHaveAttribute('aria-pressed', 'true');
  await expect(validation).toBeVisible();
  await expect(performancePanel).toBeHidden();

  await page.getByTestId('readiness-stage-seen').click();
  await expect(page.getByText('Playtest Workspace', { exact: true })).toBeVisible();

  await page.getByTestId('readiness-stage-experience').click();
  await page.getByTestId('readiness-confirm-experience').click();
  await expect(page.getByTestId('readiness-stage-experience')).toHaveAttribute('data-status', 'pass');

  await page.getByTestId('mode-expert').click();
  await page.locator('[data-sidebar-tab="config"]').click();
  await page.getByPlaceholder('Mod brief synopsis...').fill('Edited after deployment');
  await page.waitForFunction(() => (window as E2EWindow).AgentRuntime?.getCurrentWorkspace().description === 'Edited after deployment');
  await expect(page.getByTestId('readiness-stage-deployed')).toHaveAttribute('data-status', 'stale');
  await expect(page.getByTestId('readiness-stage-seen')).toHaveAttribute('data-status', 'stale');
  await expect(page.getByTestId('readiness-stage-experience')).toHaveAttribute('data-status', 'stale');
});

test('compiler and watcher outages never render false-green readiness', async ({ page }) => {
  await page.route('**/api/agent/debug-watcher/brief**', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'watcher offline' }) }));
  await page.route('**/api/agent/compile', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'compiler offline' }) }));
  await waitForApp(page);

  await expect(page.getByTestId('readiness-stage-package')).toHaveAttribute('data-status', 'unavailable');
  await expect(page.getByTestId('readiness-stage-deployed')).toHaveAttribute('data-status', 'unavailable');
  await expect(page.getByTestId('readiness-stage-seen')).toHaveAttribute('data-status', 'unavailable');
  await expect(page.locator('[data-testid^="readiness-stage-"][data-status="pass"]')).toHaveCount(1);
});
