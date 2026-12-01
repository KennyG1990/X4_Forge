import { expect, test } from './request-transport';
import { openStudioAction } from './studio-actions';

const unpackedRoot = 'F:\\Downskies\\x4unpackersuiteV1\\X4 unpacked 9.00';

test('Directory Settings presents one corpus root, measured coverage, and the credited unpacker', async ({ page }) => {
  let detectionRequests = 0;
  await page.route('**/api/agent/detect-game', route => {
    detectionRequests += 1;
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'should not run for a configured game' }) });
  });
  await page.route('**/api/schema/config', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      loaded: true,
      config: { x4ReferenceRoot: unpackedRoot, xsdSchemaPath: '', x4GamePath: 'D:\\Games\\X4 Foundations', modWorkspacePath: 'D:\\X4ForgeMods', filesystemPath: 'D:\\Games\\X4 Foundations\\extensions' },
      resolved: {
        x4GamePath: 'D:\\Games\\X4 Foundations',
        modWorkspacePath: 'D:\\X4ForgeMods',
        filesystemPath: 'D:\\Games\\X4 Foundations\\extensions',
        x4ReferenceRoot: unpackedRoot,
        x4ReferenceExists: true,
        mdExists: true,
        commonExists: true,
      },
      directorySafety: { safe: true, issues: [] },
    }),
  }));
  await page.route('**/api/reference/coverage', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      status: { state: 'ready' },
      coverage: {
        generation: '0123456789abcdef',
        totalFiles: 1_028_384,
        totalBytes: 33_206_154_495,
        byRole: [
          { key: 'grammar', count: 88 },
          { key: 'canonical-data', count: 9_884 },
          { key: 'executable-example', count: 2_428 },
          { key: 'asset', count: 1_016_000 },
        ],
        byConsumer: [{ key: 'unconsumed', count: 1_015_984 }],
      },
    }),
  }));

  await page.goto('/');
  await openStudioAction(page, 'settings');

  await expect(page.getByText('Studio Settings', { exact: true })).toBeVisible();
  await expect(page.getByText(/Could not load directory config from the server/)).toHaveCount(0);

  const corpus = page.getByTestId('x4-corpus-settings');
  await expect(corpus.getByText('X4 Unpacked Game Corpus', { exact: true })).toBeVisible();
  await expect(corpus.locator('input[type="text"]')).toHaveValue(unpackedRoot);
  await expect(corpus.getByText('1,028,384 discovered', { exact: true })).toBeVisible();
  await expect(corpus.getByText('88 grammar', { exact: true })).toBeVisible();
  await expect(corpus.getByText('9,884 canonical data', { exact: true })).toBeVisible();
  await expect(corpus.getByText('2,428 code examples', { exact: true })).toBeVisible();
  await expect(corpus.getByText(/Created by/)).toContainText('z1ppeh');

  const unpacker = corpus.getByRole('link', { name: /Find X4 Unpacker/ });
  await expect(unpacker).toHaveAttribute('href', 'https://www.nexusmods.com/x4foundations/mods/2142?tab=description');
  await expect(unpacker).toHaveAttribute('target', '_blank');
  await expect(unpacker).toHaveAttribute('rel', /noopener/);

  const advanced = page.getByRole('button', { name: /Advanced fallback: manual XSD schema folder/ });
  await expect(advanced).toHaveAttribute('aria-expanded', 'false');
  await advanced.click();
  await expect(advanced).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('manual-xsd-settings')).toBeVisible();
  await expect(page.getByTestId('manual-xsd-settings').locator('input')).toHaveValue('');

  const community = page.getByTestId('forge-discord-community');
  await expect(community.getByText('Join the X4 Forge Discord.')).toBeVisible();
  await expect(community).toContainText('share the mods you are building');
  const discord = community.getByRole('link', { name: /Open Discord/ });
  await expect(discord).toHaveAttribute('href', 'https://discord.gg/9qvAvtXqWP');
  await expect(discord).toHaveAttribute('target', '_blank');
  await expect(discord).toHaveAttribute('rel', /noopener/);
  expect(detectionRequests).toBe(0);
});

test('Directory Settings routes both external links through the installed-host bridge on one click', async ({ page }) => {
  await page.route('**/api/schema/config', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      loaded: true,
      config: { x4ReferenceRoot: unpackedRoot, xsdSchemaPath: '', x4GamePath: '', modWorkspacePath: 'D:\\X4ForgeMods', filesystemPath: '' },
      resolved: { x4ReferenceRoot: unpackedRoot, x4ReferenceExists: true, mdExists: true, commonExists: true },
      directorySafety: { safe: true, issues: [] },
    }),
  }));
  await page.route('**/api/reference/coverage', route => route.fulfill({
    status: 202,
    contentType: 'application/json',
    body: JSON.stringify({ status: { state: 'scanning' } }),
  }));

  await page.goto('/');
  const appUrl = page.url();
  await page.setContent(`
    <script>
      window.forgeMessages = [];
      window.addEventListener('message', event => window.forgeMessages.push(event.data));
    </script>
    <iframe title="Forge extension frame" src="${appUrl}" style="display:block; width:100%; height:95vh; border:0"></iframe>
  `);
  const forge = page.frameLocator('iframe[title="Forge extension frame"]');
  await openStudioAction(forge, 'settings');

  await forge.getByRole('link', { name: /Find X4 Unpacker/ }).click();
  await forge.getByRole('link', { name: /Open Discord/ }).click();

  await expect.poll(() => page.evaluate(() => ((window as Window & { forgeMessages?: any[] }).forgeMessages || [])
    .filter(message => message?.type === 'open-external-url'))).toEqual([
    { source: 'x4forge-studio', type: 'open-external-url', url: 'https://www.nexusmods.com/x4foundations/mods/2142?tab=description' },
    { source: 'x4forge-studio', type: 'open-external-url', url: 'https://discord.gg/9qvAvtXqWP' },
  ]);
  await expect.poll(() => page.evaluate(() => ((window as Window & { forgeMessages?: any[] }).forgeMessages || [])
    .some(message => message?.type === 'workspace-authority-changed' && /^ws_[a-f0-9]{24}$/i.test(String(message.workspaceId || ''))))).toBe(true);
});

test('Directory Settings auto-detects distinct development and deployed filesystem roles', async ({ page }) => {
  const game = 'G:\\SteamLibrary\\steamapps\\common\\X4 Foundations';
  const live = `${game}\\extensions`;
  const workspace = 'C:\\Users\\example\\Documents\\X4ForgeMods';
  await page.route('**/api/schema/config', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      loaded: true,
      config: { x4GamePath: '', modWorkspacePath: '', filesystemPath: '', x4ReferenceRoot: unpackedRoot },
      resolved: { x4GamePath: '', x4ReferenceRoot: unpackedRoot, x4ReferenceExists: true, mdExists: true, commonExists: true },
      directorySafety: { safe: true, issues: [] },
    }),
  }));
  await page.route('**/api/agent/detect-game', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      found: true,
      source: 'steam',
      proposal: { x4GamePath: game, modWorkspacePath: workspace, filesystemPath: live, xsdSchemaPath: 'C:\\schemas' },
    }),
  }));
  await page.route('**/api/reference/coverage', route => route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ status: { state: 'scanning' } }) }));

  await page.goto('/');
  await openStudioAction(page, 'settings');

  await expect(page.getByTestId('game-install-settings').locator('input')).toHaveValue(game);
  await expect(page.getByTestId('mod-workspace-settings').locator('input')).toHaveValue(workspace);
  await expect(page.getByTestId('filesystem-settings').locator('input')).toHaveValue(live);
  await expect(page.getByText(/Found X4 via Steam/)).toBeVisible();
  await expect(page.getByText(/live game is updated only through an explicit Deploy operation/)).toBeVisible();
  await expect(page.getByText(/Browse\/import installed mods here/)).toBeVisible();
});

test('Directory Settings exposes and repairs a legacy live-extensions workspace', async ({ page }) => {
  const game = 'G:\\SteamLibrary\\steamapps\\common\\X4 Foundations';
  const live = `${game}\\extensions`;
  const safe = 'C:\\Users\\example\\Documents\\X4ForgeMods';
  let savedBody: any = null;
  await page.route('**/api/schema/config', async route => {
    if (route.request().method() === 'POST') {
      savedBody = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, schemaComplete: true, resolved: { x4ReferenceExists: true, mdExists: true, commonExists: true }, directorySafety: { safe: true, issues: [] }, schema_counts: { events: 1, conditions: 1, actions: 1 } }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        loaded: true,
        config: { x4GamePath: game, modWorkspacePath: live, filesystemPath: live, x4ReferenceRoot: unpackedRoot },
        resolved: { x4GamePath: game, modWorkspacePath: live, filesystemPath: live, x4ReferenceRoot: unpackedRoot, x4ReferenceExists: true, mdExists: true, commonExists: true },
        directorySafety: { safe: false, issues: [
          { field: 'modWorkspacePath', code: 'PROTECTED_ROOT_OVERLAP', message: 'Mod Workspace Folder must be an isolated development directory.' },
        ] },
      }),
    });
  });
  await page.route('**/api/agent/detect-game', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ found: true, source: 'steam', proposal: { x4GamePath: game, modWorkspacePath: safe, filesystemPath: live, xsdSchemaPath: 'C:\\schemas' } }),
  }));
  await page.route('**/api/reference/coverage', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: { state: 'ready' }, coverage: { generation: 'safe', totalFiles: 0, totalBytes: 0, byRole: [], byConsumer: [] } }) }));

  await page.goto('/');
  await openStudioAction(page, 'settings');
  await expect(page.getByText('Mod Workspace Folder must be an isolated development directory.')).toBeVisible();
  await page.getByRole('button', { name: 'Detect X4 installation' }).click();
  await expect(page.getByTestId('mod-workspace-settings').locator('input')).toHaveValue(safe);
  await expect(page.getByTestId('filesystem-settings').locator('input')).toHaveValue(live);
  await page.getByRole('button', { name: 'Save Paths' }).click();
  await expect(page.getByText(/Saved\. Schema library reloaded/)).toBeVisible();
  expect(savedBody.modWorkspacePath).toBe(safe);
  expect(savedBody.filesystemPath).toBe(live);
});

test('Directory Settings displays Dev scratch pins and saves only reference paths', async ({ page }) => {
  const game = 'G:\\SteamLibrary\\steamapps\\common\\X4 Foundations';
  const scratch = 'C:\\ForgeDev\\scratch-game';
  const resolved = {
    isolatedScratch: true,
    x4GamePath: scratch,
    modWorkspacePath: 'C:\\ForgeDev\\mods',
    filesystemPath: `${scratch}\\extensions`,
    x4ReferenceRoot: unpackedRoot,
    x4ReferenceExists: true,
    mdExists: false,
    commonExists: false,
  };
  const nextReferenceRoot = 'C:\\ForgeDev\\unpacked';
  let detectionRequests = 0;
  let savedBody: unknown;
  await page.route('**/api/agent/detect-game', route => {
    detectionRequests += 1;
    return route.fulfill({ json: { found: true } });
  });
  await page.route('**/api/schema/config', route => {
    if (route.request().method() === 'POST') {
      savedBody = route.request().postDataJSON();
      return route.fulfill({ json: {
        saved: true,
        schemaComplete: true,
        resolved: { ...resolved, x4ReferenceRoot: nextReferenceRoot, mdExists: true, commonExists: true },
        directorySafety: { safe: true, issues: [] },
        schema_counts: { events: 1, conditions: 1, actions: 1 },
      } });
    }
    return route.fulfill({ json: {
      loaded: true,
      config: {
        x4GamePath: game,
        modWorkspacePath: 'C:\\Users\\example\\Documents\\X4ForgeMods',
        filesystemPath: `${game}\\extensions`,
        x4ReferenceRoot: unpackedRoot,
      },
      resolved,
      directorySafety: { safe: true, issues: [] },
    } });
  });
  await page.route('**/api/reference/coverage', route =>
    route.fulfill({ status: 202, json: { status: { state: 'scanning' } } }));

  await page.goto('/');
  await openStudioAction(page, 'settings');

  const target = page.getByTestId('game-install-settings');
  await expect(target.getByText('Dev Scratch Deploy Target', { exact: true })).toBeVisible();
  for (const [testId, value] of [
    ['game-install-settings', resolved.x4GamePath],
    ['mod-workspace-settings', resolved.modWorkspacePath],
    ['filesystem-settings', resolved.filesystemPath],
  ]) {
    const input = page.getByTestId(testId).locator('input');
    await expect(input).toHaveValue(value);
    await expect(input).not.toBeEditable();
  }
  await expect(page.getByRole('button', { name: 'Detect X4 installation' })).toHaveCount(0);
  await page.getByRole('button', { name: /Advanced fallback: manual XSD schema folder/ }).click();
  await expect(page.getByRole('button', { name: 'Extract schemas from my game install' })).toHaveCount(0);
  const schemaDir = 'C:\\ForgeDev\\schemas';
  await page.getByTestId('manual-xsd-settings').locator('input').fill(schemaDir);
  await page.getByTestId('x4-corpus-settings').locator('input[type="text"]').fill(nextReferenceRoot);
  await page.getByRole('button', { name: 'Save Paths' }).click();
  await expect(page.getByText(/Saved\. Schema library reloaded/)).toBeVisible();
  expect(savedBody).toEqual({ schemaDir, x4ReferenceRoot: nextReferenceRoot });
  expect(detectionRequests).toBe(0);
});

test('Directory Settings shows owner profile paths without offering a path save', async ({ page }) => {
  const scratch = 'C:\\ForgeDev\\scratch-game';
  const schemaDir = 'C:\\ForgeDev\\schemas';
  const resolved = {
    isolatedScratch: true,
    x4GamePath: scratch,
    modWorkspacePath: 'C:\\ForgeDev\\mods',
    filesystemPath: scratch + '\\extensions',
    x4ReferenceRoot: unpackedRoot,
    x4ReferenceExists: true,
    schemaDir,
    mdExists: false,
    commonExists: false,
  };
  await page.route('**/api/schema/config', route => route.fulfill({ json: {
    loaded: true,
    // Real scratch GET projects the launcher-owned pins into config as well as
    // resolved. An empty raw mock incorrectly starts first-run onboarding.
    config: { x4GamePath: scratch, modWorkspacePath: resolved.modWorkspacePath,
      filesystemPath: resolved.filesystemPath, x4ReferenceRoot: unpackedRoot, xsdSchemaPath: schemaDir },
    resolved,
    directorySettingsLocked: true,
    directorySafety: { safe: true, issues: [] },
  } }));
  await page.route('**/api/reference/coverage', route =>
    route.fulfill({ status: 202, json: { status: { state: 'scanning' } } }));

  await page.goto('/');
  await openStudioAction(page, 'settings');

  const reference = page.getByTestId('x4-corpus-settings').locator('input[type="text"]');
  await expect(reference).toHaveValue(unpackedRoot);
  await expect(reference).not.toBeEditable();
  await page.getByRole('button', { name: /Advanced fallback: manual XSD schema folder/ }).click();
  const schema = page.getByTestId('manual-xsd-settings').locator('input');
  await expect(schema).toHaveValue(schemaDir);
  await expect(schema).not.toBeEditable();
  await expect(page.getByText('Project Check approval locks directory paths for this session.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save Paths' })).toBeDisabled();
  await page.screenshot({ path: 'test-results/directory-settings-owner-profile.png', fullPage: true });
});

test('Directory Settings configures, displays provenance for, and clears Temporary Deploy Snapshot Folder', async ({ page }) => {
  const game = 'G:\\SteamLibrary\\steamapps\\common\\X4 Foundations';
  const safe = 'C:\\Users\\example\\Documents\\X4ForgeMods';
  const defaultTemp = 'C:\\Users\\example\\AppData\\Local\\Temp';
  const customTemp = 'D:\\ForgeTemp\\DeploySnapshots';
  let currentConfig: Record<string, string> = {
    x4GamePath: game,
    modWorkspacePath: safe,
    filesystemPath: `${game}\\extensions`,
    x4ReferenceRoot: unpackedRoot,
  };
  const postedBodies: Array<Record<string, unknown>> = [];

  const currentResolved = () => ({
    x4GamePath: game,
    modWorkspacePath: safe,
    filesystemPath: `${game}\\extensions`,
    x4ReferenceRoot: unpackedRoot,
    x4ReferenceExists: true,
    mdExists: true,
    commonExists: true,
    snapshotTempPath: currentConfig.snapshotTempPath || defaultTemp,
    configuredSnapshotTempPath: currentConfig.snapshotTempPath || undefined,
    snapshotTempSource: currentConfig.snapshotTempPath ? 'saved' : 'default',
  });

  await page.route('**/api/schema/config', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, string>;
      postedBodies.push(body);
      if (Object.hasOwn(body, 'snapshotTempPath')) {
        currentConfig = { ...currentConfig, snapshotTempPath: body.snapshotTempPath };
      }
      return route.fulfill({
        json: {
          saved: true,
          schemaComplete: true,
          config: currentConfig,
          resolved: currentResolved(),
          directorySafety: { safe: true, issues: [] },
          schema_counts: { events: 10, conditions: 10, actions: 10 },
        },
      });
    }
    return route.fulfill({
      json: {
        loaded: true,
        config: currentConfig,
        resolved: currentResolved(),
        directorySafety: { safe: true, issues: [] },
        schema_counts: { events: 10, conditions: 10, actions: 10 },
      },
    });
  });
  await page.route('**/api/reference/coverage', route =>
    route.fulfill({ status: 200, json: { status: { state: 'ready' }, coverage: { generation: 'snap_gen_01', totalFiles: 12, totalBytes: 1024, byRole: [], byConsumer: [] } } }));

  await page.goto('/');
  await openStudioAction(page, 'settings');

  const row = page.getByTestId('snapshot-temp-settings');
  const input = page.getByTestId('snapshot-temp-input');
  const effective = page.getByTestId('snapshot-temp-effective');
  await expect(row).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(effective).toContainText(defaultTemp);
  await expect(effective).toContainText('process-temp default');
  await expect(page.getByTestId('snapshot-temp-clear')).toHaveCount(0);

  await input.fill(customTemp);
  await expect(page.getByTestId('snapshot-temp-clear')).toBeVisible();
  await page.getByRole('button', { name: 'Save Paths' }).click();
  await expect(page.getByText(/Saved\. Schema library reloaded/)).toBeVisible();
  expect(postedBodies[0]?.snapshotTempPath).toBe(customTemp);
  await expect(effective).toContainText(customTemp);
  await expect(effective).toContainText('saved');

  await page.getByTestId('snapshot-temp-clear').click();
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: 'Save Paths' }).click();
  expect(postedBodies[1]?.snapshotTempPath).toBe('');
  await expect(effective).toContainText(defaultTemp);
  await expect(effective).toContainText('process-temp default');
});
