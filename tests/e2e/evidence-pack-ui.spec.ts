import fs from 'node:fs';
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

test('BugReportModal previews, sanitizes, and downloads a store-only Evidence Pack ZIP (#88)', async ({ page }) => {
  test.setTimeout(120_000);
  const ws = buildTemplateWorkspace('welcome');
  await seedServerWorkspace(ws as unknown as Record<string, unknown>);

  await page.addInitScript(() => {
    localStorage.setItem('x4_forge_experience_mode', 'expert');
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith('x4_mod_studio_')) localStorage.removeItem(key);
    }
  });

  await gotoAndDismissStartupOverlays(page);

  await page.getByTestId('studio-menu-button').click();
  await page.getByTestId('report-bug-button').click();

  const bugModal = page.getByTestId('bug-report-modal');
  await expect(bugModal).toBeVisible();
  const evidenceSection = bugModal.getByTestId('evidence-pack-section');
  await expect(evidenceSection).toBeVisible();

  const downloadBtn = bugModal.getByTestId('evidence-pack-download-btn');
  await expect(downloadBtn).toBeDisabled();

  const plantedSecret = `x4fk_${'a1b2c3d4'.repeat(4)}`;
  const plantedPath = 'C:\\Users\\Alice\\Documents\\X4\\debuglog.txt';
  await bugModal.getByTestId('bug-description').fill(`Opened ${plantedPath} with key ${plantedSecret}`);

  await bugModal.getByTestId('evidence-pack-preview-btn').click();
  const previewList = bugModal.getByTestId('evidence-pack-preview-list');
  await expect(previewList).toBeVisible({ timeout: 10_000 });
  const previewText = await previewList.innerText();
  expect(previewText).toContain('manifest.json');
  expect(previewText).toContain('diagnostics-summary.json');
  expect(previewText).toContain('reproduction-steps.txt');
  expect(previewText).toContain('unavailable');
  expect(previewText).not.toContain('/api/');
  await expect(downloadBtn).toBeEnabled();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    downloadBtn.click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^x4-forge-evidence-.*\.zip$/);
  await expect(bugModal.getByTestId('evidence-pack-downloaded')).toBeVisible();

  const dlPath = await download.path();
  expect(dlPath).toBeTruthy();
  const zipBytes = fs.readFileSync(dlPath!);
  expect(zipBytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
  const zipText = zipBytes.toString('latin1');
  expect(zipText).toContain('manifest.json');
  expect(zipText).toContain('reproduction-steps.txt');
  expect(zipText).not.toContain('Alice');
  expect(zipText).not.toContain(plantedSecret);

  // Negative check: editing reproduction steps invalidates the reviewed preview and disables download.
  await bugModal.getByTestId('bug-description').fill('Edited reproduction text without re-preview');
  await expect(downloadBtn).toBeDisabled();
});
