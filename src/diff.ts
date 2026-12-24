import { randomBytes } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";

const SCHEME = "opencode-diff";

/** Serves reconstructed before/after documents so VS Code's built-in diff editor can render OpenCode patches. */
export class DiffDocuments implements vscode.Disposable {
  private readonly documents = new Map<string, string>();
  private readonly registration: vscode.Disposable;

  constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      provideTextDocumentContent: (uri) => this.documents.get(uri.path) ?? "",
    });
  }

  private store(file: string, label: "before" | "after", content: string): vscode.Uri {
    const token = randomBytes(6).toString("hex");
    const documentPath = `/${token}/${label}/${path.basename(file) || "file"}`;
    this.documents.set(documentPath, content);
    return vscode.Uri.from({ scheme: SCHEME, path: documentPath });
  }

  async show(file: string, before: string, after: string): Promise<void> {
    const beforeUri = this.store(file, "before", before);
    const afterUri = this.store(file, "after", after);
    const title = `${path.basename(file) || file} (OpenCode)`;
    await vscode.commands.executeCommand("vscode.diff", beforeUri, afterUri, title, {
      preview: true,
    });
  }

  dispose(): void {
    this.registration.dispose();
    this.documents.clear();
  }
}
