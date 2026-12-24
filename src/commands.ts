import * as path from "node:path";
import * as vscode from "vscode";
import type { ChatController } from "./controller";

async function focusChat(controller: ChatController): Promise<boolean> {
  await vscode.commands.executeCommand("opencodeChat.chatView.focus").then(undefined, () => undefined);
  return controller.whenReady(3000);
}

function relativePath(filePath: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(filePath));
  if (folder) return path.relative(folder.uri.fsPath, filePath).split(path.sep).join("/");
  return filePath.split(path.sep).join("/");
}

function selectionSnippet(editor: vscode.TextEditor): string | undefined {
  const selection = editor.selection;
  if (selection.isEmpty) return undefined;
  const text = editor.document.getText(selection);
  if (!text.trim()) return undefined;
  const file = relativePath(editor.document.uri.fsPath);
  const start = selection.start.line + 1;
  const end = selection.end.line + 1;
  const language = editor.document.languageId;
  const range = start === end ? `#L${start}` : `#L${start}-L${end}`;
  return `${file}${range}\n\`\`\`${language}\n${text}\n\`\`\``;
}

async function addSelectionToComposer(controller: ChatController, prefix = ""): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const snippet = editor ? selectionSnippet(editor) : undefined;
  if (!snippet) {
    void vscode.window.showInformationMessage("OpenCode: select some text in an editor first.");
    return;
  }
  if (!(await focusChat(controller))) return;
  controller.insertText(`${prefix}${snippet}\n\n`);
}

export function registerCommands(context: vscode.ExtensionContext, controller: ChatController): void {
  const register = (id: string, handler: (...args: any[]) => unknown) => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  register("opencodeChat.newSession", async () => {
    controller.handleMessage({ type: "newSession" });
    await focusChat(controller);
  });

  register("opencodeChat.focus", async () => {
    await vscode.commands.executeCommand("opencodeChat.chatView.focus");
  });

  register("opencodeChat.addSelection", async () => {
    await addSelectionToComposer(controller);
  });

  register("opencodeChat.addFile", async () => {
    let filePath: string | undefined;
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.uri.scheme === "file") {
      filePath = editor.document.uri.fsPath;
    } else {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        canSelectFiles: true,
        openLabel: "Attach",
      });
      const uri = picked?.[0];
      if (uri?.scheme === "file") filePath = uri.fsPath;
    }
    if (!filePath) return;
    controller.addAttachment(filePath);
    await focusChat(controller);
  });

  register("opencodeChat.explainSelection", async () => {
    await addSelectionToComposer(controller, "Explain this code. What does it do, and are there pitfalls?\n\n");
  });

  register("opencodeChat.refactorSelection", async () => {
    await addSelectionToComposer(controller, "Refactor this code for clarity and correctness. Explain the changes.\n\n");
  });

  register("opencodeChat.generateTests", async () => {
    await addSelectionToComposer(controller, "Write tests for this code, covering edge cases.\n\n");
  });

  register("opencodeChat.pickCommand", async () => {
    await controller.pickCommandOrSkill();
  });

  register("opencodeChat.stop", async () => {
    controller.handleMessage({ type: "stop" });
  });

  register("opencodeChat.voiceToggle", async () => {
    controller.toggleVoice();
  });

  register("opencodeChat.showLogs", async () => {
    await controller.showLogs();
  });

  register("opencodeChat.reconnect", async () => {
    controller.handleMessage({ type: "reconnect" });
  });

  register("opencodeChat.openDiff", async () => {
    await controller.openDiff();
  });
}
