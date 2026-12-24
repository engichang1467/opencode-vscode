export type ConnectionStatus = "connecting" | "connected" | "disconnected" | "error";

export type Attachment = {
  path: string;
  name: string;
};

export type UiToolPart = {
  kind: "tool";
  id: string;
  name: string;
  status: "streaming" | "running" | "completed" | "error";
  input?: Record<string, unknown>;
  inputText?: string;
  content?: string;
  error?: string;
};

export type UiPart =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string }
  | UiToolPart;

export type UiMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  /** User/system text. Assistant content lives in `parts`. */
  text?: string;
  files?: string[];
  parts?: UiPart[];
  error?: string;
  time?: number;
  pending?: boolean;
  title?: string;
};

export type ModelChoice = {
  providerID: string;
  id: string;
  name: string;
  providerName?: string;
  variants?: string[];
};

export type AgentChoice = {
  id: string;
  name: string;
  description?: string;
  mode?: string;
};

export type SessionModel = { providerID: string; id: string; variant?: string };

/** A side thread: a fork of `parentID` whose messages older than `createdAt` are the parent's copied history. */
export type SideThread = { parentID: string; createdAt: number };

export type SessionTab = {
  id: string;
  title?: string;
  sideThread?: SideThread;
  busy: boolean;
  agent?: string;
  model?: SessionModel;
  cost?: number;
  openedAt: number;
};

export type SessionSummary = {
  id: string;
  title?: string;
  sideThread?: SideThread;
  updated?: number;
  created?: number;
  busy?: boolean;
};

export type PermissionCard = {
  requestID: string;
  sessionID: string;
  action: string;
  resources: string[];
  message?: string;
};

export type PermissionDecision = "once" | "always" | "reject";

export type FormFieldOption = {
  value: string;
  label: string;
  description?: string;
};

export type FormWhenCard = {
  key: string;
  op: "eq" | "neq";
  value: string | number | boolean;
};

export type FormFieldCard = {
  key: string;
  type: string;
  title?: string;
  description?: string;
  required?: boolean;
  placeholder?: string;
  default?: string | number | boolean | string[];
  options?: FormFieldOption[];
  custom?: boolean;
  minimum?: number;
  maximum?: number;
  when?: FormWhenCard[];
};

export type FormCard = {
  formID: string;
  sessionID: string;
  title: string;
  fields: FormFieldCard[];
};

export type FormValue = string | number | boolean | string[];

export type CommandChoice = { name: string; description?: string; aliases?: string[]; arguments?: boolean };

export type ChatState = {
  connection: {
    status: ConnectionStatus;
    version?: string;
    error?: string;
    binary?: string;
    directory?: string;
  };
  sessions: SessionTab[];
  recentSessions: SessionSummary[];
  activeSessionID?: string;
  messages: UiMessage[];
  models: ModelChoice[];
  agents: AgentChoice[];
  selectedModel?: SessionModel;
  selectedAgent?: string;
  busy: boolean;
  permissions: PermissionCard[];
  forms: FormCard[];
  attachments: Attachment[];
  /** The file the user is on and the lines they highlighted, sent with each prompt while enabled. */
  editorContext?: { label: string; file: string; selectedLines?: number };
  editorContextEnabled: boolean;
  /** OpenCode slash commands for this folder, for the `/` menu. */
  commands: CommandChoice[];
  /** Set by /undo: this message and everything after it are hidden until /redo or the next prompt. */
  revertMessageID?: string;
  statusText?: string;
  error?: string;
};

export type HostToWebviewMessage =
  | { type: "state"; state: ChatState }
  | { type: "insertText"; text: string }
  | { type: "fileResults"; requestID: number; files: string[] }
  | { type: "scrollTo"; messageID: string }
  | { type: "notify"; level: "info" | "error"; message: string }
  | { type: "voice"; phase: "idle" | "starting" | "recording" | "stopping"; text: string; elapsed: number; error?: string };

export type WebviewToHostMessage =
  | { type: "ready" }
  | { type: "newSession" }
  | { type: "selectSession"; sessionID: string }
  | { type: "closeTab"; sessionID: string }
  | { type: "openSideThread" }
  | { type: "copyText"; text: string }
  | { type: "searchFiles"; requestID: number; query: string }
  | { type: "mentionFile"; path: string }
  | { type: "runBuiltin"; name: string; args?: string }
  | { type: "deleteSession"; sessionID: string }
  | { type: "refreshSessions" }
  | { type: "searchSessions"; query: string }
  | { type: "send"; text: string }
  | { type: "stop" }
  | { type: "switchModel"; providerID: string; id: string; variant?: string }
  | { type: "switchAgent"; agent: string }
  | { type: "permissionReply"; sessionID: string; requestID: string; decision: PermissionDecision }
  | { type: "formReply"; sessionID: string; formID: string; answer: Record<string, FormValue> }
  | { type: "formCancel"; sessionID: string; formID: string }
  | { type: "pickAttachments" }
  | { type: "removeAttachment"; path: string }
  | { type: "openFile"; path: string; line?: number }
  | { type: "openDiff"; messageID?: string }
  | { type: "openLink"; url: string }
  | { type: "reconnect" }
  | { type: "voiceToggle" }
  | { type: "toggleEditorContext" };

export function initialState(directory: string | undefined): ChatState {
  return {
    connection: { status: "disconnected", directory },
    sessions: [],
    recentSessions: [],
    messages: [],
    models: [],
    agents: [],
    busy: false,
    permissions: [],
    forms: [],
    attachments: [],
    editorContextEnabled: true,
    commands: [],
  };
}
