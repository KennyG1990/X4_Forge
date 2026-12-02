import { expect, fetchFixtureResponse, test, type Page } from './request-transport';
import { E2E_API_ORIGIN, E2E_TOKEN } from '../../playwright.config';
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

test('WikiBrowser Faction Relations renders honest empty state and diff-aware directional matrix (#91)', async ({ page }) => {
  test.setTimeout(120_000);
  const configHeaders = { Authorization: `Bearer ${E2E_TOKEN}`, 'Content-Type': 'application/json' };
  const priorConfigRes = await fetchFixtureResponse(`${E2E_API_ORIGIN}/api/schema/config`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${E2E_TOKEN}` },
  });
  expect(priorConfigRes.ok).toBe(true);
  const priorConfigJson = await priorConfigRes.json() as { config?: { x4GamePath?: string } };
  const priorGamePath = String(priorConfigJson?.config?.x4GamePath ?? '');

  const clearConfigRes = await fetchFixtureResponse(`${E2E_API_ORIGIN}/api/schema/config`, {
    method: 'POST',
    headers: configHeaders,
    body: JSON.stringify({ x4GamePath: '' }),
  });
  expect(clearConfigRes.ok).toBe(true);

  try {
    await page.addInitScript(() => {
      localStorage.setItem('x4_forge_experience_mode', 'expert');
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const key = localStorage.key(i);
        if (key && key.startsWith('x4_mod_studio_')) localStorage.removeItem(key);
      }
    });

    // 1. Negative path: empty workspace + unconfigured corpus shows clean empty state with zero /api/ route leaks.
    const emptyWs = buildTemplateWorkspace('welcome');
    await seedServerWorkspace(emptyWs as unknown as Record<string, unknown>);
    await gotoAndDismissStartupOverlays(page);

    await page.locator('[data-workspace-view="wiki"]').click();
    await expect(page.getByTestId('docs-pattern-library')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('docs-tab-factions').click();

    const emptyPanel = page.getByTestId('faction-matrix-panel');
    await expect(emptyPanel).toBeVisible();
    await expect(page.getByTestId('faction-matrix-empty-state')).toBeVisible({ timeout: 10_000 });
    expect(await emptyPanel.innerText()).not.toContain('/api/');

    // 2. Seed workspace with libraries/factions.xml passthrough + <diff> patch targeting libraries/factions.xml.
    const baseFactionsXml = `<?xml version="1.0" encoding="utf-8"?>
<factions>
  <faction id="argon">
    <relations>
      <relation faction="paranid" relation="-0.5" />
      <relation faction="teladi" relation="0.2" />
    </relations>
  </faction>
  <faction id="paranid">
    <relations>
      <relation faction="argon" relation="-0.25" />
    </relations>
  </faction>
  <faction id="teladi" />
</factions>`;

    const patchedWs = {
      ...buildTemplateWorkspace('welcome'),
      contentId: 'qa_faction_mod',
      passthroughFiles: [
        {
          path: 'libraries/factions.xml',
          content: baseFactionsXml,
          reason: 'unknown_domain',
        },
      ],
      xmlPatches: [
        {
          id: 'patch_argon_paranid',
          targetFile: 'libraries/factions.xml',
          sel: "/factions/faction[@id='argon']/relations/relation[@faction='paranid']/@relation",
          action: 'replace',
          content: '-0.9',
          note: 'Tighten argon-paranid tension',
          includeInBuild: true,
        },
      ],
    };

    await seedServerWorkspace(patchedWs as unknown as Record<string, unknown>);
    await gotoAndDismissStartupOverlays(page);
    await page.locator('[data-workspace-view="wiki"]').click();
    await expect(page.getByTestId('docs-pattern-library')).toBeVisible({ timeout: 15_000 });
    await page.getByTestId('docs-tab-factions').click();

    const coverage = page.getByTestId('faction-matrix-coverage');
    await expect(coverage).toBeVisible({ timeout: 10_000 });
    await expect(coverage).toContainText('Complete');
    await expect(coverage).toContainText('1/1 diffs applied');

    const cellBtn = page.getByTestId('faction-cell-argon-paranid');
    await expect(cellBtn).toBeVisible();
    await expect(cellBtn).toContainText('-0.9');
    await cellBtn.click();

    const inspector = page.getByTestId('faction-matrix-cell-inspector');
    await expect(inspector).toBeVisible();
    await expect(inspector).toContainText('(XML Patches)');
    await expect(inspector).toContainText('-0.5');
    await expect(inspector).toContainText('-0.25');

    await page.getByTestId('faction-matrix-mode-markdown').click();
    await expect(page.getByTestId('faction-matrix-panel').locator('pre')).toContainText('means not defined');

    await page.getByTestId('faction-matrix-include-workspace').uncheck();
    await expect(page.getByTestId('faction-matrix-empty-state')).toBeVisible({ timeout: 10_000 });
  } finally {
    await fetchFixtureResponse(`${E2E_API_ORIGIN}/api/schema/config`, {
      method: 'POST',
      headers: configHeaders,
      body: JSON.stringify({ x4GamePath: priorGamePath }),
    });
  }
});
