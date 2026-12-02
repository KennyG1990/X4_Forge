import { expect, test } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { readServerWorkspace, seedServerWorkspace } from './ephemeral';

const WARES_XML = [
  '<?xml version="1.0" encoding="utf-8"?>',
  '<wares>',
  '  <ware id="energycells" group="energy" transport="container" volume="1">',
  '    <price min="10" average="16" max="80" />',
  '    <production time="60" amount="370" method="default" name="Energy" />',
  '  </ware>',
  '  <ware id="hullparts" group="refined" transport="container" volume="12">',
  '    <price min="146" average="205" max="264" />',
  '    <production time="900" amount="294" method="default" name="Hull Parts" />',
  '  </ware>',
  '</wares>',
  '',
].join('\n');

test.setTimeout(120_000);
test.use({ viewport: { width: 1600, height: 960 } });

test('balance table edits validate, preview minimal diff patch, apply to workbench, and undo', async ({ page }) => {
  const workspace = { ...buildTemplateWorkspace('welcome'), wares: [], jobs: [], xmlPatches: [] };
  await seedServerWorkspace(workspace);
  await page.addInitScript(() => {
    localStorage.removeItem('x4_mod_studio_workspace');
    localStorage.removeItem('x4_mod_studio_version');
  });

  await page.route('**/api/reference/effective-file**', async route => {
    const reqPath = new URL(route.request().url()).searchParams.get('path');
    if (reqPath !== 'libraries/wares.xml') {
      return route.fulfill({ status: 404, json: { error: `No fixture for ${reqPath}` } });
    }
    return route.fulfill({
      json: {
        available: true,
        complete: true,
        relativePath: 'libraries/wares.xml',
        signature: 'e2e-wares-sig-1',
        sources: [{ source: 'base', mode: 'base' }],
        content: WARES_XML,
      },
    });
  });

  const schemaConfigDone = page
    .waitForResponse(
      res => res.url().includes('/api/schema/config') && res.request().method() === 'GET',
      { timeout: 15_000 },
    )
    .catch(() => null);
  await page.goto('/');
  await page.waitForFunction((name: string) => {
    const api = (window as Window & { AgentRuntime?: { getCurrentWorkspace: () => { name?: string } } }).AgentRuntime;
    return api?.getCurrentWorkspace().name === name;
  }, workspace.name);
  await schemaConfigDone;

  const wizard = page.getByTestId('first-run-wizard');
  await wizard.waitFor({ state: 'visible', timeout: 2_500 }).catch(() => undefined);
  if (await wizard.isVisible()) {
    await wizard.getByRole('button', { name: 'Dismiss setup' }).click();
    await expect(wizard).toHaveCount(0);
  }

  const healthCard = page.getByTestId('health-card');
  await healthCard.waitFor({ state: 'visible', timeout: 1_500 }).catch(() => undefined);
  if (await healthCard.isVisible()) await page.getByTestId('health-card-dismiss').click();

  await page.locator('button[title="Wares & Jobs"]').click();
  await page.getByTestId('library-open-balance-table').click();

  await expect(page.getByTestId('balance-cell-energycells-priceAverage')).toBeVisible();
  await expect(page.getByTestId('balance-cell-hullparts-priceAverage')).toBeVisible();

  // Filter + sort verification
  await page.getByTestId('balance-table-search').fill('energy');
  await expect(page.getByTestId('balance-cell-energycells-priceAverage')).toBeVisible();
  await expect(page.getByTestId('balance-cell-hullparts-priceAverage')).toHaveCount(0);

  // Invalid row ordering: priceMin 25 > priceAverage 16 must block apply
  await page.getByTestId('balance-cell-energycells-priceMin').fill('25');
  await page.getByTestId('balance-preview-btn').click();
  await expect(page.getByTestId('balance-diff-preview')).toContainText('BALANCE_VALUE_INVALID');
  await expect(page.getByTestId('balance-apply-btn')).toBeDisabled();

  // Reset invalid min price, set priceAverage = 64, preview & apply
  await page.getByTestId('balance-cell-energycells-priceMin').fill('10');
  await page.getByTestId('balance-cell-energycells-priceAverage').fill('64');
  await page.getByTestId('balance-preview-btn').click();
  await expect(page.getByTestId('balance-diff-preview')).toContainText('VALIDATED');
  await expect(page.getByTestId('balance-diff-preview')).toContainText("/wares/ware[@id=&apos;energycells&apos;]/price/@average");
  await expect(page.getByTestId('balance-diff-preview')).toContainText('>64</replace>');
  await expect(page.getByTestId('balance-apply-btn')).toBeEnabled();

  if (await healthCard.isVisible()) await page.getByTestId('health-card-dismiss').click();
  await page.getByTestId('balance-apply-btn').click();

  await expect.poll(async () => {
    const patches = (await readServerWorkspace()).xmlPatches || [];
    return patches.map(p => `${p.targetFile}|${p.action}|${p.sel}|${p.content}|${p.generatedRuleId}`);
  }, { timeout: 20_000 }).toEqual([
    "libraries/wares.xml|replace|/wares/ware[@id='energycells']/price/@average|64|balance_table",
  ]);

  // Undo restores empty xmlPatches on the workspace
  await expect(page.locator('button[title="Undo last action (Ctrl+Z)"]')).toBeEnabled();
  await page.locator('button[title="Undo last action (Ctrl+Z)"]').click();
  await expect.poll(async () => (await readServerWorkspace()).xmlPatches?.length || 0, { timeout: 20_000 }).toBe(0);
});
