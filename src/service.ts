import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service, type Endpoint } from "@opencode/client/service";

export type Connection = {
  client: OpenCodeClient;
  endpoint: Endpoint;
  binary: string;
};

const BINARY = process.platform === "win32" ? "opencode.exe" : "opencode";

async function executable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function fromPath(): Promise<string | undefined> {
  const raw = process.env.PATH ?? "";
  for (const dir of raw.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, BINARY);
    if (await executable(candidate)) return candidate;
  }
  return undefined;
}

export async function findOpencodeBinary(): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration("opencodeChat").get<string>("binaryPath", "").trim();
  if (configured) {
    if (await executable(configured)) return configured;
  }

  const pathHit = await fromPath();
  if (pathHit) return pathHit;

  const home = homedir();
  const candidates = [
    path.join(home, ".opencode", "bin", BINARY),
    path.join(home, ".local", "bin", BINARY),
    path.join(home, ".bun", "bin", BINARY),
    path.join(home, "go", "bin", BINARY),
    "/usr/local/bin/opencode",
    "/opt/homebrew/bin/opencode",
  ];
  for (const candidate of candidates) {
    if (await executable(candidate)) return candidate;
  }
  return undefined;
}

export async function connectService(log: vscode.OutputChannel): Promise<Connection> {
  const binary = await findOpencodeBinary();
  if (!binary) {
    throw new Error(
      "OpenCode CLI not found. Install it from https://opencode.ai, or set opencodeChat.binaryPath to the opencode executable.",
    );
  }

  log.appendLine(`[service] using binary ${binary}`);
  const endpoint = await Service.ensure({
    command: [binary, "serve", "--service"],
  });
  log.appendLine(`[service] endpoint ${endpoint.url}`);

  const client = OpenCode.make({
    baseUrl: endpoint.url,
    headers: Service.headers(endpoint),
  });
  return { client, endpoint, binary };
}

export function createClient(connection: Connection): OpenCodeClient {
  return OpenCode.make({
    baseUrl: connection.endpoint.url,
    headers: Service.headers(connection.endpoint),
  });
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
