import { statSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as vscode from "vscode";
import type { OpenCodeClient, SessionInfo } from "@opencode/client";
import {
  applySessionEvent,
  buildFormCards,
  editorContextLabel,
  errorText,
  formatEditorContext,
  type EditorContext,
  mapServerMessage,
  patchToBeforeAfter,
  truncateTitle,
} from "./core";
import type { DiffDocuments } from "./diff";
import {
  initialState,
  type ChatState,
  type FormValue,
  type HostToWebviewMessage,
  type ModelChoice,
  type PermissionCard,
  type PermissionDecision,
  type SessionModel,
  type SessionTab,
  type SessionSummary,
  type UiMessage,
  type WebviewToHostMessage,
} from "./protocol";
import { connectService } from "./service";
import { Voice } from "./voice";

type AnyRecord = Record<string, any>;
type StateListener = (state: ChatState) => void;
type ExecutionOutcome = "succeeded" | "failed" | "interrupted" | "idle";

const TAB_STATE_KEY = "opencodeChat.tabs";
const MESSAGE_PAGE_SIZE = 200;
const MAX_MESSAGE_PAGES = 50;
const PERMISSION_DECISIONS = new Set<PermissionDecision>(["once", "always", "reject"]);

function asRecord(value: unknown): AnyRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as AnyRecord) : undefined;
}

function isNotFound(error: unknown): boolean {
  return /not[ _-]?found|404|no such/i.test(errorText(error));
}

function sessionBusy(info: SessionInfo): boolean {
  return (info.time?.busy ?? 0) > (info.time?.idle ?? 0);
}

function modelFromRaw(raw: unknown): SessionModel | undefined {
  const record = asRecord(raw);
  if (!record || typeof record.providerID !== "string" || typeof record.id !== "string") return undefined;
  if (!record.providerID || !record.id) return undefined;
  return typeof record.variant === "string" && record.variant
    ? { providerID: record.providerID, id: record.id, variant: record.variant }
    : { providerID: record.providerID, id: record.id };
}

function modelInput(model?: SessionModel): { providerID: string; id: string; variant?: string } | undefined {
  if (!model) return undefined;
  return model.variant
    ? { providerID: model.providerID, id: model.id, variant: model.variant }
    : { providerID: model.providerID, id: model.id };
}

function sideThreadFromInfo(info: SessionInfo): SessionTab["sideThread"] {
  return info.fork?.sessionID && info.time?.created
    ? { parentID: info.fork.sessionID, createdAt: info.time.created }
    : undefined;
}

function tabFromInfo(tab: SessionTab, info: SessionInfo): SessionTab {
  return {
    ...tab,
    title: info.title || tab.title,
    sideThread: sideThreadFromInfo(info) ?? tab.sideThread,
    busy: sessionBusy(info),
    agent: info.agent ?? tab.agent,
    model: info.model ?? tab.model,
    cost: info.cost ?? tab.cost,
  };
}

function summaryFromInfo(info: SessionInfo): SessionSummary {
  return {
    id: info.id,
    title: info.title,
    sideThread: sideThreadFromInfo(info),
    updated: info.time?.updated,
    created: info.time?.created,
    busy: sessionBusy(info),
  };
}

function cardFromPermission(raw: AnyRecord): PermissionCard {
  const resources = Array.isArray(raw.resources) ? raw.resources.map(String) : [];
  const card: PermissionCard = {
    requestID: String(raw.id ?? ""),
    sessionID: String(raw.sessionID ?? ""),
    action: typeof raw.action === "string" && raw.action ? raw.action : "permission",
    resources,
  };
  if (typeof raw.message === "string" && raw.message) card.message = raw.message;
  return card;
}

export class ChatController implements vscode.Disposable {
  readonly state: ChatState;

  private readonly output: vscode.OutputChannel;
  private readonly directory?: string;
  private readonly listeners = new Set<StateListener>();
  private readonly reloadTimers = new Map<string, ReturnType<typeof setTimeout>>();

  private client?: OpenCodeClient;
  private generation = 0;
  private connecting?: Promise<void>;
  private disposed = false;

  private webviewReady = false;
  private readonly voice = new Voice(
    () => {
      const config = vscode.workspace.getConfiguration("opencodeChat.voice");
      return {
        streamerPath: config.get<string>("streamerPath") || undefined,
        modelPath: config.get<string>("modelPath") || undefined,
        language: config.get<string>("language") || undefined,
        log: (line) => this.output.appendLine(line),
      };
    },
    (update) => {
      if (this.webviewReady) this.post({ type: "voice", ...update });
      if (update.error) void vscode.window.showWarningMessage(update.error);
    },
  );
  private readyWaiters: Array<() => void> = [];
  private contextEditor?: vscode.TextEditor;
  private historySearch = "";
  private recentRequest = 0;
  private readonly editorSubscriptions: vscode.Disposable[] = [];

  private streamAbort?: AbortController;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempt = 0;
  private retryLoop = false;

  private flushTimer?: ReturnType<typeof setTimeout>;
  private dirty = false;

  private sending = false;
  private resyncing = false;
  private loadSeq = 0;

  private models: ModelChoice[] = [];
  private commands: Array<{ name: string; description?: string }> = [];
  private skills: Array<{ id: string; name: string; description?: string }> = [];
  private defaultModel?: SessionModel;
  private defaultAgent?: string;

  constructor(
    private readonly context: vscode.ExtensionContext,
    output: vscode.OutputChannel,
    private readonly post: (message: HostToWebviewMessage) => void,
    private readonly isViewVisible: () => boolean,
    private readonly diffs: DiffDocuments,
  ) {
    this.output = output;
    const folder = vscode.workspace.workspaceFolders?.find((item) => item.uri.scheme === "file");
    this.directory = folder?.uri.fsPath;
    this.state = initialState(this.directory);
    this.trackEditor();
    if (!this.directory) {
      this.state.connection.status = "error";
      this.state.connection.error = "Open a folder to use OpenCode Chat.";
      return;
    }
    const saved = context.workspaceState.get<{ ids?: unknown; active?: unknown }>(TAB_STATE_KEY);
    const ids = Array.isArray(saved?.ids)
      ? saved.ids.filter((id): id is string => typeof id === "string")
      : [];
    const openedAt = Date.now();
    this.state.sessions = ids.map((id) => ({ id, busy: false, openedAt }));
    const active = typeof saved?.active === "string" && ids.includes(saved.active) ? saved.active : ids[0];
    if (active) this.state.activeSessionID = active;
  }

  onState(listener: StateListener): vscode.Disposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  whenReady(timeoutMs = 3000): Promise<boolean> {
    if (this.webviewReady) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        this.readyWaiters = this.readyWaiters.filter((waiter) => waiter !== onReady);
        resolve(value);
      };
      const onReady = () => finish(true);
      this.readyWaiters.push(onReady);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  webviewDetached(): void {
    this.webviewReady = false;
  }

  handleMessage(raw: unknown): void {
    const record = asRecord(raw);
    if (!record || typeof record.type !== "string") return;
    const message = record as unknown as WebviewToHostMessage;
    switch (message.type) {
      case "ready":
        this.webviewReady = true;
        this.voice.prewarm();
        for (const waiter of this.readyWaiters.slice()) waiter();
        this.onWebviewReady();
        return;
      case "newSession":
        this.newSession();
        return;
      case "selectSession":
        if (typeof message.sessionID === "string") void this.selectSession(message.sessionID);
        return;
      case "copyText":
        // The host clipboard works whatever the webview's clipboard permissions are.
        if (typeof message.text === "string") void vscode.env.clipboard.writeText(message.text);
        return;
      case "openSideThread":
        void this.openSideThread();
        return;
      case "closeTab":
        if (typeof message.sessionID === "string") this.closeTab(message.sessionID);
        return;
      case "deleteSession":
        if (typeof message.sessionID === "string") void this.deleteSession(message.sessionID);
        return;
      case "refreshSessions":
        void this.refreshRecent();
        return;
      case "searchSessions":
        this.historySearch = typeof message.query === "string" ? message.query.trim() : "";
        void this.refreshRecent();
        return;
      case "send":
        if (typeof message.text === "string") void this.send(message.text);
        return;
      case "stop":
        void this.stop();
        return;
      case "switchModel":
        if (typeof message.providerID === "string" && typeof message.id === "string") {
          void this.switchModel(message.providerID, message.id, typeof message.variant === "string" ? message.variant : undefined);
        }
        return;
      case "switchAgent":
        if (typeof message.agent === "string") void this.switchAgent(message.agent);
        return;
      case "permissionReply":
        if (
          typeof message.sessionID === "string" &&
          typeof message.requestID === "string" &&
          PERMISSION_DECISIONS.has(message.decision)
        ) {
          void this.replyPermission(message.sessionID, message.requestID, message.decision);
        }
        return;
      case "formReply":
        if (
          typeof message.sessionID === "string" &&
          typeof message.formID === "string" &&
          asRecord(message.answer)
        ) {
          void this.replyForm(message.sessionID, message.formID, message.answer);
        }
        return;
      case "formCancel":
        if (typeof message.sessionID === "string" && typeof message.formID === "string") {
          void this.cancelForm(message.sessionID, message.formID);
        }
        return;
      case "pickAttachments":
        void this.pickAttachments();
        return;
      case "removeAttachment":
        if (typeof message.path === "string") this.removeAttachment(message.path);
        return;
      case "openFile":
        if (typeof message.path === "string") void this.openFile(message.path, message.line);
        return;
      case "openDiff":
        void this.openDiff(typeof message.messageID === "string" ? message.messageID : undefined);
        return;
      case "openLink":
        if (typeof message.url === "string") void this.openLink(message.url);
        return;
      case "reconnect":
        void this.reconnect();
        return;
      case "voiceToggle":
        this.voice.toggle();
        return;
      case "toggleEditorContext":
        this.state.editorContextEnabled = !this.state.editorContextEnabled;
        this.broadcast(true);
        return;
      default:
        return;
    }
  }

  // ---- Webview / state plumbing -------------------------------------------------

  private onWebviewReady(): void {
    if (this.disposed) return;
    if (!this.directory) {
      this.broadcast(true);
      return;
    }
    if (this.client && this.state.connection.status === "connected") {
      this.broadcast(true);
      void this.resyncActive();
    } else {
      this.broadcast(true);
      void this.ensureConnected();
    }
  }

  private broadcast(immediate = false): void {
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Listener failures must not break chat state updates.
      }
    }
    this.dirty = true;
    if (immediate) {
      this.flush();
      return;
    }
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, 30);
  }

  private flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (!this.dirty) return;
    this.dirty = false;
    if (this.webviewReady) this.post({ type: "state", state: this.state });
  }

  private persistTabs(): void {
    void this.context.workspaceState.update(TAB_STATE_KEY, {
      ids: this.state.sessions.map((tab) => tab.id),
      active: this.state.activeSessionID,
    });
  }

  // ---- Connection ---------------------------------------------------------------

  private ensureConnected(): Promise<void> {
    if (this.connecting) return this.connecting;
    const task = this.doConnect()
      .catch((error) => {
        this.output.appendLine(`[connect] ${errorText(error)}`);
      })
      .finally(() => {
        if (this.connecting === task) this.connecting = undefined;
      });
    this.connecting = task;
    return task;
  }

  private async doConnect(): Promise<void> {
    if (!this.directory || this.disposed) return;
    const generation = ++this.generation;
    this.stopEvents();
    this.client = undefined;
    this.state.connection = { ...this.state.connection, status: "connecting", error: undefined, directory: this.directory };
    this.broadcast(true);

    try {
      const connection = await connectService(this.output);
      if (this.disposed || generation !== this.generation) return;
      const client = connection.client;
      const directory = this.directory;
      const [info, modelsOut, agentsOut, defaultOut, recentOut, providersOut, commandsOut, skillsOut] = await Promise.all([
        client.server.info(),
        client.model.list({ location: { directory } }),
        client.agent.list({ location: { directory } }),
        client.model.default({ location: { directory } }).catch(() => undefined),
        client.session.list({ directory, limit: 30, order: "desc", archived: false }).catch(() => undefined),
        client.provider.list({ location: { directory } }).catch(() => undefined),
        client.command.list({ location: { directory } }).catch(() => undefined),
        client.skill.list({ location: { directory } }).catch(() => undefined),
      ]);
      if (this.disposed || generation !== this.generation) return;

      this.client = client;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
      }
      this.retryLoop = false;
      this.reconnectAttempt = 0;

      const providerNames = new Map((providersOut?.data ?? []).map((provider) => [provider.id, provider.name]));
      this.models = modelsOut.data
        .filter((model) => model.enabled !== false && (!model.type || model.type === "chat"))
        .map((model) => ({
          providerID: model.providerID,
          id: model.id,
          name: model.name || model.id,
          providerName: providerNames.get(model.providerID) ?? model.providerID,
          variants: Array.isArray(model.variants) ? model.variants.map((variant) => variant.id) : [],
        }));
      this.state.models = this.models;

      this.state.agents = agentsOut.data
        .filter((agent) => (agent.mode === "primary" || agent.mode === "all") && !agent.hidden)
        .map((agent) => ({
          id: agent.id,
          name: agent.name || agent.id,
          description: agent.description,
          mode: agent.mode,
        }));

      const defaultInfo = defaultOut?.data;
      this.defaultModel = defaultInfo ? modelFromRaw(defaultInfo) : undefined;
      if (!this.defaultModel && this.models[0]) {
        this.defaultModel = { providerID: this.models[0].providerID, id: this.models[0].id };
      }
      this.defaultAgent = this.state.agents.find((agent) => agent.id === "build")?.id ?? this.state.agents[0]?.id;

      this.commands = (commandsOut?.data ?? []).map((command) => ({ name: command.name, description: command.description }));
      this.skills = (skillsOut?.data ?? []).map((skill) => ({ id: skill.id, name: skill.name, description: skill.description }));

      this.state.recentSessions = (recentOut?.data ?? []).map(summaryFromInfo);
      this.state.connection = { status: "connected", version: info.version, directory, binary: connection.binary };
      if (!this.state.selectedModel) this.state.selectedModel = this.defaultModel;
      if (!this.state.selectedAgent) this.state.selectedAgent = this.defaultAgent;

      await this.restoreOpenTabs(generation);
      if (this.disposed || generation !== this.generation) return;

      this.startEvents(client);
      this.persistTabs();
      this.broadcast(true);
      this.output.appendLine(`[connect] connected to OpenCode v${info.version} at ${connection.endpoint.url}`);
    } catch (error) {
      if (this.disposed || generation !== this.generation) return;
      this.output.appendLine(`[connect] failed: ${errorText(error)}`);
      this.state.connection = { ...this.state.connection, status: "error", error: errorText(error), directory: this.directory };
      this.broadcast(true);
      if (this.retryLoop) this.scheduleReconnect();
    }
  }

  private async restoreOpenTabs(generation: number): Promise<void> {
    const client = this.client;
    if (!client) return;
    const tabs = this.state.sessions;
    if (!tabs.length) {
      this.state.activeSessionID = undefined;
      this.clearActive();
      return;
    }
    const loaded = await Promise.all(
      tabs.map(async (tab) => {
        try {
          return { tab, info: await client.session.get({ sessionID: tab.id }) };
        } catch {
          return { tab, info: undefined };
        }
      }),
    );
    if (this.disposed || generation !== this.generation) return;
    const alive = loaded.filter((entry): entry is { tab: SessionTab; info: SessionInfo } => Boolean(entry.info));
    const aliveIds = new Set(alive.map((entry) => entry.tab.id));
    this.state.sessions = this.state.sessions.filter((tab) => aliveIds.has(tab.id));
    for (const entry of alive) {
      const index = this.state.sessions.findIndex((tab) => tab.id === entry.tab.id);
      if (index >= 0) this.state.sessions[index] = tabFromInfo(this.state.sessions[index], entry.info);
    }
    let active = this.state.activeSessionID;
    if (!active || !aliveIds.has(active)) active = this.state.sessions[0]?.id;
    if (active) {
      await this.activateSession(active);
    } else {
      this.state.activeSessionID = undefined;
      this.clearActive();
    }
  }

  private async reconnect(): Promise<void> {
    if (this.disposed || !this.directory) return;
    this.output.appendLine("[connect] reconnecting");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.stopEvents();
    this.generation++;
    this.connecting = undefined;
    await this.ensureConnected();
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return;
    this.retryLoop = true;
    const delay = Math.min(1000 * 2 ** this.reconnectAttempt, 15000);
    this.reconnectAttempt++;
    this.output.appendLine(`[connect] retry in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.reconnect();
    }, delay);
  }

  // ---- Event stream -------------------------------------------------------------

  private startEvents(client: OpenCodeClient): void {
    this.stopEvents();
    const abort = new AbortController();
    this.streamAbort = abort;
    this.output.appendLine("[events] subscribing");
    void (async () => {
      try {
        for await (const raw of client.event.subscribe({ signal: abort.signal })) {
          if (abort.signal.aborted) break;
          const event = asRecord(raw);
          if (event) this.onEvent(event);
        }
      } catch (error) {
        if (!abort.signal.aborted) this.output.appendLine(`[events] stream error: ${errorText(error)}`);
      } finally {
        if (this.streamAbort === abort && !abort.signal.aborted && !this.disposed) {
          this.streamAbort = undefined;
          this.output.appendLine("[events] stream closed unexpectedly");
          this.state.connection = {
            ...this.state.connection,
            status: "disconnected",
            error: "Connection to OpenCode was lost. Reconnecting…",
          };
          this.broadcast(true);
          this.scheduleReconnect();
        }
      }
    })();
  }

  private stopEvents(): void {
    const abort = this.streamAbort;
    this.streamAbort = undefined;
    if (abort) abort.abort();
  }

  private isKnownSession(sessionID: string): boolean {
    return this.state.activeSessionID === sessionID || this.state.sessions.some((tab) => tab.id === sessionID);
  }

  private onEvent(event: AnyRecord): void {
    const type = typeof event.type === "string" ? event.type : "";
    if (!type) return;
    const data = asRecord(event.data) ?? {};

    switch (type) {
      case "server.connected":
        return;

      case "permission.asked": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID || !this.isKnownSession(sessionID)) return;
        const card = cardFromPermission(data);
        if (!card.requestID) return;
        if (this.state.activeSessionID === sessionID) {
          this.state.permissions = [...this.state.permissions.filter((item) => item.requestID !== card.requestID), card];
          this.broadcast(true);
        }
        return;
      }

      case "permission.replied": {
        const requestID = typeof data.requestID === "string" ? data.requestID : "";
        if (!requestID || !this.state.permissions.some((item) => item.requestID === requestID)) return;
        this.state.permissions = this.state.permissions.filter((item) => item.requestID !== requestID);
        this.broadcast(true);
        return;
      }

      case "form.created": {
        const rawForm = asRecord(data.form) ?? data;
        const sessionID = typeof rawForm.sessionID === "string" ? rawForm.sessionID : "";
        if (!sessionID || !this.isKnownSession(sessionID)) return;
        const cards = buildFormCards([rawForm]);
        if (!cards.length || this.state.activeSessionID !== sessionID) return;
        const ids = new Set(cards.map((card) => card.formID));
        this.state.forms = [...this.state.forms.filter((form) => !ids.has(form.formID)), ...cards];
        this.broadcast(true);
        return;
      }

      case "form.replied":
      case "form.cancelled": {
        const formID = typeof data.id === "string" ? data.id : "";
        if (!formID || !this.state.forms.some((form) => form.formID === formID)) return;
        this.state.forms = this.state.forms.filter((form) => form.formID !== formID);
        this.broadcast(true);
        return;
      }

      case "session.renamed": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        const title = typeof data.title === "string" ? data.title : "";
        if (!sessionID || !title) return;
        this.applyTitle(sessionID, title);
        this.broadcast();
        return;
      }

      case "session.deleted": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID) return;
        if (this.state.sessions.some((tab) => tab.id === sessionID) || this.state.recentSessions.some((item) => item.id === sessionID)) {
          this.removeSessionLocally(sessionID);
        }
        return;
      }

      case "session.model.selected": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        const model = modelFromRaw(data.model);
        if (!sessionID || !model) return;
        this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID ? { ...tab, model } : tab));
        if (this.state.activeSessionID === sessionID) this.state.selectedModel = model;
        this.broadcast();
        return;
      }

      case "session.agent.selected": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        const agent = typeof data.agent === "string" ? data.agent : "";
        if (!sessionID || !agent) return;
        this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID ? { ...tab, agent } : tab));
        if (this.state.activeSessionID === sessionID) this.state.selectedAgent = agent;
        this.broadcast();
        return;
      }

      case "session.execution.started": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID || !this.isKnownSession(sessionID)) return;
        this.setBusy(sessionID, true);
        if (this.state.activeSessionID === sessionID) {
          this.state.statusText = undefined;
          this.state.error = undefined;
        }
        this.broadcast();
        return;
      }

      case "session.execution.succeeded": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID) this.finishExecution(sessionID, "succeeded");
        return;
      }

      case "session.execution.failed": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID) this.finishExecution(sessionID, "failed", errorText(data.error ?? "Execution failed"));
        return;
      }

      case "session.execution.interrupted": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID) this.finishExecution(sessionID, "interrupted");
        return;
      }

      case "session.status": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        const status = asRecord(data.status);
        if (!sessionID || !status) return;
        if (status.type === "busy") {
          this.setBusy(sessionID, true);
          this.broadcast();
        } else if (status.type === "idle") {
          this.finishExecution(sessionID, "idle");
        } else if (status.type === "retry" && this.state.activeSessionID === sessionID) {
          this.state.statusText = `Retrying (attempt ${status.attempt ?? "?"})…`;
          this.broadcast();
        }
        return;
      }

      case "session.idle": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID) this.finishExecution(sessionID, "idle");
        return;
      }

      case "session.retry.scheduled": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID && this.state.activeSessionID === sessionID) {
          this.state.statusText = `Retrying (attempt ${data.attempt ?? "?"})…`;
          this.broadcast();
        }
        return;
      }

      case "session.step.failed": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (sessionID !== this.state.activeSessionID) return;
        const next = applySessionEvent(this.state.messages, event, sessionID);
        if (next !== this.state.messages) this.state.messages = next;
        this.broadcast();
        return;
      }

      case "session.step.started":
      case "session.step.ended":
      case "session.text.delta":
      case "session.reasoning.delta":
      case "session.text.ended":
      case "session.reasoning.ended":
      case "session.tool.input.started":
      case "session.tool.input.delta":
      case "session.tool.input.ended":
      case "session.tool.called":
      case "session.tool.success":
      case "session.tool.failed": {
        const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
        if (!sessionID || sessionID !== this.state.activeSessionID) return;
        const next = applySessionEvent(this.state.messages, event, sessionID);
        if (next !== this.state.messages) {
          this.state.messages = next;
          this.broadcast();
        }
        if (type === "session.step.ended") this.scheduleReload(sessionID);
        return;
      }

      default:
        // Newer CLI versions may emit events this extension does not know about yet.
        return;
    }
  }

  // ---- Session state helpers ----------------------------------------------------

  private clearActive(): void {
    this.loadSeq++;
    this.state.messages = [];
    this.state.permissions = [];
    this.state.forms = [];
    this.state.busy = false;
    this.state.statusText = undefined;
    this.state.error = undefined;
  }

  private setBusy(sessionID: string, busy: boolean): void {
    this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID && tab.busy !== busy ? { ...tab, busy } : tab));
    this.state.recentSessions = this.state.recentSessions.map((item) =>
      item.id === sessionID && Boolean(item.busy) !== busy ? { ...item, busy } : item,
    );
    if (this.state.activeSessionID === sessionID) this.state.busy = busy;
  }

  private updateTabFromInfo(sessionID: string, info: SessionInfo, keepBusy = false): void {
    const index = this.state.sessions.findIndex((tab) => tab.id === sessionID);
    if (index < 0) return;
    const tab = this.state.sessions[index];
    const updated = tabFromInfo(tab, info);
    if (keepBusy) updated.busy = tab.busy;
    this.state.sessions = this.state.sessions.map((item, itemIndex) => (itemIndex === index ? updated : item));
    if (!keepBusy && this.state.activeSessionID === sessionID) this.state.busy = updated.busy;
  }

  private applyTitle(sessionID: string, title: string): void {
    this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID ? { ...tab, title } : tab));
    this.state.recentSessions = this.state.recentSessions.map((item) => (item.id === sessionID ? { ...item, title } : item));
  }

  private removeSessionLocally(sessionID: string): void {
    const index = this.state.sessions.findIndex((tab) => tab.id === sessionID);
    this.state.recentSessions = this.state.recentSessions.filter((item) => item.id !== sessionID);
    if (index >= 0) {
      this.state.sessions = this.state.sessions.filter((tab) => tab.id !== sessionID);
      if (this.state.activeSessionID === sessionID) {
        const next = this.state.sessions[index] ?? this.state.sessions[index - 1];
        if (next && this.client) {
          void this.activateSession(next.id);
        } else {
          this.state.activeSessionID = undefined;
          this.clearActive();
          this.state.selectedModel = this.defaultModel ?? this.state.selectedModel;
          this.state.selectedAgent = this.defaultAgent ?? this.state.selectedAgent;
        }
      }
    }
    this.persistTabs();
    this.broadcast(true);
  }

  private async loadMessages(client: OpenCodeClient, sessionID: string): Promise<UiMessage[]> {
    const raw: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
      const response = cursor
        ? await client.message.list({ sessionID, limit: MESSAGE_PAGE_SIZE, cursor })
        : await client.message.list({ sessionID, limit: MESSAGE_PAGE_SIZE, order: "asc" });
      raw.push(...response.data);
      cursor = response.cursor?.next ?? undefined;
      if (!cursor) break;
    }
    const seen = new Set<string>();
    const messages: UiMessage[] = [];
    for (const item of raw) {
      const mapped = mapServerMessage(item);
      if (!mapped || seen.has(mapped.id)) continue;
      seen.add(mapped.id);
      messages.push(mapped);
    }
    return messages;
  }

  private async activateSession(sessionID: string): Promise<void> {
    const client = this.client;
    const directory = this.directory;
    if (!client || !directory) return;
    const tab = this.state.sessions.find((item) => item.id === sessionID);
    if (!tab) return;
    const seq = ++this.loadSeq;
    this.state.activeSessionID = sessionID;
    this.state.busy = tab.busy;
    this.state.selectedModel = tab.model ?? this.defaultModel;
    this.state.selectedAgent = tab.agent ?? this.defaultAgent;
    this.state.statusText = undefined;
    this.broadcast(true);

    try {
      const [info, messages, permissionsOut, formsOut] = await Promise.all([
        client.session.get({ sessionID }),
        this.loadMessages(client, sessionID),
        client.permission.request.list({ location: { directory } }).catch(() => undefined),
        client.session.form.list({ sessionID }).catch(() => undefined),
      ]);
      if (this.disposed || this.client !== client || seq !== this.loadSeq || this.state.activeSessionID !== sessionID) return;
      this.updateTabFromInfo(sessionID, info);
      this.state.messages = messages;
      this.state.permissions = (permissionsOut?.data ?? []).filter((item) => item.sessionID === sessionID).map((item) => cardFromPermission(item));
      this.state.forms = buildFormCards(formsOut ?? []).filter((form) => form.sessionID === sessionID);
      this.state.busy = sessionBusy(info);
      this.state.selectedModel = info.model ?? this.state.selectedModel;
      this.state.selectedAgent = info.agent ?? this.state.selectedAgent;
      this.broadcast(true);
      this.persistTabs();
    } catch (error) {
      if (seq !== this.loadSeq || this.state.activeSessionID !== sessionID) return;
      this.output.appendLine(`[session] load failed ${sessionID}: ${errorText(error)}`);
      this.state.error = errorText(error);
      this.broadcast(true);
    }
  }

  private scheduleReload(sessionID: string): void {
    if (!this.client) return;
    const existing = this.reloadTimers.get(sessionID);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.reloadTimers.delete(sessionID);
      void this.reloadMessages(sessionID);
    }, 80);
    this.reloadTimers.set(sessionID, timer);
  }

  private async reloadMessages(sessionID: string): Promise<void> {
    const client = this.client;
    if (!client || this.state.activeSessionID !== sessionID) return;
    const seq = ++this.loadSeq;
    try {
      const messages = await this.loadMessages(client, sessionID);
      if (this.client !== client || this.state.activeSessionID !== sessionID || seq !== this.loadSeq) return;
      this.state.messages = messages;
      this.broadcast();
    } catch (error) {
      this.output.appendLine(`[session] reload failed ${sessionID}: ${errorText(error)}`);
    }
  }

  private async refreshRecent(): Promise<void> {
    const client = this.client;
    const directory = this.directory;
    if (!client || !directory) return;
    // Searching goes to the server so chats older than the 30 most recent are found too.
    const search = this.historySearch || undefined;
    const request = ++this.recentRequest;
    try {
      const response = await client.session.list({ directory, limit: 30, order: "desc", archived: false, search });
      // A slower reply for an earlier keystroke must not overwrite a newer search.
      if (this.client !== client || request !== this.recentRequest) return;
      const tabBusy = new Map(this.state.sessions.map((tab) => [tab.id, tab.busy]));
      this.state.recentSessions = response.data.map((info) => {
        const summary = summaryFromInfo(info);
        const knownBusy = tabBusy.get(summary.id);
        if (knownBusy !== undefined) summary.busy = knownBusy;
        return summary;
      });
      this.broadcast();
    } catch (error) {
      this.output.appendLine(`[sessions] refresh failed: ${errorText(error)}`);
    }
  }

  private async refreshSessionInfo(sessionID: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      const info = await client.session.get({ sessionID });
      if (this.client !== client) return;
      this.updateTabFromInfo(sessionID, info, true);
      const tab = this.state.sessions.find((item) => item.id === sessionID);
      if (tab) {
        this.state.recentSessions = this.state.recentSessions.map((item) =>
          item.id === sessionID ? { ...item, title: tab.title ?? item.title, busy: tab.busy } : item,
        );
      }
      this.broadcast();
    } catch (error) {
      this.output.appendLine(`[session] refresh failed ${sessionID}: ${errorText(error)}`);
    }
  }

  private async resyncActive(): Promise<void> {
    const client = this.client;
    const directory = this.directory;
    if (this.resyncing || !client || !directory) return;
    this.resyncing = true;
    try {
      await this.refreshRecent();
      const sessionID = this.state.activeSessionID;
      if (!sessionID) return;
      const seq = ++this.loadSeq;
      const [info, messages, permissionsOut, formsOut] = await Promise.all([
        client.session.get({ sessionID }),
        this.loadMessages(client, sessionID),
        client.permission.request.list({ location: { directory } }).catch(() => undefined),
        client.session.form.list({ sessionID }).catch(() => undefined),
      ]);
      if (this.client !== client || this.state.activeSessionID !== sessionID || seq !== this.loadSeq) return;
      this.updateTabFromInfo(sessionID, info);
      this.state.messages = messages;
      this.state.permissions = (permissionsOut?.data ?? []).filter((item) => item.sessionID === sessionID).map((item) => cardFromPermission(item));
      this.state.forms = buildFormCards(formsOut ?? []).filter((form) => form.sessionID === sessionID);
      this.state.busy = sessionBusy(info);
      this.state.selectedModel = info.model ?? this.state.selectedModel;
      this.state.selectedAgent = info.agent ?? this.state.selectedAgent;
      this.broadcast(true);
    } catch (error) {
      this.output.appendLine(`[resync] ${errorText(error)}`);
    } finally {
      this.resyncing = false;
    }
  }

  private finishExecution(sessionID: string, outcome: ExecutionOutcome, error?: string): void {
    const tab = this.state.sessions.find((item) => item.id === sessionID);
    const wasBusy =
      tab?.busy ?? (this.state.activeSessionID === sessionID && this.state.busy);
    this.setBusy(sessionID, false);
    const active = this.state.activeSessionID === sessionID;
    if (active) {
      this.state.statusText = undefined;
      if (outcome === "failed" && error) this.state.error = error;
      else if (outcome === "succeeded") this.state.error = undefined;
      this.scheduleReload(sessionID);
    }
    if (outcome !== "idle") {
      void this.refreshSessionInfo(sessionID);
      void this.refreshRecent();
    }
    const shouldNotify = vscode.workspace.getConfiguration("opencodeChat").get<boolean>("notifyOnComplete", true);
    if (wasBusy && outcome !== "idle" && shouldNotify && !this.isViewVisible()) {
      const label = tab?.title ? `"${tab.title}"` : "chat";
      if (outcome === "succeeded") {
        void vscode.window.showInformationMessage(`OpenCode finished ${label}.`);
      } else if (outcome === "failed") {
        void vscode.window.showWarningMessage(`OpenCode failed in ${label}${error ? `: ${error}` : "."}`);
      }
    }
    this.broadcast(active);
  }

  // ---- User actions -------------------------------------------------------------

  private newSession(): void {
    if (!this.directory) return;
    this.state.activeSessionID = undefined;
    this.clearActive();
    this.state.attachments = [];
    this.state.selectedModel = this.defaultModel ?? this.state.selectedModel;
    this.state.selectedAgent = this.defaultAgent ?? this.state.selectedAgent;
    this.persistTabs();
    this.broadcast(true);
  }

  private async selectSession(sessionID: string): Promise<void> {
    if (!this.client) {
      void this.ensureConnected();
      return;
    }
    if (!this.state.sessions.some((tab) => tab.id === sessionID)) {
      const summary = this.state.recentSessions.find((item) => item.id === sessionID);
      this.state.sessions = [
        ...this.state.sessions,
        { id: sessionID, title: summary?.title, busy: summary?.busy ?? false, openedAt: Date.now() },
      ];
    }
    this.state.attachments = [];
    this.state.error = undefined;
    if (this.state.activeSessionID === sessionID && this.state.messages.length > 0) {
      this.broadcast(true);
      return;
    }
    await this.activateSession(sessionID);
  }

  /**
   * Forks the active chat so a side question gets the whole conversation as context while the
   * main thread stays untouched. The webview hides the copied history (messages older than the fork).
   */
  private async openSideThread(): Promise<void> {
    const client = this.client;
    const parentID = this.state.activeSessionID;
    if (!client || !parentID) return;
    const parent = this.state.sessions.find((tab) => tab.id === parentID);
    try {
      const info = await client.session.fork({ sessionID: parentID });
      const tab: SessionTab = tabFromInfo({ id: info.id, title: parent?.title, busy: false, openedAt: Date.now() }, info);
      const index = this.state.sessions.findIndex((item) => item.id === parentID);
      // Siblings of earlier side threads stay together, right after the parent.
      let at = index + 1;
      while (at < this.state.sessions.length && this.state.sessions[at].sideThread?.parentID === parentID) at++;
      this.state.sessions = [...this.state.sessions.slice(0, at), tab, ...this.state.sessions.slice(at)];
      this.state.attachments = [];
      this.persistTabs();
      await this.activateSession(info.id);
      void this.refreshRecent();
    } catch (error) {
      this.state.error = `Could not start a side thread: ${errorText(error)}`;
      this.output.appendLine(`[side-thread] ${errorText(error)}`);
      this.broadcast(true);
    }
  }

  private closeTab(sessionID: string): void {
    const index = this.state.sessions.findIndex((tab) => tab.id === sessionID);
    if (index < 0) return;
    this.state.sessions = this.state.sessions.filter((tab) => tab.id !== sessionID);
    if (this.state.activeSessionID === sessionID) {
      const next = this.state.sessions[index] ?? this.state.sessions[index - 1];
      if (next && this.client) {
        void this.activateSession(next.id);
      } else {
        this.state.activeSessionID = undefined;
        this.clearActive();
        this.state.selectedModel = this.defaultModel ?? this.state.selectedModel;
        this.state.selectedAgent = this.defaultAgent ?? this.state.selectedAgent;
      }
    }
    this.persistTabs();
    this.broadcast(true);
  }

  private async deleteSession(sessionID: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    const tab = this.state.sessions.find((item) => item.id === sessionID);
    const summary = this.state.recentSessions.find((item) => item.id === sessionID);
    const title = tab?.title ?? summary?.title ?? "this chat";
    const answer = await vscode.window.showWarningMessage(
      `Delete "${title}"? The session and its history will be permanently removed from OpenCode.`,
      { modal: true },
      "Delete",
    );
    if (answer !== "Delete") return;
    try {
      await client.session.remove({ sessionID });
    } catch (error) {
      if (!isNotFound(error)) {
        this.state.error = errorText(error);
        this.broadcast(true);
        return;
      }
    }
    this.removeSessionLocally(sessionID);
    await this.refreshRecent();
  }

  private parseCommand(text: string): { name: string; args: string } | undefined {
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return undefined;
    const name = match[1];
    if (!this.commands.some((command) => command.name === name)) return undefined;
    return { name, args: (match[2] ?? "").trim() };
  }

  private async send(text: string): Promise<void> {
    if (!this.directory || this.sending) return;
    if (!text.trim()) return;
    const client = this.client;
    if (!client) {
      this.state.error = "Not connected to OpenCode yet. Reconnecting…";
      this.broadcast(true);
      void this.ensureConnected();
      return;
    }
    const directory = this.directory;
    const outgoingFiles = this.state.attachments.map((attachment) => ({
      uri: pathToFileURL(attachment.path).href,
      name: attachment.name,
    }));
    const attachmentNames = this.state.attachments.map((attachment) => attachment.name);
    const editorContext = this.state.editorContextEnabled ? this.currentEditorContext() : undefined;
    const promptText = editorContext ? `${text}\n\n${formatEditorContext(editorContext)}` : text;
    const shownFiles = editorContext ? [...attachmentNames, editorContextLabel(editorContext)] : attachmentNames;
    const selectedModel = this.state.selectedModel;
    const selectedAgent = this.state.selectedAgent;
    this.sending = true;
    this.state.error = undefined;
    this.state.statusText = undefined;
    let sessionID = this.state.activeSessionID;
    let created = false;

    try {
      if (!sessionID) {
        this.state.busy = true;
        this.broadcast();
        const session = await client.session.create({
          location: { directory },
          agent: selectedAgent || undefined,
          model: modelInput(selectedModel),
        });
        sessionID = session.id;
        created = true;
        const tab: SessionTab = {
          id: session.id,
          title: session.title || truncateTitle(text),
          busy: true,
          agent: session.agent ?? selectedAgent,
          model: session.model ?? selectedModel,
          cost: session.cost,
          openedAt: Date.now(),
        };
        this.state.sessions = [...this.state.sessions, tab];
        this.state.activeSessionID = session.id;
        this.state.messages = [];
        this.state.permissions = [];
        this.state.forms = [];
        this.state.busy = true;
        this.persistTabs();
        this.broadcast();
        void this.refreshRecent();
      }

      this.setBusy(sessionID, true);
      const command = this.parseCommand(text);
      if (command) {
        if (this.state.activeSessionID === sessionID) {
          const localID = `local-${Date.now()}`;
          this.state.messages = [
            ...this.state.messages,
            {
              id: localID,
              role: "user",
              text: text.trim(),
              files: attachmentNames.length ? attachmentNames : undefined,
              time: Date.now(),
            },
          ];
        }
        this.broadcast();
        await client.session.command({
          sessionID,
          name: command.name,
          text: command.args,
          files: outgoingFiles.length ? outgoingFiles : undefined,
        });
      } else {
        this.broadcast();
        const response = await client.session.prompt({
          sessionID,
          text: promptText,
          files: outgoingFiles.length ? outgoingFiles : undefined,
        });
        if (this.state.activeSessionID === sessionID && !this.state.messages.some((item) => item.id === response.id)) {
          this.state.messages = [
            ...this.state.messages,
            {
              id: response.id,
              role: "user",
              text,
              files: shownFiles.length ? shownFiles : undefined,
              time: response.time?.created,
            },
          ];
        }
      }
      this.state.attachments = [];
      this.broadcast();
    } catch (error) {
      const target = sessionID ?? this.state.activeSessionID;
      if (target) this.setBusy(target, false);
      else this.state.busy = false;
      this.state.error = errorText(error);
      this.output.appendLine(`[send] failed: ${errorText(error)}`);
      if (created && sessionID) this.state.statusText = undefined;
      this.broadcast(true);
    } finally {
      this.sending = false;
    }
  }

  private async stop(): Promise<void> {
    const sessionID = this.state.activeSessionID;
    const client = this.client;
    if (!client || !sessionID || !this.state.busy) return;
    try {
      this.state.statusText = "Stopping…";
      this.broadcast(true);
      const result = await client.session.interrupt({ sessionID });
      if (!result.interrupted) {
        this.state.statusText = undefined;
        this.setBusy(sessionID, false);
        this.broadcast(true);
      }
    } catch (error) {
      this.state.statusText = undefined;
      this.state.error = errorText(error);
      this.broadcast(true);
    }
  }

  private async switchModel(providerID: string, id: string, variant?: string): Promise<void> {
    const model: SessionModel = variant ? { providerID, id, variant } : { providerID, id };
    const sessionID = this.state.activeSessionID;
    const previous = this.state.selectedModel;
    this.state.selectedModel = model;
    this.state.error = undefined;
    this.broadcast();
    if (!sessionID) return;
    const client = this.client;
    if (!client) {
      void this.ensureConnected();
      return;
    }
    try {
      await client.session.switchModel({ sessionID, model: modelInput(model) as { providerID: string; id: string; variant?: string } });
      this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID ? { ...tab, model } : tab));
      this.broadcast();
    } catch (error) {
      this.state.selectedModel = previous;
      this.state.error = errorText(error);
      this.broadcast(true);
    }
  }

  private async switchAgent(agent: string): Promise<void> {
    const sessionID = this.state.activeSessionID;
    const previous = this.state.selectedAgent;
    this.state.selectedAgent = agent;
    this.state.error = undefined;
    this.broadcast();
    if (!sessionID) return;
    const client = this.client;
    if (!client) {
      void this.ensureConnected();
      return;
    }
    try {
      await client.session.switchAgent({ sessionID, agent });
      this.state.sessions = this.state.sessions.map((tab) => (tab.id === sessionID ? { ...tab, agent } : tab));
      this.broadcast();
    } catch (error) {
      this.state.selectedAgent = previous;
      this.state.error = errorText(error);
      this.broadcast(true);
    }
  }

  private async replyPermission(sessionID: string, requestID: string, decision: PermissionDecision): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      await client.permission.reply({ sessionID, requestID, decision });
      this.state.permissions = this.state.permissions.filter((item) => item.requestID !== requestID);
      this.state.error = undefined;
    } catch (error) {
      if (isNotFound(error)) {
        this.state.permissions = this.state.permissions.filter((item) => item.requestID !== requestID);
      } else {
        this.state.error = errorText(error);
      }
    }
    this.broadcast(true);
  }

  private async replyForm(sessionID: string, formID: string, answer: Record<string, FormValue>): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      await client.session.form.reply({
        sessionID,
        formID,
        answer: answer as Readonly<Record<string, string | number | boolean | ReadonlyArray<string>>>,
      });
      this.state.forms = this.state.forms.filter((form) => form.formID !== formID);
      this.state.error = undefined;
    } catch (error) {
      if (isNotFound(error)) this.state.forms = this.state.forms.filter((form) => form.formID !== formID);
      this.state.error = errorText(error);
    }
    this.broadcast(true);
  }

  private async cancelForm(sessionID: string, formID: string): Promise<void> {
    const client = this.client;
    if (!client) return;
    try {
      await client.session.form.cancel({ sessionID, formID });
      this.state.forms = this.state.forms.filter((form) => form.formID !== formID);
      this.state.error = undefined;
    } catch (error) {
      if (isNotFound(error)) this.state.forms = this.state.forms.filter((form) => form.formID !== formID);
      else this.state.error = errorText(error);
    }
    this.broadcast(true);
  }

  // ---- Editor context (active file + selection) ----------------------------------

  private trackEditor(): void {
    this.updateEditorContext(vscode.window.activeTextEditor);
    this.editorSubscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // Focusing a webview or panel clears the active editor; keep the last file while it is still on screen.
        if (!editor && vscode.window.visibleTextEditors.length) return;
        this.updateEditorContext(editor);
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) this.updateEditorContext(event.textEditor);
      }),
    );
  }

  private updateEditorContext(editor: vscode.TextEditor | undefined): void {
    // Output panels, git views and other virtual documents are not files the agent can open.
    if (editor && editor.document.uri.scheme !== "file") return;
    this.contextEditor = editor;
    const context = this.currentEditorContext();
    const next = context
      ? {
          label: editorContextLabel(context),
          file: context.file,
          selectedLines: context.startLine !== undefined ? (context.endLine ?? context.startLine) - context.startLine + 1 : undefined,
        }
      : undefined;
    if (next?.label === this.state.editorContext?.label) return;
    this.state.editorContext = next;
    this.broadcast();
  }

  /** Reads the selection fresh at send time so the agent gets the exact highlighted text. */
  private currentEditorContext(): EditorContext | undefined {
    const editor = this.contextEditor;
    if (!editor || editor.document.isClosed) return undefined;
    const context: EditorContext = {
      file: vscode.workspace.asRelativePath(editor.document.uri, false),
      languageId: editor.document.languageId,
    };
    const selection = editor.selection;
    const selectedText = selection.isEmpty ? "" : editor.document.getText(selection);
    if (selectedText.trim()) {
      context.startLine = selection.start.line + 1;
      // A selection ending at column 0 of the next line does not include that line.
      const endLine = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line : selection.end.line + 1;
      context.endLine = endLine;
      context.selectedText = selectedText;
    }
    return context;
  }

  // ---- Attachments, files, diffs, palette ---------------------------------------

  addAttachment(filePath: string): boolean {
    if (!filePath) return false;
    const normalized = path.normalize(filePath);
    if (this.state.attachments.some((item) => item.path === normalized)) return false;
    try {
      if (!statSync(normalized).isFile()) return false;
    } catch {
      return false;
    }
    this.state.attachments = [...this.state.attachments, { path: normalized, name: path.basename(normalized) }];
    this.broadcast();
    return true;
  }

  removeAttachment(filePath: string): void {
    this.state.attachments = this.state.attachments.filter((item) => item.path !== filePath);
    this.broadcast(true);
  }

  private async pickAttachments(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: false,
      openLabel: "Attach",
      defaultUri: this.directory ? vscode.Uri.file(this.directory) : undefined,
    });
    if (!uris || !uris.length) return;
    let changed = false;
    for (const uri of uris) {
      if (uri.scheme !== "file") continue;
      if (this.addAttachment(uri.fsPath)) changed = true;
    }
    if (changed) this.broadcast(true);
  }

  insertText(text: string): void {
    if (!text) return;
    if (this.webviewReady) this.post({ type: "insertText", text });
    else this.output.appendLine("[webview] insert requested before the view was ready");
  }

  async openFile(filePath: string, line?: number): Promise<void> {
    if (!filePath) return;
    try {
      let uri: vscode.Uri;
      if (filePath.startsWith("file://")) {
        uri = vscode.Uri.parse(filePath);
      } else {
        const target = path.isAbsolute(filePath) ? filePath : path.resolve(this.directory ?? "", filePath);
        uri = vscode.Uri.file(target);
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, { preview: true });
      if (typeof line === "number" && Number.isFinite(line) && line > 0) {
        const position = new vscode.Position(Math.min(Math.floor(line) - 1, Math.max(0, document.lineCount - 1)), 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    } catch (error) {
      void vscode.window.showWarningMessage(`OpenCode: could not open ${filePath}: ${errorText(error)}`);
    }
  }

  async openLink(url: string): Promise<void> {
    if (!url) return;
    try {
      const uri = vscode.Uri.parse(url);
      if (uri.scheme === "http" || uri.scheme === "https" || uri.scheme === "mailto") {
        await vscode.env.openExternal(uri);
      }
    } catch {
      // Ignore malformed links.
    }
  }

  async openDiff(messageID?: string): Promise<void> {
    const client = this.client;
    const sessionID = this.state.activeSessionID;
    if (!client || !sessionID) {
      void vscode.window.showInformationMessage("OpenCode: open a chat session first.");
      return;
    }
    let from: string | undefined;
    if (messageID) {
      const index = this.state.messages.findIndex((message) => message.id === messageID);
      if (index >= 0) {
        for (let i = index - 1; i >= 0; i--) {
          const message = this.state.messages[i];
          if (message.role === "user" && !message.id.startsWith("local-")) {
            from = message.id;
            break;
          }
        }
      }
    }
    try {
      const diffs = await client.session.diff({ sessionID, ...(from ? { from } : {}) });
      if (!diffs.length) {
        void vscode.window.showInformationMessage("OpenCode: no file changes for this turn.");
        return;
      }
      let chosen = diffs[0];
      if (diffs.length > 1) {
        const items = diffs.map((diff) => ({
          label: path.basename(diff.file) || diff.file,
          description: diff.file,
          detail: `+${diff.additions} -${diff.deletions}${diff.more ? " (partial)" : ""}`,
          diff,
        }));
        const picked = await vscode.window.showQuickPick(items, {
          placeHolder: "Select a changed file to open in the diff editor",
        });
        if (!picked) return;
        chosen = picked.diff;
      }
      const { before, after } = patchToBeforeAfter(chosen.patch);
      await this.diffs.show(chosen.file, before, after);
    } catch (error) {
      void vscode.window.showWarningMessage(`OpenCode: could not load changes: ${errorText(error)}`);
    }
  }

  async pickCommandOrSkill(): Promise<void> {
    const client = this.client;
    if (!client) {
      void this.ensureConnected();
      return;
    }
    const directory = this.directory;
    if (!directory) return;
    if (!this.commands.length && !this.skills.length) {
      const [commandsOut, skillsOut] = await Promise.all([
        client.command.list({ location: { directory } }).catch(() => undefined),
        client.skill.list({ location: { directory } }).catch(() => undefined),
      ]);
      this.commands = (commandsOut?.data ?? []).map((command) => ({ name: command.name, description: command.description }));
      this.skills = (skillsOut?.data ?? []).map((skill) => ({ id: skill.id, name: skill.name, description: skill.description }));
    }
    type Item = vscode.QuickPickItem & { insert: string };
    const items: Item[] = [];
    for (const command of this.commands) {
      items.push({ label: `/${command.name}`, description: command.description ?? "Command", insert: `/${command.name} ` });
    }
    for (const skill of this.skills) {
      items.push({
        label: `@${skill.name}`,
        description: skill.description ?? "Skill",
        detail: `Skill · ${skill.id}`,
        insert: `Use skill \`${skill.name}\`: `,
      });
    }
    if (!items.length) {
      void vscode.window.showInformationMessage("OpenCode: no commands or skills available in this folder.");
      return;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: "Insert an OpenCode command or skill",
      matchOnDescription: true,
    });
    if (!picked) return;
    await vscode.commands.executeCommand("opencodeChat.chatView.focus").then(undefined, () => undefined);
    if (await this.whenReady(3000)) this.insertText(picked.insert);
  }

  async showLogs(): Promise<void> {
    this.output.show(true);
  }

  toggleVoice(): void {
    this.voice.toggle();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.voice.dispose();
    for (const subscription of this.editorSubscriptions) subscription.dispose();
    this.generation++;
    this.stopEvents();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const timer of this.reloadTimers.values()) clearTimeout(timer);
    this.reloadTimers.clear();
    this.readyWaiters = [];
    this.listeners.clear();
  }
}
