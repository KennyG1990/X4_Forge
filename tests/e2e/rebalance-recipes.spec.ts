import { readFile } from 'node:fs/promises';
import { expect, test } from './request-transport';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { BUILT_IN_BULK_RECIPES } from '../../src/lib/bulkTransformRecipe';
import { readServerWorkspaceEnvelope, seedServerWorkspace } from './ephemeral';

const targetFiles = [
  'assets/units/size_xl/macros/ship_xl_a_macro.xml',
  'assets/units/size_xl/macros/ship_xl_b_macro.xml',
];

test.setTimeout(180_000);
test.use({ viewport: { width: 1600, height: 960 } });

test('starter rebalance presets and named recipes save, restore metadata, preview, and apply cleanly', async ({ page }) => {
  const workspace = { ...buildTemplateWorkspace('welcome'), wares: [], jobs: [], xmlPatches: [] };
  await seedServerWorkspace(workspace);
  await page.addInitScript(() => {
    localStorage.removeItem('x4_mod_studio_workspace');
    localStorage.removeItem('x4_mod_studio_version');
  });

  await page.route('**/api/reference/manifest**', async route => {
    await route.fulfill({
      json: {
        status: { available: true, state: 'ready' },
        generation: 'e2e-recipes',
        total: targetFiles.length,
        limit: 100,
        offset: 0,
        files: targetFiles.map((file, index) => ({
          path: file,
          source: index ? 'ego_dlc_split' : 'base',
          extension: '.xml',
          bytes: 12_000 - index,
        })),
      },
    });
  });

  await page.route('**/api/reference/xpath-complete', async route => {
    await route.fulfill({
      json: { path: targetFiles[0], signature: 'e2e-source', sources: [{ source: 'base', mode: 'base' }], findings: [], items: [] },
    });
  });

  const planFor = async (rule: Record<string, unknown>) => {
    const envelope = await readServerWorkspaceEnvelope();
    const ops = Array.isArray(rule.operations) && rule.operations.length
      ? rule.operations as Array<{ id: string; selector: string }>
      : [{ id: 'xl-hull-max', selector: String(rule.selector || '/macros/macro/properties/hull/@max') }];
    const rows = targetFiles.map((targetFile, index) => ({
      targetFile,
      selector: ops[0].selector,
      oldValue: index ? '200000' : '100000',
      newValue: index ? '300000' : '150000',
      sourceSignature: `e2e-sig-${index}`,
      sources: [{ source: index ? 'ego_dlc_split' : 'base', mode: 'base' }],
      simulationOk: true,
      findings: [],
      patch: {
        id: `bulk_recipe_${index}`,
        sel: ops[0].selector,
        action: 'replace',
        content: index ? '300000' : '150000',
        note: 'Bulk bundle multiply from canonical value',
        targetFile,
        includeInBuild: true,
        generatedRuleId: 'bulk-e2e-recipe',
        generatedPlanHash: 'plan-e2e-recipe',
        sourceSignature: `e2e-sig-${index}`,
      },
    }));
    return {
      ok: true,
      rule,
      ruleId: 'bulk-e2e-recipe',
      planHash: 'plan-e2e-recipe',
      corpusGeneration: 'e2e-recipes',
      candidateCount: targetFiles.length,
      matchedFiles: targetFiles.length,
      skippedFiles: 0,
      droppedCount: 0,
      rows,
      files: rows.map(row => ({
        targetFile: row.targetFile,
        status: 'matched',
        matchCount: 1,
        oldValue: row.oldValue,
        newValue: row.newValue,
        changes: [{ operationId: ops[0].id, selector: row.selector, oldValue: row.oldValue, newValue: row.newValue }],
        sourceSignature: row.sourceSignature,
        sources: row.sources,
        simulationOk: true,
        findings: [],
      })),
      conflicts: [],
      findings: [],
      workspaceId: envelope.workspaceId,
      workspaceHash: envelope.workspaceHash,
      snapshotHash: envelope.snapshotHash,
    };
  };

  let previewCalls = 0;
  let applyCalls = 0;
  await page.route('**/api/agent/bulk-transform/preview', async route => {
    previewCalls += 1;
    const body = route.request().postDataJSON() as { rule: Record<string, unknown> };
    await route.fulfill({ status: 200, json: await planFor(body.rule) });
  });
  await page.route('**/api/agent/bulk-transform/apply', async route => {
    applyCalls += 1;
    const body = route.request().postDataJSON() as { rule: Record<string, unknown> };
    const plan = await planFor(body.rule);
    const before = await readServerWorkspaceEnvelope();
    await seedServerWorkspace({ ...before.workspace, xmlPatches: plan.rows.map(row => row.patch) });
    const after = await readServerWorkspaceEnvelope();
    await route.fulfill({ status: 200, json: { success: true, applied: true, added: plan.rows.length, plan, ...after } });
  });

  await page.goto('/');
  await page.waitForFunction((name: string) => {
    const api = (window as Window & { AgentRuntime?: { getCurrentWorkspace: () => { name?: string } } }).AgentRuntime;
    return api?.getCurrentWorkspace().name === name;
  }, workspace.name);

  const wizard = page.getByTestId('first-run-wizard');
  await wizard.waitFor({ state: 'visible', timeout: 2_500 }).catch(() => undefined);
  if (await wizard.isVisible()) {
    await wizard.getByRole('button', { name: 'Dismiss setup' }).click();
    await expect(wizard).toHaveCount(0);
  }

  const healthCard = page.getByTestId('health-card');
  await healthCard.waitFor({ state: 'visible', timeout: 2_500 }).catch(() => undefined);
  if (await healthCard.isVisible()) {
    await page.getByTestId('health-card-dismiss').click();
    await expect(healthCard).toHaveCount(0);
  }

  await page.locator('button[title="XML Patching"]').click();
  await page.getByRole('button', { name: 'Bulk transform', exact: true }).click();
  await expect(page.getByText('Preview before applying', { exact: true })).toBeVisible();

  // Default unnamed download keeps exact 4-key compatibility.
  const [unnamedDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recipe', exact: true }).click(),
  ]);
  expect(unnamedDownload.suggestedFilename()).toBe('x4-bulk-transform.recipe.json');
  const unnamedRecipe = JSON.parse((await readFile(await unnamedDownload.path())).toString('utf8'));
  expect(Object.keys(unnamedRecipe).sort()).toEqual(['maxFiles', 'operations', 'pathPrefix', 'schemaVersion']);

  // Select starter preset without auto-applying.
  const xlPreset = BUILT_IN_BULK_RECIPES[0];
  await page.getByTestId('bulk-preset-select').selectOption(xlPreset.id);
  await expect(page.getByTestId('bulk-recipe-name')).toHaveValue(xlPreset.name);
  await expect(page.getByTestId('bulk-recipe-description')).toHaveValue(xlPreset.description);
  await expect(page.getByTestId('bulk-path-prefix')).toHaveValue(xlPreset.pathPrefix);
  await expect(page.getByTestId('bulk-selector')).toHaveValue(xlPreset.operations[0].selector);
  await expect(page.getByText('Preview before applying', { exact: true })).toBeVisible();
  expect(applyCalls).toBe(0);

  // Save named recipe and verify filename + metadata.
  const [namedDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Save recipe', exact: true }).click(),
  ]);
  expect(namedDownload.suggestedFilename()).toBe('xl-capital-hull-50.recipe.json');
  const namedBytes = await readFile(await namedDownload.path());
  const namedRecipe = JSON.parse(namedBytes.toString('utf8'));
  expect(namedRecipe.name).toBe(xlPreset.name);
  expect(namedRecipe.description).toBe(xlPreset.description);
  expect(namedRecipe.schemaVersion).toBe('x4forge.bulk-transform-recipe.v1');
  expect(namedRecipe.pathPrefix).toBe(xlPreset.pathPrefix);

  // Mutate fields, reopen saved recipe, verify full metadata restoration, then preview & apply.
  await page.getByTestId('bulk-recipe-name').fill('Temporary Override');
  await page.getByLabel('Field 1 operand').fill('9');
  await page.getByTestId('bulk-recipe-file').setInputFiles({
    name: namedDownload.suggestedFilename(),
    mimeType: 'application/json',
    buffer: namedBytes,
  });
  await expect(page.getByTestId('bulk-recipe-name')).toHaveValue(xlPreset.name);
  await expect(page.getByTestId('bulk-recipe-description')).toHaveValue(xlPreset.description);
  await expect(page.getByLabel('Field 1 operand')).toHaveValue('1.5');
  expect(applyCalls).toBe(0);

  await page.getByRole('button', { name: 'Preview against corpus', exact: true }).click();
  await expect(page.getByText('2 VALIDATED', { exact: true })).toBeVisible();
  expect(previewCalls).toBe(1);

  await page.getByRole('button', { name: 'Add 2 validated patches to workspace', exact: true }).click();
  await expect.poll(async () => (await readServerWorkspaceEnvelope()).workspace.xmlPatches?.length || 0, { timeout: 15_000 }).toBe(2);
  expect(applyCalls).toBe(1);
});
