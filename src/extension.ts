import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { registerCommands } from "./commands";
import { ChatController } from "./controller";
import { DiffDocuments } from "./diff";
import type { ChatState, HostToWebviewMessage } from "./protocol";

class ChatViewProvider implements vscode.WebviewViewProvider {
  static readonly viewType = "opencodeChat.chatView";

  private view?: vscode.WebviewView;
  controller?: ChatController;

  constructor(private readonly extensionUri: vscode.Uri) {}

  get visible(): boolean {
    return this.view?.visible ?? false;
  }

  post(message: HostToWebviewMessage): void {
    void this.view?.webview.postMessage(message);
  }

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    const webview = webviewView.webview;
    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, "dist"),
        vscode.Uri.joinPath(this.extensionUri, "media"),
      ],
    };
    webview.html = this.html(webview);

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.controller?.webviewDetached();
      }
    });
    webview.onDidReceiveMessage((message) => {
      this.controller?.handleMessage(message);
    });
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("base64");
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css"));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `img-src ${webview.cspSource} https: data:`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>OpenCode Chat</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

function statusBarPresentation(state: ChatState): { text: string; tooltip: string } {
  const connection = state.connection;
  let icon = "$(comment-discussion)";
  let status = "OpenCode";
  if (connection.status === "connecting") {
    icon = "$(sync~spin)";
    status = "OpenCode: connecting…";
  } else if (connection.status === "error") {
    icon = "$(error)";
    status = "OpenCode: error";
  } else if (connection.status === "disconnected") {
    icon = "$(plug)";
    status = "OpenCode: offline";
  } else if (connection.status === "connected") {
    status = state.busy ? "OpenCode: working…" : "OpenCode: ready";
  }
  const tooltipParts = [status];
  if (connection.version) tooltipParts.push(`CLI v${connection.version}`);
  if (connection.directory) tooltipParts.push(connection.directory);
  if (connection.error) tooltipParts.push(connection.error);
  const count = state.sessions.length;
  return {
    text: `${icon} ${count > 0 ? `OpenCode ${count}` : "OpenCode"}`,
    tooltip: tooltipParts.join("\n"),
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("OpenCode Chat");
  context.subscriptions.push(output);
  output.appendLine("[extension] activating");

  const diffs = new DiffDocuments();
  context.subscriptions.push(diffs);

  const provider = new ChatViewProvider(context.extensionUri);
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = "opencodeChat.focus";
  statusBar.name = "OpenCode Chat";
  context.subscriptions.push(statusBar);

  const controller = new ChatController(
    context,
    output,
    (message) => provider.post(message),
    () => provider.visible,
    diffs,
  );
  provider.controller = controller;
  context.subscriptions.push(controller);

  let statusBarShown = false;
  context.subscriptions.push(
    controller.onState((state) => {
      const presentation = statusBarPresentation(state);
      statusBar.text = presentation.text;
      statusBar.tooltip = presentation.tooltip;
      if (!statusBarShown) {
        statusBar.show();
        statusBarShown = true;
      }
    }),
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );

  registerCommands(context, controller);
}
