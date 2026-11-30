import { expect, test, withClosingApiRequest, fetchRouteWithClosingConnection } from './request-transport';
import { FORGE_CAPABILITIES } from '../../src/lib/forgeCapabilities';
import { buildTemplateWorkspace } from '../../src/lib/modTemplates';
import { seedServerWorkspace } from './ephemeral';

async function bootAndOpenAgentBridge(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/');
  await page.waitForFunction(() => !!(window as unknown as {
    AgentRuntime?: { getCurrentWorkspace: () => { name?: string } };
  }).AgentRuntime?.getCurrentWorkspace().name);
  const healthCard = page.getByTestId('health-card');
  await healthCard.waitFor({ state: 'visible', timeout: 1500 }).catch(() => undefined);
  if (await healthCard.isVisible()) await page.getByTestId('health-card-dismiss').click();
  await page.getByTestId('studio-menu-button').click();
  await page.getByTestId('studio-menu').locator('[data-global-action="agent-api"]').click();
  await expect(page.getByTestId('agent-bridge')).toBeVisible();
}

test('Agent API Bridge renders the live canonical capability contract', async ({ page }) => {
  await seedServerWorkspace(buildTemplateWorkspace('welcome'));
  await bootAndOpenAgentBridge(page);

  const banner = page.getByTestId('agent-capability-contract');
  await expect(banner).toHaveAttribute('data-contract-source', 'live');
  await expect(banner).toHaveAttribute('data-contract-version', 'forge.capability.v1');
  await expect(banner).toHaveAttribute('data-capability-count', String(FORGE_CAPABILITIES.length));

  const contract = await page.evaluate(async () => {
    const response = await fetch('/api/agent/schema');
    const schema = await response.json();
    return schema.capability_contract;
  });
  expect(contract.contractHash).toMatch(/^[a-f0-9]{64}$/);
  const identities = contract.capabilities.map(({ id, version }: { id: string; version: number }) => `${id}@${version}`);
  expect(new Set(identities).size).toBe(FORGE_CAPABILITIES.length);
  expect(identities).toEqual(FORGE_CAPABILITIES.map(({ id, version }) => `${id}@${version}`));
  expect(contract.capabilities).toContainEqual(expect.objectContaining({ id: 'text.lookup', version: 1 }));
  expect(contract.capabilities).toContainEqual(expect.objectContaining({ id: 'expression.inspect', version: 1 }));
  await expect(banner).toContainText(contract.contractHash.slice(0, 12));
  await expect(banner).toContainText('LIVE CONTRACT');
  await page.screenshot({ path: 'test-results/capability-contract-live.png', fullPage: true });
});

test('Agent API Bridge labels old-server discovery as a local catalog with unknown server support', async ({ page }) => {
  await seedServerWorkspace(buildTemplateWorkspace('welcome'));
  await page.route('**/api/agent/schema', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ api_version: 'legacy.agent.v0' }),
  }));
  await bootAndOpenAgentBridge(page);

  const banner = page.getByTestId('agent-capability-contract');
  await expect(banner).toHaveAttribute('data-contract-source', 'legacy');
  await expect(banner).toHaveAttribute('data-catalog-scope', 'local');
  await expect(banner).toHaveAttribute('data-contract-version', 'forge.capability.v1');
  await expect(banner).toHaveAttribute('data-capability-count', String(FORGE_CAPABILITIES.length));
  await expect(banner).toContainText('Server capabilities unknown');
  await expect(banner).toContainText('LEGACY SERVER');
});

test('Agent API Bridge rejects a malformed current contract without claiming live support', async ({ page }) => {
  await seedServerWorkspace(buildTemplateWorkspace('welcome'));
  await page.route('**/api/agent/schema', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      api_version: '2026-07-30.agent.v4',
      capability_contract: {
        schemaVersion: 'forge.capability.v1',
        contractHash: '0'.repeat(64),
        capabilities: [{ id: 'project.validate', version: 1, effects: [], apiBindings: [], surfaces: {} }],
      },
    }),
  }));
  await bootAndOpenAgentBridge(page);

  const banner = page.getByTestId('agent-capability-contract');
  await expect(banner).toHaveAttribute('data-contract-source', 'invalid');
  await expect(banner).toHaveAttribute('data-catalog-scope', 'local');
  await expect(banner).toContainText('Server capabilities unknown');
  await expect(banner).toContainText('INVALID CONTRACT');
  await page.screenshot({ path: 'test-results/capability-contract-invalid.png', fullPage: true });
});

test('Agent Keys guides an exact contract-only key and proves its effective subset', async ({ page }) => {
  await seedServerWorkspace(buildTemplateWorkspace('welcome'));
  await bootAndOpenAgentBridge(page);
  await page.getByTestId('agent-keys-tab').click();

  const customToggle = page.getByTestId('agent-key-custom-toggle');
  await expect(customToggle).toBeEnabled();
  await expect(customToggle.locator('xpath=..')).toContainText('protected Agent API routes without a canonical contract stop working');
  await customToggle.check();
  const panel = page.getByTestId('agent-key-custom-authority');
  await expect(panel).toBeVisible();
  await expect(customToggle.locator('xpath=..')).toContainText('Change it later by revoking and recreating the key');

  await expect(page.getByTestId('agent-key-capability-text.lookup@1')).toBeChecked();
  await expect(page.getByTestId('agent-key-capability-expression.inspect@1')).toBeChecked();
  const validateCapability = 'agent-key-capability-project.validate@1';
  const capabilityBoxes = panel.getByTestId(/^agent-key-capability-/);
  for (const capability of await capabilityBoxes.all()) {
    if (await capability.getAttribute('data-testid') === validateCapability) continue;
    await capability.uncheck();
  }
  await expect(panel.getByTestId(validateCapability)).toBeChecked();
  await expect(capabilityBoxes.and(panel.locator(':checked'))).toHaveCount(1);
  for (const effect of ['read', 'analyze', 'audit-write', 'audit-retention-delete']) {
    await expect(page.getByTestId(`agent-key-effect-${effect}`)).toBeChecked();
  }

  const label = `e2e-contract-${Date.now()}`;
  await page.getByTestId('agent-key-label').fill(label);
  await page.getByTestId('agent-key-create').click();
  const reveal = page.getByTestId('agent-key-reveal');
  await expect(reveal).toBeVisible();
  await expect(page.getByTestId('agent-key-created-contract-only')).toContainText('noncanonical protected routes are denied');
  const token = (await reveal.locator('code').first().textContent())?.trim() || '';
  expect(token).toMatch(/^x4fk_[a-f0-9]{64}$/);

  const row = await page.evaluate(async (label) => {
    const keysResponse = await fetch('/api/agent/keys');
    const keys = await keysResponse.json();
    const found = keys.keys.find((candidate: { label?: string }) => candidate.label === label);
    // New keys default to account-level (unbound, #146): they address the Studio's selected
    // workspace through x-workspace-id rather than carrying a bound workspace id.
    const selected = (window as unknown as { __X4_WORKSPACE_CONTEXT__?: { getWorkspaceId(): string } })
      .__X4_WORKSPACE_CONTEXT__?.getWorkspaceId();
    return found ? { ...found, workspaceId: found.workspaceId || selected } : found;
  }, label);
  expect(typeof row?.workspaceId).toBe('string');
  const effectiveResponse = await withClosingApiRequest(page.request).get('/api/agent/capabilities/effective', {
    headers: {
      Authorization: `Bearer ${token}`,
      'x-workspace-id': row.workspaceId,
    },
  });
  const effectiveBody = await effectiveResponse.json();
  expect(effectiveResponse.status()).toBe(200);
  expect(effectiveBody.capability_contract.capabilities.map((capability: { id: string }) => capability.id)).toEqual([
    'project.validate', 'schema.domains.list', 'schema.element.explain',
  ]);
  expect(effectiveBody.constraint).toEqual({
    capabilityIdentities: ['project.validate@1'],
    allowedEffects: ['read', 'analyze', 'audit-write', 'audit-retention-delete'],
  });
  expect(row.capabilityConstraint).toEqual(effectiveBody.constraint);
  for (const [method, path, capabilityIdentity, data] of [
    ['GET', '/api/agent/performance', 'performance.read@1', undefined],
    ['POST', '/api/agent/performance/collection', 'performance.collect@1', { durationMs: 1000 }],
    ['POST', '/api/agent/performance/profile', 'performance.profile@1', { durationMs: 100, maxFunctions: 1 }],
    ['GET', '/api/agent/performance/native', 'performance.native.read@1', undefined],
    ['POST', '/api/agent/performance/native/collection', 'performance.native.collect@1', {}],
    ['POST', '/api/agent/performance/native/stop', 'performance.native.stop@1', {}],
    ['POST', '/api/agent/project/xml-references', 'project.xml.references@1',
      { maxDepth: 0, maxNodes: 1, maxEdges: 1, includeSource: false }],
    ['POST', '/api/agent/text/lookup', 'text.lookup@1',
      { page: 90001, id: 7, language: 49, scope: 'reference' }],
    ['POST', '/api/agent/expressions/inspect', 'expression.inspect@1',
      { expression: 'player.ship.sector' }],
  ] as const) {
    const denied = await withClosingApiRequest(page.request).fetch(path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'x-workspace-id': row.workspaceId,
      },
      data,
    });
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toMatchObject({
      code: 'insufficient_scope',
      authorityCode: 'CAPABILITY_NOT_GRANTED',
      capabilityIdentity,
      route: `${method} ${path}`,
    });
  }
  await expect(page.getByTestId(`agent-key-contract-${label}`)).toContainText('contract-only · 1 cap · 4 effects');
  const healthCard = page.getByTestId('health-card');
  if (await healthCard.isVisible()) await page.getByTestId('health-card-dismiss').click();
  await page.screenshot({ path: 'test-results/b118-agent-key-custom-authority.png', fullPage: true });
});

test('Agent Keys revokes a mismatched mint instead of exposing a broader key', async ({ page }) => {
  await seedServerWorkspace(buildTemplateWorkspace('welcome'));
  let mintedToken = '';
  let mintedId = '';
  await page.route('**/api/agent/keys', async route => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const original = await fetchRouteWithClosingConnection(route);
    const body = await original.json();
    mintedToken = String(body.token || '');
    mintedId = String(body.record?.id || '');
    await route.fulfill({
      response: original,
      json: {
        ...body,
        record: {
          ...body.record,
          authorityMode: 'preset',
          capabilityConstraint: undefined,
        },
      },
    });
  });
  await bootAndOpenAgentBridge(page);
  await page.getByTestId('agent-keys-tab').click();
  await page.getByTestId('agent-key-custom-toggle').check();
  const label = `e2e-mismatched-contract-${Date.now()}`;
  await page.getByTestId('agent-key-label').fill(label);
  await page.getByTestId('agent-key-create').click();

  await expect(page.getByTestId('agent-key-error')).toContainText('did not confirm the requested exact key authority');
  await expect(page.getByTestId('agent-key-error')).toContainText('revoked automatically');
  await expect(page.getByTestId('agent-key-reveal')).toHaveCount(0);
  expect(mintedToken).toMatch(/^x4fk_[a-f0-9]{64}$/);
  expect(mintedId).toMatch(/^key_/);
  await expect(page.locator('body')).not.toContainText(mintedToken);

  const row = await page.evaluate(async (keyId) => {
    const response = await fetch('/api/agent/keys');
    const body = await response.json();
    return body.keys.find((candidate: { id?: string }) => candidate.id === keyId);
  }, mintedId);
  expect(row.revokedAt).toEqual(expect.any(Number));
  expect(row.capabilityConstraint).toBeTruthy();
});
