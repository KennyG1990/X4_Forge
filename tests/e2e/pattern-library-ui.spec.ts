import { expect, test, type Page } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { seedServerWorkspace } from './ephemeral';
import { E2E_API_ORIGIN, E2E_TOKEN } from '../../playwright.config';

test.use({ extraHTTPHeaders: { Authorization: `Bearer ${E2E_TOKEN}` } });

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

test('UI-P8C: WikiBrowser WAL patterns, Canvas Save Selection, and Diagnostics deprecation matcher work end-to-end', async ({ page, request }, testInfo) => {
  test.setTimeout(120_000);
  const runSuffix = `${testInfo.retry}_${Date.now()}`;
  const candidateId = `pat_e2e_kill_${runSuffix}`;
  const canvasPatternId = `pat_canvas_e2e_${runSuffix}`;
  const ws = buildTemplateWorkspace('welcome');
  ws.nodes.push({
    id: 'cue_legacy_polling_probe',
    type: 'cue',
    label: 'Legacy Polling Cue',
    xmlTag: 'custom_xml_cue',
    x: 520,
    y: 120,
    includeInBuild: true,
    properties: {
      rawXml: '<cue name="Legacy_Polling_Cue"><!-- check_all checking player.ship.exists with checkinterval polling --></cue>',
    },
    propertiesSchema: [],
    inputs: [],
    outputs: [],
  });
  await seedServerWorkspace(ws as unknown as Record<string, unknown>);

  await page.addInitScript(() => {
    localStorage.setItem('x4_forge_experience_mode', 'expert');
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('x4_mod_studio_')) localStorage.removeItem(key);
    }
  });

  await gotoAndDismissStartupOverlays(page);

  // 1. WikiBrowser live SQLite WAL pattern library: record + promote to canonical (supersedes kill_capture_group)
  await page.locator('[data-workspace-view="wiki"]').click();
  const docs = page.getByTestId('docs-pattern-library');
  await expect(docs).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('docs-tab-patterns').click();
  await expect(docs).toContainText(/Shared WAL patterns \(\d+\)/);
  await expect(page.getByTestId('docs-pattern-item-kill_capture_group')).toBeVisible();
  await expect(docs).toContainText('DeadAir');

  let promoted = false;
  try {
    await page.getByTestId('patterns-new-candidate-btn').click();
    await page.getByTestId('patterns-record-title').fill('E2E Scoped Kill Listener');
    await page.getByTestId('patterns-record-id').fill(candidateId);
    await page.getByTestId('patterns-record-intent').fill('md.group.kill_listener');
    await page.getByTestId('patterns-record-antipattern').fill('legacy_polling_antipattern_xyz');
    await page.getByTestId('patterns-record-snippet').fill(
      '<cue name="E2E_Scoped_Kill" namespace="this"><conditions><event_object_destroyed group="$Watched"/></conditions></cue>',
    );
    await page.getByTestId('patterns-record-rationale').fill('E2E verified scoped kill pattern.');
    await page.getByTestId('patterns-record-submit').click();

    await expect(page.getByTestId(`docs-pattern-item-${candidateId}`)).toBeVisible({ timeout: 10_000 });
    await expect(docs).toContainText('Verified Static');

    const promoteRes = await request.post(`${E2E_API_ORIGIN}/api/agent/patterns/receipt`, {
      headers: { Authorization: `Bearer ${E2E_TOKEN}` },
      data: {
        patternId: candidateId,
        modId: 'e2e_mod',
        sourceHash: 'e2e_h1',
        staticClean: true,
        gameSessionId: 'gs_e2e_1',
        debugLogClean: true,
        metrics: { pitfallCount: 0, pollingTimerCount: 0, runtimeCostMs: 0.1 },
      },
    });
    expect(promoteRes.ok()).toBe(true);
    promoted = true;
    await page.getByTestId('patterns-refresh-btn').click();
    await expect(page.getByTestId('patterns-revert-btn')).toBeVisible({ timeout: 10_000 });
    await expect(docs).toContainText('Canonical');

    // 2. Canvas Save Selection modal
    await page.locator('[data-workspace-view="blueprint"]').click();
    const canvasNode = page.locator('[data-node-id]').first();
    await expect(canvasNode).toBeVisible({ timeout: 15_000 });
    await canvasNode.click({ force: true });

    const saveBtn = page.getByTestId('canvas-save-pattern-btn');
    await expect(saveBtn).toBeEnabled();
    await saveBtn.click();

    const modal = page.getByTestId('canvas-save-pattern-modal');
    await expect(modal).toBeVisible();
    await expect(page.getByTestId('save-pattern-xml-preview')).toContainText('<mdscript');
    await page.getByTestId('save-pattern-id').fill(canvasPatternId);
    await page.getByTestId('canvas-save-pattern-submit').click();
    await expect(page.getByTestId('canvas-save-pattern-success')).toContainText(canvasPatternId);
    await page.getByTestId('canvas-save-pattern-close').click();

    // 3. Diagnostics Deprecated-Pattern Matcher detects superseded kill_capture_group & jumps to canonical replacement
    await page.locator('[data-sidebar-tab="diagnostics"]').click();
    await page.getByTestId('diagnostics-scope-package').click();
    const depBanner = page.getByTestId('diagnostics-deprecated-patterns');
    await expect(depBanner).toBeVisible({ timeout: 10_000 });
    await expect(depBanner).toContainText('Kill capture on a watched group');
    await expect(depBanner).toContainText('E2E Scoped Kill Listener');
    await page.getByTestId('diagnostics-open-canonical-pattern').first().click();

    await expect(docs).toBeVisible();
    await expect(docs).toContainText('E2E Scoped Kill Listener');

    // 4. Revert promotion in WikiBrowser -> restores kill_capture_group & clears Diagnostics warning; Team Sync JSON roundtrip
    await page.getByTestId('patterns-revert-btn').click();
    await expect(page.getByTestId('patterns-action-notice')).toContainText('Restored incumbents: kill_capture_group');
    promoted = false;
    await expect(page.getByTestId('diagnostics-pattern-check-clean')).toBeVisible({ timeout: 10_000 });

    await page.getByTestId('patterns-sync-toggle-btn').click();
    await page.getByTestId('patterns-export-btn').click();
    await expect(page.getByTestId('patterns-sync-status')).toContainText('x4forge.pattern-library.v1');
    const exportedJson = await page.getByTestId('patterns-sync-json').inputValue();
    expect(exportedJson).toContain('x4forge.pattern-library.v1');

    await page.getByTestId('patterns-sync-json').fill('{not valid json');
    await page.getByTestId('patterns-import-btn').click();
    await expect(page.getByTestId('patterns-sync-error')).toBeVisible();

    await page.getByTestId('patterns-sync-json').fill(exportedJson);
    await page.getByTestId('patterns-import-btn').click();
    await expect(page.getByTestId('patterns-sync-status')).toContainText('0 merged');
  } finally {
    if (promoted) {
      await request.post(`${E2E_API_ORIGIN}/api/agent/patterns/revert`, {
        headers: { Authorization: `Bearer ${E2E_TOKEN}` },
        data: { patternId: candidateId, reason: 'E2E cleanup revert' },
      }).catch(() => undefined);
    }
  }
});
