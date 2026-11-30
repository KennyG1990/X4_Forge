/**
 * Support commands (#91, #88): read-only helpers that run in the extension host with the shared libraries.
 * No sidecar route, no upload; the only file written is the one the user names in the save dialog.
 */
import * as os from 'node:os';
import * as vscode from 'vscode';
import { buildFactionRelationMatrix, renderFactionMatrixMarkdown } from '../../shared/factionRelationMatrix';
import { buildEvidencePack } from '../../shared/evidencePack';

async function readText(uri: vscode.Uri): Promise<string> {
  return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
}

async function pickFiles(title: string, filters: Record<string, string[]>, many: boolean): Promise<vscode.Uri[] | undefined> {
  return vscode.window.showOpenDialog({ canSelectMany: many, canSelectFiles: true, canSelectFolders: false, filters, openLabel: 'Select', title });
}

/** Directional faction starting-relations matrix for one or more factions.xml files, in load order. */
export async function showFactionMatrix(): Promise<void> {
  const active = vscode.window.activeTextEditor?.document;
  let sources: Array<{ path: string; xml: string }> = [];
  if (active && /factions\.xml$/i.test(active.fileName)) {
    sources = [{ path: active.fileName, xml: active.getText() }];
  } else {
    const picked = await pickFiles('Select factions.xml files in load order (base first)', { XML: ['xml'] }, true);
    if (!picked?.length) return;
    sources = await Promise.all(picked.map(async uri => ({ path: uri.fsPath, xml: await readText(uri) })));
  }
  const matrix = buildFactionRelationMatrix(sources);
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderFactionMatrixMarkdown(matrix) });
  await vscode.window.showTextDocument(doc, { preview: true });
}

/** Build a reviewed troubleshooting pack; preview first, then save where the user chooses. */
export async function createEvidencePack(forgeVersion: string): Promise<void> {
  const receipt = await pickFiles('Optional: the deploy receipt JSON (Cancel to skip)', { JSON: ['json'] }, false);
  const diagnostics = await pickFiles('Optional: a diagnostics JSON from the validator (Cancel to skip)', { JSON: ['json'] }, false);
  const log = await pickFiles('Optional: the X4 debug log (Cancel to skip)', { Log: ['txt', 'log'] }, false);
  const anchor = log ? await vscode.window.showInputBox({ title: 'Text that marks your deploy in the log (blank = last lines)', ignoreFocusOut: true }) : undefined;
  const repro = await vscode.window.showInputBox({ title: 'What did you do, and what did you expect? (blank to skip)', ignoreFocusOut: true });
  let pack;
  try {
    pack = buildEvidencePack({
      forgeVersion,
      deployReceiptJson: receipt?.[0] ? await readText(receipt[0]) : undefined,
      diagnosticsJson: diagnostics?.[0] ? await readText(diagnostics[0]) : undefined,
      gameLog: log?.[0] ? await readText(log[0]) : undefined,
      logAnchor: anchor || undefined,
      reproSteps: repro || undefined,
      osUserName: os.userInfo().username,
    });
  } catch (error) {
    void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    return;
  }
  const listing = [...pack.files.map(file => `${file.path} (${Buffer.byteLength(file.content)} bytes)`), ...pack.unavailable.map(item => `unavailable: ${item.item} (${item.reason})`)].join('\n');
  const choice = await vscode.window.showInformationMessage('Evidence pack ready. Review what it contains before sending it.', { modal: true, detail: listing }, 'Save...');
  if (choice !== 'Save...') return;
  const target = await vscode.window.showSaveDialog({ filters: { ZIP: ['zip'] }, saveLabel: 'Save evidence pack', defaultUri: vscode.Uri.file('x4-forge-evidence.zip') });
  if (!target) return;
  await vscode.workspace.fs.writeFile(target, pack.zip);
  void vscode.window.showInformationMessage(`Saved ${pack.zip.length} bytes to ${target.fsPath}. Paths and keys were removed; open the ZIP and check it before you send it.`);
}
