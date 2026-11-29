import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { seedServerWorkspace } from './ephemeral';

async function gotoAndDismissStartupOverlays(page: Page) {
  const schemaConfigDone = page
    .waitForResponse(
      res => res.url().includes('/api/schema/config') && res.request().method() === 'GET',
      { timeout: 15_000 },
    )
    .catch(() => null);
  await page.goto('/');
  await expect(page.getByTestId('studio-workspace')).toBeVisible({ timeout: 15_000 });
  await schemaConfigDone;

  const wizard = page.getByTestId('first-run-wizard');
  await wizard.waitFor({ state: 'visible', timeout: 2_500 }).catch(() => undefined);
  if (await wizard.isVisible()) {
    await wizard.getByRole('button', { name: 'Dismiss setup' }).click();
    await expect(wizard).toHaveCount(0);
  }

  const healthCard = page.getByTestId('health-card');
  await healthCard.waitFor({ state: 'visible', timeout: 1_500 }).catch(() => undefined);
  if (await healthCard.isVisible()) {
    await page.getByTestId('health-card-dismiss').click();
    await expect(healthCard).toHaveCount(0);
  }
}

test('Sidebar drawers render cleanly under Concept A styling and preserve core workflows & negative paths (UI-P6B)', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const shotDir = process.env.FORGE_UIP6B_SHOT_DIR || '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });
  const initial = buildTemplateWorkspace('welcome');
  await seedServerWorkspace(initial as unknown as Record<string, unknown>);

  await page.addInitScript(() => {
    localStorage.setItem('x4_forge_experience_mode', 'expert');
    localStorage.setItem('x4_ai_tier', 'cobuild');
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('x4_mod_studio_')) localStorage.removeItem(key);
    }
  });

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      // Unconfigured x4GamePath in ephemeral E2E triggers expected 400 on object-index/mod-dependency-graph.
      if (!txt.includes('400')) consoleErrors.push(txt);
    }
  });

  await gotoAndDismissStartupOverlays(page);

  // Ensure blueprint view is active so sidebar drawers have full context.
  await page.locator('[data-workspace-view="blueprint"]').click();

  // 1. Script / Node Toolbox (`script`) + negative search check.
  await page.locator('[data-sidebar-tab="script"]').click();
  await expect(page.getByTestId('node-toolbox')).toBeVisible({ timeout: 15_000 });
  const toolboxSearch = page.getByTestId('node-toolbox-search');
  await toolboxSearch.fill('zzz_nonexistent_node_999');
  await expect(page.getByTestId('node-toolbox-empty')).toBeVisible();
  await toolboxSearch.fill('');
  await expect.poll(() => page.getByTestId('node-toolbox-row').count()).toBeGreaterThan(0);

  // 2. Cues (`cues`): visible tree controls + SHOW ALL / CLEAR ALL preserved.
  await page.locator('[data-sidebar-tab="cues"]').click();
  await expect(page.getByPlaceholder('Search Cues...')).toBeVisible();
  await expect(page.getByRole('button', { name: 'SHOW ALL', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'CLEAR ALL', exact: true })).toBeVisible();

  // 3. Files (`filesystem`): DirectoryExplorer search & New File control visible.
  await page.locator('[data-sidebar-tab="filesystem"]').click();
  await expect(page.getByPlaceholder('Search Files...')).toBeVisible();
  await expect(page.getByRole('button', { name: '+ New File', exact: true })).toBeVisible();

  // 4. Source Control (`git`): Diff / Remotes / Graph Log tabs + disabled empty commit negative gate.
  await page.locator('[data-sidebar-tab="git"]').click();
  const sc = page.locator('#source_control_system');
  await expect(sc).toBeVisible();
  const commitBtn = sc.getByRole('button', { name: 'Commit files', exact: true });
  await expect(commitBtn).toBeDisabled();
  await sc.getByRole('button', { name: 'Remotes', exact: true }).click();
  await expect(sc.getByRole('button', { name: 'Connect with GitHub', exact: true })).toBeVisible();
  await sc.getByRole('button', { name: 'Graph Log', exact: true }).click();
  await expect(sc.getByRole('button', { name: 'Pull', exact: true })).toBeVisible();

  // 5. Config / Manifest + Snapshots (`config`): SnapshotManager visible.
  await page.locator('[data-sidebar-tab="config"]').click();
  const snapMgr = page.getByTestId('snapshot-manager');
  await snapMgr.scrollIntoViewIfNeeded();
  await expect(snapMgr).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, '1280x800-snapshot-manager.png') });

  // 6. Objects (`reference`): ObjectBrowser explicit built-in count, negative search, restore, and category switch.
  await page.locator('[data-sidebar-tab="reference"]').click();
  const obj = page.getByTestId('object-browser');
  await expect(obj).toBeVisible();
  const shipOption = obj.getByTestId('object-browser-category').locator('option[value="ship"]');
  await expect(shipOption).toHaveText(/Ships \(\d+ built-in\)/);
  await expect(shipOption).not.toHaveText('Ships (0)');
  await expect(obj.getByTestId('object-browser-status')).toContainText('built-in ships presets');
  await expect(obj.getByTestId('object-browser-item').first()).toBeVisible();
  const objSearch = obj.getByPlaceholder('Search entries...');
  await objSearch.fill('zzz_nonexistent_macro_999');
  await expect(obj.getByText('No objects fit this filter.', { exact: true })).toBeVisible();
  await objSearch.fill('');
  await obj.getByTestId('object-browser-category').selectOption('faction');
  await expect(obj.getByTestId('object-browser-category').locator('option[value="faction"]')).toHaveText(/Factions \(\d+ built-in\)/);
  await expect(obj).toContainText('faction.argon');

  // 7. AI Helper + Architect Blueprint (`ai`): Chat view, Architect tabs & Scratchpad negative/positive note checks.
  await page.locator('[data-sidebar-tab="ai"]').click();
  const aiPanel = page.getByTestId('ai-helper-panel');
  await expect(aiPanel).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, '1280x800-ai-chat.png') });
  await aiPanel.getByRole('button', { name: 'Architect', exact: true }).click();
  const bpPanel = page.getByTestId('architect-blueprint-panel');
  await expect(bpPanel).toBeVisible();
  if (shotDir) await page.screenshot({ path: path.join(shotDir, '1280x800-ai-architect.png') });
  await bpPanel.getByRole('button', { name: 'Scratchpad', exact: true }).click();

  const scratchInput = bpPanel.getByPlaceholder('Add a note to the scratchpad…');
  const addNoteBtn = bpPanel.getByRole('button', { name: 'Add', exact: true });
  await scratchInput.fill('   ');
  await addNoteBtn.click();
  await expect(bpPanel).not.toContainText('ui_p6b_scratch_sentinel');

  await scratchInput.fill('ui_p6b_scratch_sentinel');
  await addNoteBtn.click();
  await expect(bpPanel).toContainText('ui_p6b_scratch_sentinel');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('ObjectBrowser shows real live counts and never falls back to built-ins on empty live search (#144)', async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const initial = buildTemplateWorkspace('welcome');
  await seedServerWorkspace(initial as unknown as Record<string, unknown>);

  await page.addInitScript(() => {
    localStorage.setItem('x4_forge_experience_mode', 'expert');
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('x4_mod_studio_')) localStorage.removeItem(key);
    }
  });

  const liveShips = [
    {
      id: 'ship_e2e_corvette_01_macro',
      name: 'Live Corvette',
      kind: 'ship',
      sourceFile: 'assets/units/size_m/macros/ship_e2e_corvette_01_macro.xml',
      detail: 'M Corvette',
    },
    {
      id: 'ship_e2e_frigate_01_macro',
      name: 'Live Frigate',
      kind: 'ship',
      sourceFile: 'assets/units/size_m/macros/ship_e2e_frigate_01_macro.xml',
      detail: 'M Frigate',
    },
  ];

  await page.route('**/api/agent/object-index*', route => {
    const url = new URL(route.request().url());
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const kind = url.searchParams.get('kind') || 'all';
    const items = kind === 'ship'
      ? liveShips.filter(item => !q || item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q))
      : [];
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        generatedAt: '2026-11-28T19:50:00.000Z',
        roots: ['F:/X4/extensions'],
        scannedFiles: 42,
        skippedFiles: 0,
        truncated: false,
        counts: { ship: 2, station: 0, ware: 0, faction: 1, sound: 0, job: 0, aiscript: 0, md_element: 0 },
        items,
      }),
    });
  });

  await gotoAndDismissStartupOverlays(page);
  await page.locator('[data-sidebar-tab="reference"]').click();

  const obj = page.getByTestId('object-browser');
  await expect(obj).toBeVisible();
  const shipOption = obj.getByTestId('object-browser-category').locator('option[value="ship"]');
  await expect(shipOption).toHaveText('Ships (2)', { timeout: 10_000 });
  await expect(obj).toContainText('Live Corvette');
  await expect(obj.getByTestId('object-browser-status')).toContainText('Indexed 42 XML files from 1 root folder.');

  // Searching a built-in ship name ("Behemoth") when the live index returns 0 matches must show empty filter, not built-ins.
  await obj.getByPlaceholder('Search entries...').fill('Behemoth');
  await expect(obj.getByText('No objects fit this filter.', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(obj).not.toContainText('Behemoth Van.');
});
