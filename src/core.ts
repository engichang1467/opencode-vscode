import type {
  FormCard,
  FormFieldCard,
  FormFieldOption,
  FormWhenCard,
  CommandChoice,
  ModelChoice,
  SideThread,
  UiMessage,
  UiPart,
  UiToolPart,
} from "./protocol";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (isRecord(error)) {
    if (typeof error.message === "string" && error.message) return error.message;
    if (isRecord(error.data) && typeof error.data.message === "string" && error.data.message) {
      return error.data.message;
    }
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  if (error === undefined || error === null) return "";
  return String(error);
}

function fileLabel(file: unknown): string {
  if (typeof file === "string") return file;
  if (!isRecord(file)) return "";
  if (typeof file.name === "string" && file.name) return file.name;
  if (isRecord(file.source)) {
    if (file.source.type === "uri" && typeof file.source.uri === "string") return file.source.uri;
    if (file.source.type === "local" && typeof file.source.path === "string") return file.source.path;
  }
  if (typeof file.uri === "string" && file.uri) return file.uri;
  if (typeof file.path === "string" && file.path) return file.path;
  if (typeof file.filename === "string" && file.filename) return file.filename;
  return "attachment";
}

function toolContentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      if (!isRecord(item)) return "";
      if (item.type === "text" && typeof item.text === "string") return item.text;
      if (item.type === "file") {
        const label = typeof item.name === "string" && item.name ? item.name : typeof item.uri === "string" ? item.uri : "";
        return label ? `[file] ${label}` : "[file]";
      }
      return "";
    })
    .filter((line) => line.length > 0)
    .join("\n");
}

function mapTool(raw: unknown): UiToolPart {
  const tool = isRecord(raw) ? raw : {};
  const state = isRecord(tool.state) ? tool.state : {};
  const rawStatus = state.status;
  const result: UiToolPart = {
    kind: "tool",
    id: typeof tool.id === "string" ? tool.id : "",
    name: typeof tool.name === "string" ? tool.name : typeof tool.tool === "string" ? tool.tool : "tool",
    status: "streaming",
  };

  if (rawStatus === "streaming") {
    result.status = "streaming";
    if (typeof state.input === "string") result.inputText = state.input;
    else if (isRecord(state.input)) result.input = state.input;
  } else if (rawStatus === "running") {
    result.status = "running";
    if (isRecord(state.input)) result.input = state.input;
  } else if (rawStatus === "completed") {
    result.status = "completed";
    if (isRecord(state.input)) result.input = state.input;
    const content = toolContentText(state.content);
    if (content) result.content = content;
  } else if (rawStatus === "error") {
    result.status = "error";
    if (isRecord(state.input)) result.input = state.input;
    result.error = errorText(state.error ?? "Tool failed");
    const content = toolContentText(state.content);
    if (content) result.content = content;
  } else if (isRecord(state.input)) {
    result.input = state.input;
  }

  return result;
}

/** Merge consecutive text/reasoning chunks of the same kind. */
function appendMergeText(parts: UiPart[], kind: "text" | "reasoning", text: string): void {
  if (!text) return;
  const last = parts[parts.length - 1];
  if (kind === "text" && last && last.kind === "text") {
    parts[parts.length - 1] = { kind: "text", text: last.text + text };
  } else if (kind === "reasoning" && last && last.kind === "reasoning") {
    parts[parts.length - 1] = { kind: "reasoning", text: last.text + text };
  } else {
    parts.push({ kind, text });
  }
}

/** Translate a v2 Session.message record into the view model. Unknown message types are ignored. */
export function mapServerMessage(raw: unknown): UiMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === "string" ? raw.id : "";
  if (!id) return undefined;
  const time = isRecord(raw.time) && typeof raw.time.created === "number" ? raw.time.created : undefined;

  switch (raw.type) {
    case "user": {
      const files = Array.isArray(raw.files) ? raw.files.map(fileLabel).filter(Boolean) : [];
      const message: UiMessage = {
        id,
        role: "user",
        text: stripEditorContext(typeof raw.text === "string" ? raw.text : ""),
        time,
      };
      const context = typeof raw.text === "string" ? editorContextLabelFromText(raw.text) : undefined;
      if (context) files.push(context);
      if (files.length) message.files = files;
      return message;
    }
    case "assistant": {
      const parts: UiPart[] = [];
      if (Array.isArray(raw.content)) {
        for (const content of raw.content) {
          if (!isRecord(content)) continue;
          if (content.type === "text" && typeof content.text === "string") {
            appendMergeText(parts, "text", content.text);
          } else if (content.type === "reasoning" && typeof content.text === "string") {
            appendMergeText(parts, "reasoning", content.text);
          } else if (content.type === "tool") {
            parts.push(mapTool(content));
          }
        }
      }
      const message: UiMessage = {
        id,
        role: "assistant",
        parts,
        time,
        pending: !(isRecord(raw.time) && typeof raw.time.completed === "number"),
      };
      if (raw.error !== undefined && raw.error !== null) message.error = errorText(raw.error);
      return message;
    }
    case "system":
    case "synthetic": {
      const text = typeof raw.text === "string" ? raw.text : typeof raw.description === "string" ? raw.description : "";
      // OpenCode tells the agent a session is a fork; the side-thread banner already tells the user.
      if (!text || text.startsWith("<fork-notice>")) return undefined;
      return { id, role: "system", text, time };
    }
    case "compaction": {
      if (raw.status !== "completed" || typeof raw.summary !== "string" || !raw.summary) return undefined;
      return { id, role: "system", text: raw.summary, title: "Compacted conversation", time };
    }
    default:
      return undefined;
  }
}

type ToolPatch = {
  name?: string;
  status?: UiToolPart["status"];
  input?: Record<string, unknown> | null;
  inputText?: string | null;
  content?: string | null;
  error?: string | null;
};

function applyToolPatch(parts: UiPart[], toolID: string, patch: ToolPatch): void {
  const index = parts.findIndex((part) => part.kind === "tool" && part.id === toolID);
  const previous: UiToolPart =
    index >= 0
      ? (parts[index] as UiToolPart)
      : { kind: "tool", id: toolID, name: "tool", status: "streaming" };
  const next: UiToolPart = { ...previous, kind: "tool", id: toolID };
  if (patch.name !== undefined) next.name = patch.name;
  if (patch.status !== undefined) next.status = patch.status;
  if ("input" in patch) {
    if (patch.input) next.input = patch.input;
    else delete next.input;
  }
  if ("inputText" in patch) {
    if (patch.inputText === null || patch.inputText === undefined) delete next.inputText;
    else next.inputText = patch.inputText;
  }
  if ("content" in patch) {
    if (patch.content === null || patch.content === undefined) delete next.content;
    else next.content = patch.content;
  }
  if ("error" in patch) {
    if (patch.error === null || patch.error === undefined) delete next.error;
    else next.error = patch.error;
  }
  if (index >= 0) parts[index] = next;
  else parts.push(next);
}

function withAssistant(messages: UiMessage[], id: string): { next: UiMessage[]; index: number } {
  const existing = messages.findIndex((message) => message.id === id && message.role === "assistant");
  if (existing >= 0) return { next: messages.slice(), index: existing };
  const next = messages.slice();
  next.push({ id, role: "assistant", parts: [], pending: true });
  return { next, index: next.length - 1 };
}

function updateAssistantParts(messages: UiMessage[], id: string, update: (parts: UiPart[]) => void): UiMessage[] {
  const { next, index } = withAssistant(messages, id);
  const message = next[index];
  const parts = (message.parts ?? []).slice();
  update(parts);
  next[index] = { ...message, parts };
  return next;
}

function appendStreamText(parts: UiPart[], kind: "text" | "reasoning", delta: string): void {
  const last = parts[parts.length - 1];
  if (kind === "text" && last && last.kind === "text") {
    parts[parts.length - 1] = { kind: "text", text: last.text + delta };
  } else if (kind === "reasoning" && last && last.kind === "reasoning") {
    parts[parts.length - 1] = { kind: "reasoning", text: last.text + delta };
  } else {
    parts.push({ kind, text: delta });
  }
}

function setStreamText(parts: UiPart[], kind: "text" | "reasoning", text: string): void {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (kind === "text" && part.kind === "text") {
      parts[i] = { kind: "text", text };
      return;
    }
    if (kind === "reasoning" && part.kind === "reasoning") {
      parts[i] = { kind: "reasoning", text };
      return;
    }
  }
  parts.push({ kind, text });
}

/**
 * Apply one server event to the messages of a single session.
 * Unknown event types return the original array untouched so newer CLIs degrade safely.
 */
export function applySessionEvent(messages: UiMessage[], rawEvent: unknown, sessionID?: string): UiMessage[] {
  if (!isRecord(rawEvent)) return messages;
  const type = typeof rawEvent.type === "string" ? rawEvent.type : "";
  if (!type) return messages;
  const data = isRecord(rawEvent.data) ? rawEvent.data : {};
  if (sessionID && typeof data.sessionID === "string" && data.sessionID !== sessionID) return messages;

  const assistantID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : "";

  switch (type) {
    case "session.step.started": {
      if (!assistantID) return messages;
      const { next, index } = withAssistant(messages, assistantID);
      next[index] = { ...next[index], pending: true, error: undefined };
      return next;
    }
    case "session.step.ended": {
      if (!assistantID) return messages;
      const index = messages.findIndex((message) => message.id === assistantID && message.role === "assistant");
      if (index < 0) return messages;
      const next = messages.slice();
      next[index] = { ...next[index], pending: false };
      return next;
    }
    case "session.step.failed": {
      if (!assistantID) return messages;
      const { next, index } = withAssistant(messages, assistantID);
      next[index] = { ...next[index], pending: false, error: errorText(data.error ?? "Step failed") };
      return next;
    }
    case "session.text.delta":
    case "session.reasoning.delta": {
      if (!assistantID) return messages;
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (!delta) return messages;
      const kind = type === "session.text.delta" ? "text" : "reasoning";
      return updateAssistantParts(messages, assistantID, (parts) => appendStreamText(parts, kind, delta));
    }
    case "session.text.ended":
    case "session.reasoning.ended": {
      if (!assistantID) return messages;
      const text = typeof data.text === "string" ? data.text : "";
      if (!text) return messages;
      const kind = type === "session.text.ended" ? "text" : "reasoning";
      return updateAssistantParts(messages, assistantID, (parts) => setStreamText(parts, kind, text));
    }
    case "session.tool.input.started": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const name = typeof data.name === "string" ? data.name : undefined;
      return updateAssistantParts(messages, assistantID, (parts) =>
        applyToolPatch(parts, toolID, {
          name,
          status: "streaming",
          input: null,
          inputText: "",
          content: null,
          error: null,
        }),
      );
    }
    case "session.tool.input.delta": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const delta = typeof data.delta === "string" ? data.delta : "";
      if (!delta) return messages;
      return updateAssistantParts(messages, assistantID, (parts) => {
        const existing = parts.find((part) => part.kind === "tool" && part.id === toolID) as UiToolPart | undefined;
        applyToolPatch(parts, toolID, { inputText: (existing?.inputText ?? "") + delta });
      });
    }
    case "session.tool.input.ended": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const text = typeof data.text === "string" ? data.text : "";
      let parsed: Record<string, unknown> | null = null;
      if (text) {
        try {
          const value: unknown = JSON.parse(text);
          if (isRecord(value)) parsed = value;
        } catch {
          parsed = null;
        }
      }
      return updateAssistantParts(messages, assistantID, (parts) =>
        applyToolPatch(parts, toolID, { input: parsed, inputText: parsed ? null : text }),
      );
    }
    case "session.tool.called": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const name = typeof data.name === "string" ? data.name : undefined;
      const input = isRecord(data.input) ? data.input : null;
      const inputText = typeof data.input === "string" ? data.input : null;
      return updateAssistantParts(messages, assistantID, (parts) =>
        applyToolPatch(parts, toolID, { name, status: "running", input, inputText, error: null, content: null }),
      );
    }
    case "session.tool.success": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const content = toolContentText(data.content);
      return updateAssistantParts(messages, assistantID, (parts) =>
        applyToolPatch(parts, toolID, { status: "completed", content: content || null, error: null }),
      );
    }
    case "session.tool.failed": {
      if (!assistantID || typeof data.id !== "string" || !data.id) return messages;
      const toolID = data.id;
      const content = toolContentText(data.content);
      return updateAssistantParts(messages, assistantID, (parts) =>
        applyToolPatch(parts, toolID, {
          status: "error",
          content: content || null,
          error: errorText(data.error ?? "Tool failed"),
        }),
      );
    }
    default:
      return messages;
  }
}

function isFormDefault(value: unknown): value is string | number | boolean | string[] {
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => typeof item === "string");
  return false;
}

/** Map pending v2 forms into renderable cards. Hidden and external-only fields are dropped. */
export function buildFormCards(forms: unknown): FormCard[] {
  if (!Array.isArray(forms)) return [];
  const cards: FormCard[] = [];
  for (const raw of forms) {
    if (!isRecord(raw)) continue;
    if (typeof raw.id !== "string" || typeof raw.sessionID !== "string") continue;
    const fields: FormFieldCard[] = [];
    for (const rawField of Array.isArray(raw.fields) ? raw.fields : []) {
      if (!isRecord(rawField)) continue;
      if (typeof rawField.key !== "string" || typeof rawField.type !== "string") continue;
      if (rawField.hidden === true || rawField.type === "external") continue;

      const field: FormFieldCard = { key: rawField.key, type: rawField.type };
      if (typeof rawField.title === "string") field.title = rawField.title;
      if (typeof rawField.description === "string") field.description = rawField.description;
      if (rawField.required === true) field.required = true;
      if (typeof rawField.placeholder === "string") field.placeholder = rawField.placeholder;
      if (isFormDefault(rawField.default)) field.default = rawField.default;
      if (rawField.custom === true) field.custom = true;
      if (typeof rawField.minimum === "number" && Number.isFinite(rawField.minimum)) field.minimum = rawField.minimum;
      if (typeof rawField.maximum === "number" && Number.isFinite(rawField.maximum)) field.maximum = rawField.maximum;
      if (Array.isArray(rawField.options)) {
        const options: FormFieldOption[] = [];
        for (const option of rawField.options) {
          if (!isRecord(option) || typeof option.value !== "string") continue;
          const entry: FormFieldOption = {
            value: option.value,
            label: typeof option.label === "string" ? option.label : option.value,
          };
          if (typeof option.description === "string") entry.description = option.description;
          options.push(entry);
        }
        if (options.length) field.options = options;
      }
      if (Array.isArray(rawField.when)) {
        const when: FormWhenCard[] = [];
        for (const condition of rawField.when) {
          if (!isRecord(condition)) continue;
          const value = condition.value;
          if (
            typeof condition.key === "string" &&
            (condition.op === "eq" || condition.op === "neq") &&
            (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
          ) {
            when.push({ key: condition.key, op: condition.op, value });
          }
        }
        if (when.length) field.when = when;
      }
      fields.push(field);
    }
    if (!fields.length) continue;
    cards.push({
      formID: raw.id,
      sessionID: raw.sessionID,
      title: typeof raw.title === "string" && raw.title ? raw.title : "Input requested",
      fields,
    });
  }
  return cards;
}

/** First line of text, clipped for tabs and notifications. */
export function truncateTitle(text: string, max = 48): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "New chat";
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Rebuild approximate before/after documents from a unified diff so VS Code's diff editor can show it.
 * Context lines are included; unchanged regions outside hunks are omitted.
 */
export function patchToBeforeAfter(patch: string): { before: string; after: string } {
  const before: string[] = [];
  const after: string[] = [];
  let inHunk = false;
  let sawHunk = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      inHunk = true;
      sawHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      after.push(line.slice(1));
    } else if (line.startsWith("-")) {
      before.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      before.push(line.slice(1));
      after.push(line.slice(1));
    } else if (line.startsWith("\\")) {
      continue;
    } else {
      inHunk = false;
    }
  }
  if (!sawHunk) return { before: "", after: patch };
  const join = (lines: string[]) => (lines.length ? `${lines.join("\n")}\n` : "");
  return { before: join(before), after: join(after) };
}

// ---- Editor context ------------------------------------------------------------------

export type EditorContext = {
  /** Workspace-relative path, forward slashes. */
  file: string;
  languageId: string;
  startLine?: number;
  endLine?: number;
  selectedText?: string;
};

const EDITOR_CONTEXT_MAX_CHARS = 20000;

/** Short label for the composer chip and the sent message: `src/a.ts` or `src/a.ts:3-9`. */
export function editorContextLabel(context: EditorContext): string {
  if (context.startLine === undefined) return context.file;
  const end = context.endLine ?? context.startLine;
  return end === context.startLine ? `${context.file}:${context.startLine}` : `${context.file}:${context.startLine}-${end}`;
}

/** The block appended to a prompt so the agent knows which file the user is on and what they highlighted. */
export function formatEditorContext(context: EditorContext): string {
  const lines = ["<ide_context>", `The user is viewing ${context.file} in VS Code.`];
  if (context.selectedText && context.startLine !== undefined) {
    let text = context.selectedText;
    let note = "";
    if (text.length > EDITOR_CONTEXT_MAX_CHARS) {
      text = text.slice(0, EDITOR_CONTEXT_MAX_CHARS);
      note = `\n(selection truncated to ${EDITOR_CONTEXT_MAX_CHARS} characters)`;
    }
    const range = context.endLine && context.endLine !== context.startLine ? `lines ${context.startLine}-${context.endLine}` : `line ${context.startLine}`;
    lines.push(`They selected ${range}:`, "```" + context.languageId, text, "```" + note);
  }
  lines.push("</ide_context>");
  return lines.join("\n");
}

/** Recovers the chip label from a sent prompt, so reloaded history shows the same chip. */
export function editorContextLabelFromText(text: string): string | undefined {
  const block = /<ide_context>([\s\S]*?)<\/ide_context>\s*$/.exec(text)?.[1];
  const file = block && /The user is viewing (.+) in VS Code\./.exec(block)?.[1];
  if (!file) return undefined;
  const range = /They selected lines? (\d+)(?:-(\d+))?:/.exec(block);
  if (!range) return file;
  const startLine = Number(range[1]);
  return editorContextLabel({ file, languageId: "", startLine, endLine: range[2] ? Number(range[2]) : startLine });
}

export function stripEditorContext(text: string): string {
  return text.replace(/\s*<ide_context>[\s\S]*?<\/ide_context>\s*$/, "");
}

// ---- Model search ----------------------------------------------------------------------

/**
 * Models whose provider, name or id contain every word of the query, kept grouped by
 * provider (in first-seen order) so the picker can show one header per provider.
 */
export function filterModels(models: ModelChoice[], query: string): ModelChoice[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const byProvider = new Map<string, ModelChoice[]>();
  for (const model of models) {
    const haystack = `${model.providerName ?? ""} ${model.providerID} ${model.name} ${model.id}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const list = byProvider.get(model.providerID);
    if (list) list.push(model);
    else byProvider.set(model.providerID, [model]);
  }
  return [...byProvider.values()].flat();
}

// ---- Side threads ----------------------------------------------------------------------

/**
 * Splits a side thread's messages into the history it copied from the main thread (sent before
 * the fork was created) and its own. Messages with no time are new (local, still pending).
 */
export function splitSideThread<T extends { time?: number }>(messages: T[], thread: SideThread | undefined): { inherited: T[]; own: T[] } {
  if (!thread) return { inherited: [], own: messages };
  const inherited: T[] = [];
  const own: T[] = [];
  for (const message of messages) {
    if (message.time !== undefined && message.time < thread.createdAt) inherited.push(message);
    else own.push(message);
  }
  return { inherited, own };
}

/** What the copy button puts on the clipboard: the user's words, or the model's answer as markdown (no reasoning or tool output). */
export function messageCopyText(message: UiMessage): string {
  if (message.role !== "assistant") return message.text ?? "";
  return (message.parts ?? [])
    .filter((part) => part.kind === "text" && part.text.trim())
    .map((part) => (part as { text: string }).text.trim())
    .join("\n\n");
}

// ---- Composer menus (`/` commands, `@` files) ------------------------------------------

export type Suggestion = { mode: "command" | "file"; query: string; start: number };

/** The menu the caret is in: `/name` at the very start, or `@path` after a space or at the start. */
export function findSuggestion(text: string, caret: number): Suggestion | undefined {
  const before = text.slice(0, caret);
  const slash = /^\/(\S*)$/.exec(before);
  if (slash) return { mode: "command", query: slash[1], start: 0 };
  const at = /(?:^|\s)@(\S*)$/.exec(before);
  if (at) return { mode: "file", query: at[1], start: caret - at[1].length - 1 };
  return undefined;
}

/**
 * OpenCode's own slash commands (the terminal app's built-ins). The server doesn't list them, so
 * the extension runs them itself. Skipped, as they only make sense in a terminal: /cd (the folder
 * is the VS Code workspace), /editor, /exit, /find, /highlights, /pair, /worktrees.
 */
export const BUILTIN_COMMANDS: CommandChoice[] = [
  { name: "agents", description: "Switch agent" },
  { name: "btw", description: "Ask a side question: one-shot answer, not added to the chat", arguments: true },
  { name: "clear", description: "Clear session (start a new chat)" },
  { name: "compact", description: "Compact session: summarise it to free up context" },
  { name: "connect", aliases: ["login", "auth"], description: "Connect an integration (opens a terminal)" },
  { name: "copy", description: "Copy last assistant message" },
  { name: "debug", description: "View debug info (extension logs)" },
  { name: "diff", description: "Open diff viewer" },
  { name: "export", description: "Export session transcript as Markdown" },
  { name: "fork", description: "Fork session into a side thread" },
  { name: "help", description: "List every command" },
  { name: "mcps", aliases: ["mcp"], description: "MCP servers: see status, pick one to connect or disconnect" },
  { name: "models", description: "Switch model" },
  { name: "new", description: "New session" },
  { name: "open", aliases: ["projects", "project"], description: "Open a session" },
  { name: "plugins", description: "List plugins" },
  { name: "redo", description: "Redo what /undo removed" },
  { name: "reload", description: "Reload configuration (reconnect)" },
  { name: "rename", description: "Rename session", arguments: true },
  { name: "restart", description: "Restart the connection to OpenCode" },
  { name: "sessions", aliases: ["resume", "continue"], description: "Switch session" },
  { name: "settings", description: "Open the extension's settings" },
  { name: "skills", description: "Pick a skill to use" },
  { name: "stats", description: "Usage statistics" },
  { name: "status", description: "View status" },
  { name: "terminal", description: "New terminal in this folder" },
  { name: "themes", description: "Switch theme (VS Code color theme)" },
  { name: "timeline", description: "Jump to message" },
  { name: "undo", description: "Undo previous message" },
  { name: "update", description: "Update OpenCode (opens a terminal)" },
  { name: "usage", description: "View usage" },
  { name: "variants", aliases: ["thinking", "effort"], description: "Switch model variant" },
];

/** The built-in a message runs (by name or alias), with anything typed after it. */
export function parseBuiltin(text: string): { name: string; args: string } | undefined {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return undefined;
  const command = BUILTIN_COMMANDS.find((item) => item.name === match[1] || item.aliases?.includes(match[1]));
  if (!command) return undefined;
  const args = (match[2] ?? "").trim();
  if (args && !command.arguments) return undefined;
  return { name: command.name, args };
}

/** Commands whose name starts with the query first, then ones that contain it in the name or description. */
export function filterCommands(commands: CommandChoice[], query: string): CommandChoice[] {
  const q = query.toLowerCase();
  const rank = (command: CommandChoice) => {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) return 0;
    if (command.aliases?.some((alias) => alias.startsWith(q))) return 0;
    if (name.includes(q)) return 1;
    if ((command.description ?? "").toLowerCase().includes(q)) return 2;
    return -1;
  };
  return commands
    .map((command) => ({ command, score: rank(command) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => a.score - b.score)
    .map((item) => item.command);
}

/**
 * Ranks workspace-relative paths for an `@` query: file name starting with it, file name containing
 * it, path containing it, then letters in order anywhere. Shorter paths win ties.
 */
export function rankFiles(files: string[], query: string, limit = 20): string[] {
  const q = query.toLowerCase();
  const score = (file: string): number => {
    if (!q) return 0;
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    if (base.startsWith(q)) return 0;
    if (base.includes(q)) return 1;
    if (lower.includes(q)) return 2;
    let at = 0;
    for (const char of lower) if (char === q[at] && ++at === q.length) return 3;
    return -1;
  };
  return files
    .map((file) => ({ file, score: score(file) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => a.score - b.score || a.file.length - b.file.length || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map((item) => item.file);
}
