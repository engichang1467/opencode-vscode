import { Fragment, render } from "preact";
import { memo } from "preact/compat";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type {
  AgentChoice,
  ChatState,
  FormCard,
  FormFieldCard,
  FormValue,
  FormWhenCard,
  HostToWebviewMessage,
  ModelChoice,
  PermissionCard,
  SessionModel,
  UiMessage,
  UiToolPart,
  WebviewToHostMessage,
} from "../protocol";
import { BUILTIN_COMMANDS, filterCommands, filterModels, findSuggestion, messageCopyText, splitSideThread } from "../core";
import "./style.css";

type VoiceMessage = Extract<HostToWebviewMessage, { type: "voice" }>;
type VsCodeApi = { postMessage(message: WebviewToHostMessage): void };
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

function post(message: WebviewToHostMessage): void {
  vscode.postMessage(message);
}

// ---- Pure helpers -----------------------------------------------------------------

function renderMarkdown(text: string): string {
  const rendered = marked.parse(text, { async: false, gfm: true, breaks: true });
  return DOMPurify.sanitize(typeof rendered === "string" ? rendered : "");
}

type ParsedHref = { external: string } | { file: string; line?: number } | undefined;

function parseHref(href: string): ParsedHref {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  if (/^(https?:|mailto:)/i.test(trimmed)) return { external: trimmed };

  let pathPart = trimmed;
  let line: number | undefined;
  const hash = /#L(\d+)(?:-L?\d+)?$/i.exec(pathPart);
  if (hash) {
    line = Number(hash[1]);
    pathPart = pathPart.slice(0, hash.index);
  } else if (!/^[a-z]:[\\/]/i.test(pathPart)) {
    const colon = /:(\d+)(?::\d+)?$/.exec(pathPart);
    if (colon) {
      line = Number(colon[1]);
      pathPart = pathPart.slice(0, colon.index);
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(pathPart) && !/^[a-z]:[\\/]/i.test(pathPart)) return undefined;
  try {
    pathPart = decodeURIComponent(pathPart);
  } catch {
    // Keep the raw path when percent-decoding fails.
  }
  if (!pathPart) return undefined;
  return line ? { file: pathPart, line } : { file: pathPart };
}

function relativeTime(timestamp?: number): string {
  if (!timestamp) return "";
  const diff = Date.now() - timestamp;
  if (diff < 0) return "just now";
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
}

const FILE_INPUT_KEYS = ["filePath", "file_path", "path", "file", "filename", "target", "directory"];

function extractToolFiles(input?: Record<string, unknown>): string[] {
  if (!input) return [];
  const files: string[] = [];
  for (const key of FILE_INPUT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) files.push(value.trim());
  }
  return [...new Set(files)];
}

function toolStatusLabel(status: UiToolPart["status"]): string {
  switch (status) {
    case "streaming":
      return "preparing";
    case "running":
      return "running";
    case "completed":
      return "done";
    case "error":
      return "failed";
  }
}

function prettyJson(value: Record<string, unknown> | undefined): string {
  if (!value) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return "";
  }
}

// ---- Header / tabs -----------------------------------------------------------------

function ConnectionDot({ status }: { status: ChatState["connection"]["status"] }) {
  return <span class={`conn-dot ${status}`} aria-hidden="true" />;
}

function HistoryPanel({
  state,
  onClose,
}: {
  state: ChatState;
  onClose: () => void;
}) {
  const open = new Set(state.sessions.map((tab) => tab.id));
  const items = state.recentSessions;
  const [query, setQuery] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const search = (value: string) => {
    setQuery(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => post({ type: "searchSessions", query: value }), 200);
  };
  // Closing the panel drops the search so the next open shows recent chats again.
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
      post({ type: "searchSessions", query: "" });
    },
    [],
  );
  return (
    <div class="history">
      <div class="history-head">
        <span>{query.trim() ? "Matching sessions" : "Recent sessions"}</span>
        <button class="btn link" onClick={() => post({ type: "refreshSessions" })}>
          Refresh
        </button>
      </div>
      <input
        class="history-search"
        type="search"
        placeholder="Search chats…"
        aria-label="Search chats"
        autoFocus
        value={query}
        onInput={(event) => search(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            if (query) search("");
            else onClose();
          }
        }}
      />
      {items.length === 0 && (
        <div class="history-empty">{query.trim() ? `No chats match “${query.trim()}”.` : "No sessions yet for this folder."}</div>
      )}
      {items.map((item) => (
        <div class="history-row" key={item.id}>
          <button
            class="history-open"
            title={item.title || "Untitled chat"}
            onClick={() => {
              onClose();
              post({ type: "selectSession", sessionID: item.id });
            }}
          >
            <span class="history-title">
              {item.sideThread ? "↳ " : ""}
              {item.title || "Untitled chat"}
              {item.busy ? " · working" : ""}
              {open.has(item.id) ? " · open" : ""}
            </span>
            <span class="history-meta">{relativeTime(item.updated) || "no activity yet"}</span>
          </button>
          <button
            class="btn link danger"
            title="Delete chat permanently"
            onClick={() => post({ type: "deleteSession", sessionID: item.id })}
          >
            Delete
          </button>
        </div>
      ))}
    </div>
  );
}

// ---- Messages ----------------------------------------------------------------------

const Markdown = memo(function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div class="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
});

function ToolCard({ part }: { part: UiToolPart }) {
  const files = extractToolFiles(part.input);
  const inputJson = prettyJson(part.input);
  const streamingInput = part.inputText ?? "";
  return (
    <details class={`tool ${part.status}`} open={part.status === "error"}>
      <summary>
        <span class="tool-chevron" aria-hidden="true">
          ▶
        </span>
        <span class={`tool-status ${part.status}`} aria-hidden="true" />
        <span class="tool-name">{part.name || "tool"}</span>
        <span class="tool-state-label">{toolStatusLabel(part.status)}</span>
      </summary>
      <div class="tool-body">
        {files.length > 0 && (
          <div class="file-chips">
            {files.map((file) => (
              <button
                key={file}
                class="chip"
                title={file}
                onClick={() => post({ type: "openFile", path: file })}
              >
                {file}
              </button>
            ))}
          </div>
        )}
        {inputJson && (
          <>
            <div class="tool-section-label">Input</div>
            <pre class="tool-pre">{inputJson}</pre>
          </>
        )}
        {!inputJson && streamingInput && (
          <>
            <div class="tool-section-label">Input</div>
            <pre class="tool-pre">{streamingInput}</pre>
          </>
        )}
        {part.content && (
          <>
            <div class="tool-section-label">Output</div>
            <pre class="tool-pre">{part.content}</pre>
          </>
        )}
        {part.error && (
          <>
            <div class="tool-section-label">Error</div>
            <div class="tool-error">{part.error}</div>
          </>
        )}
      </div>
    </details>
  );
}

function CopyButton({ message }: { message: UiMessage }) {
  const [copied, setCopied] = useState(false);
  const text = messageCopyText(message);
  if (!text) return null;
  return (
    <button
      class="copy-btn"
      title={copied ? "Copied" : "Copy"}
      aria-label={copied ? "Copied" : "Copy message"}
      onClick={() => {
        post({ type: "copyText", text });
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      }}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">
        {copied ? (
          <path d="M3 8.5l3 3 7-7" stroke-linecap="round" stroke-linejoin="round" />
        ) : (
          <>
            <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
            <path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
          </>
        )}
      </svg>
    </button>
  );
}

const MessageView = memo(function MessageView({ message }: { message: UiMessage }) {
  if (message.role === "user") {
    return (
      <div class="message user" id={`msg-${message.id}`}>
        <CopyButton message={message} />
        <div class="user-text">{message.text}</div>
        {message.files && message.files.length > 0 && (
          <div class="file-chips">
            {message.files.map((file, index) => (
              <span class="chip" key={`${file}-${index}`} title={file}>
                {file}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (message.role === "system") {
    return (
      <div class="system-note">
        {message.title ? <strong>{message.title}: </strong> : null}
        {message.text}
      </div>
    );
  }

  const parts = message.parts ?? [];
  const hasVisibleParts = parts.some((part) =>
    part.kind === "tool" ? true : part.text.trim().length > 0,
  );

  return (
    <div class="message assistant" id={`msg-${message.id}`}>
      <div class="assistant-head">
        <span class="assistant-label">OpenCode</span>
        {!message.pending && <CopyButton message={message} />}
      </div>
      {parts.map((part, index) => {
        if (part.kind === "text") {
          if (!part.text) return null;
          return <Markdown key={`text-${index}`} text={part.text} />;
        }
        if (part.kind === "reasoning") {
          if (!part.text) return null;
          return (
            <details class="reasoning" key={`reasoning-${index}`}>
              <summary>Reasoning</summary>
              <div class="reasoning-body">{part.text}</div>
            </details>
          );
        }
        return <ToolCard key={`tool-${part.id || index}`} part={part} />;
      })}
      {message.error && <div class="message-error">{message.error}</div>}
      {message.pending && !hasVisibleParts && (
        <div class="typing" aria-label="OpenCode is thinking">
          <span />
          <span />
          <span />
        </div>
      )}
    </div>
  );
});

// ---- Permission cards --------------------------------------------------------------

function PermissionCardView({ card }: { card: PermissionCard }) {
  return (
    <div class="card">
      <div class="card-title">
        <span class="tag">Permission</span>
        <span>{card.action}</span>
      </div>
      {card.resources.length > 0 && (
        <div class="file-chips">
          {card.resources.map((resource, index) => (
            <span class="chip" key={`${resource}-${index}`} title={resource}>
              {resource}
            </span>
          ))}
        </div>
      )}
      {card.message && <p class="card-desc">{card.message}</p>}
      <div class="card-actions">
        <button
          class="btn danger"
          onClick={() =>
            post({ type: "permissionReply", sessionID: card.sessionID, requestID: card.requestID, decision: "reject" })
          }
        >
          Reject
        </button>
        <button
          class="btn secondary"
          onClick={() =>
            post({ type: "permissionReply", sessionID: card.sessionID, requestID: card.requestID, decision: "always" })
          }
        >
          Always allow
        </button>
        <button
          class="btn primary"
          onClick={() =>
            post({ type: "permissionReply", sessionID: card.sessionID, requestID: card.requestID, decision: "once" })
          }
        >
          Allow once
        </button>
      </div>
    </div>
  );
}

// ---- Forms -------------------------------------------------------------------------

function initialAnswers(fields: FormFieldCard[]): Record<string, FormValue> {
  const answers: Record<string, FormValue> = {};
  for (const field of fields) {
    if (field.default !== undefined) {
      answers[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    } else if (field.type === "boolean") {
      answers[field.key] = false;
    } else if (field.type === "multiselect") {
      answers[field.key] = [];
    } else {
      answers[field.key] = "";
    }
  }
  return answers;
}

function whenMatches(condition: FormWhenCard, answers: Record<string, FormValue>): boolean {
  const equal = String(answers[condition.key] ?? "") === String(condition.value);
  return condition.op === "eq" ? equal : !equal;
}

function fieldVisible(field: FormFieldCard, answers: Record<string, FormValue>): boolean {
  if (!field.when || field.when.length === 0) return true;
  return field.when.every((condition) => whenMatches(condition, answers));
}

function fieldLabel(field: FormFieldCard): string {
  return field.title || field.key;
}

function FormCardView({ card }: { card: FormCard }) {
  const [answers, setAnswers] = useState<Record<string, FormValue>>(() => initialAnswers(card.fields));
  const [error, setError] = useState<string | undefined>(undefined);

  const setAnswer = (key: string, value: FormValue) => {
    setAnswers((previous) => ({ ...previous, [key]: value }));
  };

  const visibleFields = card.fields.filter((field) => fieldVisible(field, answers));

  const submit = () => {
    const payload: Record<string, FormValue> = {};
    for (const field of visibleFields) {
      const raw = answers[field.key];
      const label = fieldLabel(field);

      if (field.type === "boolean") {
        payload[field.key] = raw === true;
        continue;
      }

      if (field.type === "multiselect") {
        const selected = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
        if (selected.length === 0) {
          if (field.required) {
            setError(`"${label}" is required.`);
            return;
          }
          continue;
        }
        payload[field.key] = selected;
        continue;
      }

      if (field.type === "number" || field.type === "integer") {
        const textValue = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
        if (!textValue) {
          if (field.required) {
            setError(`"${label}" is required.`);
            return;
          }
          continue;
        }
        const value = Number(textValue);
        if (!Number.isFinite(value)) {
          setError(`"${label}" must be a number.`);
          return;
        }
        if (field.type === "integer" && !Number.isInteger(value)) {
          setError(`"${label}" must be a whole number.`);
          return;
        }
        if (field.minimum !== undefined && value < field.minimum) {
          setError(`"${label}" must be at least ${field.minimum}.`);
          return;
        }
        if (field.maximum !== undefined && value > field.maximum) {
          setError(`"${label}" must be at most ${field.maximum}.`);
          return;
        }
        payload[field.key] = value;
        continue;
      }

      const textValue = typeof raw === "string" ? raw : raw === undefined ? "" : String(raw);
      if (!textValue.trim()) {
        if (field.required) {
          setError(`"${label}" is required.`);
          return;
        }
        continue;
      }
      payload[field.key] = textValue;
    }
    setError(undefined);
    post({ type: "formReply", sessionID: card.sessionID, formID: card.formID, answer: payload });
  };

  return (
    <div class="card">
      <div class="card-title">
        <span class="tag">Input needed</span>
        <span>{card.title}</span>
      </div>
      {visibleFields.map((field) => {
        const raw = answers[field.key];
        const label = (
          <span class="form-label">
            {fieldLabel(field)}
            {field.required ? <span class="req">*</span> : null}
          </span>
        );
        const description = field.description ? <span class="form-help">{field.description}</span> : null;

        if (field.type === "boolean") {
          return (
            <div class="form-field" key={field.key}>
              <label class="form-check">
                <input
                  type="checkbox"
                  checked={raw === true}
                  onChange={(event) => setAnswer(field.key, event.currentTarget.checked)}
                />
                <span>
                  {label}
                  {description}
                </span>
              </label>
            </div>
          );
        }

        if (field.type === "multiselect") {
          const selected = Array.isArray(raw) ? raw : [];
          const options = field.options ?? [];
          return (
            <div class="form-field" key={field.key}>
              {label}
              {description}
              {options.map((option) => {
                const checked = selected.includes(option.value);
                return (
                  <label class="form-check" key={option.value}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => {
                        const next = event.currentTarget.checked
                          ? [...selected.filter((value) => value !== option.value), option.value]
                          : selected.filter((value) => value !== option.value);
                        setAnswer(field.key, next);
                      }}
                    />
                    <span>
                      {option.label}
                      {option.description ? <span class="form-help">{option.description}</span> : null}
                    </span>
                  </label>
                );
              })}
            </div>
          );
        }

        if (field.type === "number" || field.type === "integer") {
          return (
            <div class="form-field" key={field.key}>
              <label>
                {label}
                <input
                  type="number"
                  step={field.type === "integer" ? 1 : "any"}
                  min={field.minimum}
                  max={field.maximum}
                  placeholder={field.placeholder}
                  value={typeof raw === "number" || typeof raw === "string" ? raw : ""}
                  onInput={(event) => setAnswer(field.key, event.currentTarget.value)}
                />
              </label>
              {description}
            </div>
          );
        }

        if (field.type === "string" && field.options && field.options.length > 0) {
          const value = typeof raw === "string" ? raw : "";
          return (
            <div class="form-field" key={field.key}>
              <label>
                {label}
                <select value={value} onChange={(event) => setAnswer(field.key, event.currentTarget.value)}>
                  <option value="">Choose…</option>
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              {description}
            </div>
          );
        }

        return (
          <div class="form-field" key={field.key}>
            <label>
              {label}
              <input
                type="text"
                placeholder={field.placeholder}
                value={typeof raw === "string" ? raw : raw === undefined ? "" : String(raw)}
                onInput={(event) => setAnswer(field.key, event.currentTarget.value)}
              />
            </label>
            {description}
          </div>
        );
      })}
      {error && <div class="form-error">{error}</div>}
      <div class="card-actions">
        <button
          class="btn secondary"
          onClick={() => post({ type: "formCancel", sessionID: card.sessionID, formID: card.formID })}
        >
          Cancel
        </button>
        <button class="btn primary" onClick={submit}>
          Submit
        </button>
      </div>
    </div>
  );
}

// ---- Composer ----------------------------------------------------------------------

function ModelSearch({
  models,
  selected,
  currentModel,
  onPick,
}: {
  models: ModelChoice[];
  selected?: SessionModel;
  currentModel?: ModelChoice;
  onPick: (model: ModelChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const matches = useMemo(() => filterModels(models, query), [models, query]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const show = () => {
    setQuery("");
    const index = currentModel ? filterModels(models, "").indexOf(currentModel) : 0;
    setActive(Math.max(0, index));
    setOpen(true);
  };
  const pick = (model: ModelChoice | undefined) => {
    if (!model) return;
    setOpen(false);
    onPick(model);
  };

  const label = currentModel?.name ?? selected?.id ?? "Default model";
  let lastProvider: string | undefined;
  return (
    <div class="model-search" ref={rootRef}>
      <button
        class="model-select"
        title={currentModel ? `${currentModel.providerName || currentModel.providerID} / ${currentModel.name}` : "Model"}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <span class="model-label">{label}</span>
        <span class="model-caret">▾</span>
      </button>
      {open && (
        <div class="model-popover">
          <input
            class="model-filter"
            type="text"
            placeholder="Search models…"
            aria-label="Search models"
            role="combobox"
            aria-controls="model-list"
            aria-activedescendant={matches[active] ? `model-option-${active}` : undefined}
            autoFocus
            value={query}
            onInput={(event) => {
              setQuery(event.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((index) => Math.min(index + 1, matches.length - 1));
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive((index) => Math.max(index - 1, 0));
              } else if (event.key === "Enter") {
                event.preventDefault();
                pick(matches[active]);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setOpen(false);
              }
            }}
          />
          <div class="model-list" id="model-list" role="listbox" ref={listRef}>
            {matches.length === 0 && <div class="model-empty">No models match “{query}”</div>}
            {matches.map((model, index) => {
              const provider = model.providerName || model.providerID;
              const header = provider !== lastProvider ? provider : undefined;
              lastProvider = provider;
              const isSelected = selected?.providerID === model.providerID && selected?.id === model.id;
              return (
                <Fragment key={`${model.providerID}/${model.id}`}>
                  {header && <div class="model-group">{header}</div>}
                  <div
                    id={`model-option-${index}`}
                    data-index={index}
                    role="option"
                    aria-selected={isSelected}
                    class={`model-option${index === active ? " active" : ""}${isSelected ? " selected" : ""}`}
                    onMouseEnter={() => setActive(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pick(model)}
                  >
                    {model.name}
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

const ModelPicker = memo(function ModelPicker({
  models,
  selected,
}: {
  models: ModelChoice[];
  selected?: SessionModel;
}) {
  const currentModel = selected ? models.find((m) => m.providerID === selected.providerID && m.id === selected.id) : undefined;
  const variants = currentModel?.variants ?? [];

  const onModelChange = (model: ModelChoice) => {
    post({ type: "switchModel", providerID: model.providerID, id: model.id });
  };

  const onVariantChange = (variant: string) => {
    if (!selected) return;
    post({
      type: "switchModel",
      providerID: selected.providerID,
      id: selected.id,
      ...(variant ? { variant } : {}),
    });
  };

  return (
    <>
      <ModelSearch models={models} selected={selected} currentModel={currentModel} onPick={onModelChange} />
      {selected && variants.length > 0 && (
        <select
          class="variant"
          title="Model variant"
          value={selected.variant ?? ""}
          onChange={(event) => onVariantChange(event.currentTarget.value)}
        >
          <option value="">default</option>
          {variants.map((variant) => (
            <option key={variant} value={variant}>
              {variant}
            </option>
          ))}
        </select>
      )}
    </>
  );
});

const AgentPicker = memo(function AgentPicker({
  agents,
  selected,
}: {
  agents: AgentChoice[];
  selected?: string;
}) {
  const known = selected ? agents.some((agent) => agent.id === selected) : false;
  return (
    <select
      class="agent-select"
      title="Agent"
      value={selected ?? ""}
      onChange={(event) => {
        const value = event.currentTarget.value;
        if (value) post({ type: "switchAgent", agent: value });
      }}
    >
      {!selected && <option value="">Default agent</option>}
      {selected && !known && <option value={selected}>{selected}</option>}
      {agents.map((agent) => (
        <option key={agent.id} value={agent.id} title={agent.description}>
          {agent.name || agent.id}
        </option>
      ))}
    </select>
  );
});

function Composer({ state }: { state: ChatState }) {
  const [draft, setDraft] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    const onInsert = (event: Event) => {
      const text = (event as CustomEvent<string>).detail ?? "";
      if (!text) return;
      const textarea = textareaRef.current;
      const start = textarea?.selectionStart ?? null;
      const end = textarea?.selectionEnd ?? null;
      setDraft((previous) => {
        if (start === null || end === null) return previous + text;
        return previous.slice(0, start) + text + previous.slice(end);
      });
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        const position = start === null || end === null ? node.value.length : start + text.length;
        node.setSelectionRange(position, position);
        setCaret(position);
      });
    };
    window.addEventListener("opencode-insert", onInsert);
    return () => window.removeEventListener("opencode-insert", onInsert);
  }, []);

  // Voice input: the host streams the whole transcript so far; we keep it in one span of the
  // draft and replace that span on every update. If the user edits the span, we stop touching it.
  const [voice, setVoice] = useState<{ phase: VoiceMessage["phase"]; elapsed: number }>({ phase: "idle", elapsed: 0 });
  const voiceSpan = useRef<{ start: number; inserted: string; frozen: boolean } | null>(null);
  useEffect(() => {
    const onVoice = (event: Event) => {
      const update = (event as CustomEvent<VoiceMessage>).detail;
      setVoice({ phase: update.phase, elapsed: update.elapsed });
      if (update.phase === "starting") {
        const node = textareaRef.current;
        voiceSpan.current = { start: node?.selectionEnd ?? node?.value.length ?? 0, inserted: "", frozen: false };
        return;
      }
      const span = voiceSpan.current;
      if (span && !span.frozen && update.text) {
        setDraft((previous) => {
          if (previous.slice(span.start, span.start + span.inserted.length) !== span.inserted) {
            span.frozen = true;
            return previous;
          }
          const before = previous.slice(0, span.start);
          const separator = before && !/\s$/.test(before) ? " " : "";
          const next = separator + update.text;
          const result = before + next + previous.slice(span.start + span.inserted.length);
          span.inserted = next;
          return result;
        });
      }
      if (update.phase === "idle" && span) {
        voiceSpan.current = null;
        requestAnimationFrame(() => {
          const node = textareaRef.current;
          if (!node) return;
          node.focus();
          const position = span.start + span.inserted.length;
          node.setSelectionRange(position, position);
        });
      }
    };
    window.addEventListener("opencode-voice", onVoice);
    return () => window.removeEventListener("opencode-voice", onVoice);
  }, []);
  const voiceActive = voice.phase === "starting" || voice.phase === "recording";
  const voiceLabel =
    voice.phase === "recording"
      ? `● Stop ${Math.floor(voice.elapsed / 60)}:${String(voice.elapsed % 60).padStart(2, "0")}`
      : voice.phase === "starting"
        ? "● Starting…"
        : voice.phase === "stopping"
          ? "Transcribing…"
          : (
            <svg class="mic-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true">
              <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
              <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" />
            </svg>
          );

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    post({ type: "send", text });
    setDraft("");
  };

  // ---- `/` command and `@` file menus ----
  const [caret, setCaret] = useState(0);
  const [menuIndex, setMenuIndex] = useState(0);
  const [dismissed, setDismissed] = useState<string | undefined>();
  const [files, setFiles] = useState<string[]>([]);
  const fileRequest = useRef(0);
  const found = findSuggestion(draft, caret);
  const menuKey = found ? `${found.mode}:${found.start}` : undefined;
  const suggestion = found && menuKey !== dismissed ? found : undefined;
  const commandItems = suggestion?.mode === "command" ? filterCommands([...BUILTIN_COMMANDS, ...state.commands], suggestion.query).slice(0, 50) : [];
  const menuItems: Array<{ label: string; detail?: string; value: string }> =
    suggestion?.mode === "command"
      ? commandItems.map((command) => ({
          label: `/${command.name}`,
          detail: `${command.aliases?.length ? `${command.aliases.map((alias) => `/${alias}`).join(" ")} · ` : ""}${command.description ?? ""}`,
          value: command.name,
        }))
      : suggestion?.mode === "file"
        ? files.map((file) => ({ label: file.slice(file.lastIndexOf("/") + 1), detail: file, value: file }))
        : [];
  const activeIndex = Math.min(menuIndex, Math.max(0, menuItems.length - 1));
  const fileQuery = suggestion?.mode === "file" ? suggestion.query : undefined;

  useEffect(() => setMenuIndex(0), [suggestion?.mode, suggestion?.query]);
  useEffect(() => {
    if (fileQuery === undefined) return;
    const requestID = ++fileRequest.current;
    const timer = setTimeout(() => post({ type: "searchFiles", requestID, query: fileQuery }), 80);
    return () => clearTimeout(timer);
  }, [fileQuery]);
  useEffect(() => {
    const onFiles = (event: Event) => {
      const detail = (event as CustomEvent<{ requestID: number; files: string[] }>).detail;
      if (detail.requestID === fileRequest.current) setFiles(detail.files);
    };
    window.addEventListener("opencode-files", onFiles);
    return () => window.removeEventListener("opencode-files", onFiles);
  }, []);

  const syncCaret = () => setCaret(textareaRef.current?.selectionStart ?? 0);
  const accept = (index: number) => {
    const item = menuItems[index];
    if (!suggestion || !item) return;
    const builtin = suggestion.mode === "command" ? BUILTIN_COMMANDS.find((command) => command.name === item.value) : undefined;
    if (builtin && !builtin.arguments) {
      // Built-ins run right away instead of being sent to the model.
      post({ type: "runBuiltin", name: item.value });
      setDraft(draft.slice(caret).trimStart());
      setCaret(0);
      return;
    }
    const insert = suggestion.mode === "command" ? `/${item.value} ` : `@${item.value} `;
    if (suggestion.mode === "file") post({ type: "mentionFile", path: item.value });
    const next = draft.slice(0, suggestion.start) + insert + draft.slice(caret);
    const position = suggestion.start + insert.length;
    setDraft(next);
    setCaret(position);
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      node.focus();
      node.setSelectionRange(position, position);
    });
  };

  return (
    <div class="composer">
      <div class="controls-row">
        <ModelPicker models={state.models} selected={state.selectedModel} />
      </div>
      {(state.attachments.length > 0 || state.editorContext) && (
        <div class="attachments">
          {state.editorContext && (
            <button
              class={`chip editor-context${state.editorContextEnabled ? "" : " off"}`}
              title={
                state.editorContextEnabled
                  ? `Sent with your message: you are on ${state.editorContext.file}${state.editorContext.selectedLines ? ` with ${state.editorContext.selectedLines} line(s) selected` : ""}. Click to leave it out.`
                  : "Not sent. Click to include the current file and selection."
              }
              aria-pressed={state.editorContextEnabled}
              onClick={() => post({ type: "toggleEditorContext" })}
            >
              {state.editorContext.selectedLines ? "⌶" : "◫"} {state.editorContext.label}
            </button>
          )}
          {state.attachments.map((attachment) => (
            <span class="chip" key={attachment.path} title={attachment.path}>
              {attachment.name}
              <button
                class="chip-remove"
                title="Remove attachment"
                aria-label={`Remove ${attachment.name}`}
                onClick={() => post({ type: "removeAttachment", path: attachment.path })}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={draft}
        placeholder={
          state.connection.status === "connected"
            ? "Ask OpenCode to build, explain, or fix something…"
            : "Waiting for OpenCode to connect…"
        }
        aria-label="Message OpenCode"
        aria-autocomplete="list"
        aria-expanded={!!suggestion}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          setCaret(event.currentTarget.selectionStart ?? 0);
        }}
        onClick={syncCaret}
        onKeyUp={(event) => {
          if (event.key.startsWith("Arrow") && !suggestion) syncCaret();
          else if (event.key === "Home" || event.key === "End") syncCaret();
        }}
        onKeyDown={(event) => {
          if (event.isComposing) return;
          if (suggestion) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (!menuItems.length) return;
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              setMenuIndex((activeIndex + step + menuItems.length) % menuItems.length);
              return;
            }
            if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
              if (menuItems.length) {
                event.preventDefault();
                accept(activeIndex);
                return;
              }
              if (event.key === "Tab") return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setDismissed(menuKey);
              return;
            }
          }
          if (event.key === "Escape" && state.busy) {
            event.preventDefault();
            post({ type: "stop" });
            return;
          }
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            send();
          }
        }}
      />
      {suggestion && (
        <div class="suggest-popover" role="listbox" aria-label={suggestion.mode === "command" ? "Commands" : "Files"}>
          <div class="suggest-title">{suggestion.mode === "command" ? "Commands" : "Add a file as context"}</div>
          {menuItems.length === 0 && (
            <div class="model-empty">
              {suggestion.mode === "command" ? `No commands match “${suggestion.query}”.` : suggestion.query ? `No files match “${suggestion.query}”.` : "Searching files…"}
            </div>
          )}
          <div class="model-list">
            {menuItems.map((item, index) => (
              <div
                key={item.value}
                role="option"
                aria-selected={index === activeIndex}
                class={`suggest-option${index === activeIndex ? " active" : ""}`}
                ref={(node) => {
                  if (node && index === activeIndex) node.scrollIntoView({ block: "nearest" });
                }}
                onMouseEnter={() => setMenuIndex(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  accept(index);
                }}
              >
                <span class="suggest-label">{item.label}</span>
                {item.detail && <span class="suggest-detail">{item.detail}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
      <div class="composer-footer">
        <div class="left">
          <button
            class="btn secondary"
            title="Attach files"
            aria-label="Attach files"
            onClick={() => post({ type: "pickAttachments" })}
          >
            <svg class="mic-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
              <path d="M8 2.5v11M2.5 8h11" />
            </svg>
          </button>
          <button
            class={`btn ${voiceActive ? "danger" : "secondary"}`}
            title={voiceActive ? "Stop recording" : "Voice input (Cmd+Alt+V)"}
            aria-label={voiceActive ? "Stop voice recording" : "Start voice recording"}
            aria-pressed={voiceActive}
            disabled={voice.phase === "stopping"}
            onClick={() => post({ type: "voiceToggle" })}
          >
            {voiceLabel}
          </button>
          <span class="hint" title="/ for commands · @ to add a file as context · Shift+Enter for a new line · Esc to stop a reply">
            {state.busy ? "Esc to stop" : "/ for commands · @ for context · Shift+Enter for newline"}
          </span>
        </div>
        <div class="right">
          {state.busy && (
            <button class="btn stop-btn" title="Stop generation" onClick={() => post({ type: "stop" })}>
              Stop
            </button>
          )}
          <button class="btn primary" title="Send (Enter)" aria-label="Send" disabled={!draft.trim()} onClick={send}>
            <svg class="mic-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 13.5v-11M3.5 7 8 2.5 12.5 7" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}

// ---- App ---------------------------------------------------------------------------

function EmptyState({ state }: { state: ChatState }) {
  return (
    <div class="empty-state">
      <h2>Chat with OpenCode</h2>
      <p>
        Chats are stored by your local OpenCode service, so you can close tabs and pick them up again from History.
      </p>
      <ul>
        <li>Type a request below and press <kbd>Enter</kbd> to send.</li>
        <li>Attach files with <strong>Attach</strong>, or add the current editor selection with the command palette.</li>
        <li>Pick a model, variant, and agent above the composer.</li>
        {state.connection.status !== "connected" && <li>Waiting for the OpenCode CLI to start or reconnect…</li>}
      </ul>
    </div>
  );
}

function App() {
  const [state, setState] = useState<ChatState | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const lastSession = useRef<string | undefined>(undefined);
  const [showInherited, setShowInherited] = useState(false);
  useEffect(() => setShowInherited(false), [state?.activeSessionID]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const message = event.data as HostToWebviewMessage | undefined;
      if (!message || typeof message !== "object") return;
      if (message.type === "state") {
        setState(message.state);
      } else if (message.type === "voice") {
        window.dispatchEvent(new CustomEvent("opencode-voice", { detail: message }));
      } else if (message.type === "scrollTo") {
        document.getElementById(`msg-${message.messageID}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
      } else if (message.type === "fileResults") {
        window.dispatchEvent(new CustomEvent("opencode-files", { detail: message }));
      } else if (message.type === "insertText" && typeof message.text === "string") {
        window.dispatchEvent(new CustomEvent("opencode-insert", { detail: message.text }));
      }
    };
    window.addEventListener("message", onMessage);
    post({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const activeID = state?.activeSessionID;
  const messages = state?.messages;

  useEffect(() => {
    if (lastSession.current !== activeID) {
      lastSession.current = activeID;
      stickToBottom.current = true;
      const container = scrollRef.current;
      if (container) container.scrollTop = container.scrollHeight;
      return;
    }
    const container = scrollRef.current;
    if (container && stickToBottom.current) container.scrollTop = container.scrollHeight;
  }, [activeID, messages]);

  if (!state) {
    return (
      <div class="app">
        <div class="empty-state">
          <p>Loading OpenCode Chat…</p>
        </div>
      </div>
    );
  }

  const connection = state.connection;
  const sideThread = state.sessions.find((tab) => tab.id === state.activeSessionID)?.sideThread;
  const revertAt = state.revertMessageID ? state.messages.findIndex((message) => message.id === state.revertMessageID) : -1;
  const shownMessages = revertAt >= 0 ? state.messages.slice(0, revertAt) : state.messages;
  const undone = revertAt >= 0 ? state.messages.length - revertAt : 0;
  const thread = splitSideThread(shownMessages, sideThread);
  const parentTitle = sideThread
    ? state.sessions.find((tab) => tab.id === sideThread.parentID)?.title ||
      state.recentSessions.find((item) => item.id === sideThread.parentID)?.title ||
      "the main thread"
    : "";
  const statusLabel =
    connection.status === "connected"
      ? connection.version
        ? `CLI v${connection.version}`
        : "connected"
      : connection.status === "connecting"
        ? "connecting…"
        : connection.status === "error"
          ? "connection error"
          : "offline";

  const onMessagesClick = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    const anchor = target && typeof target.closest === "function" ? (target.closest("a") as HTMLAnchorElement | null) : null;
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    const parsed = parseHref(href);
    event.preventDefault();
    event.stopPropagation();
    if (!parsed) return;
    if ("external" in parsed) post({ type: "openLink", url: parsed.external });
    else post({ type: "openFile", path: parsed.file, ...(parsed.line ? { line: parsed.line } : {}) });
  };

  return (
    <div class="app">
      <header>
        <div class="title-row">
          <span class="brand">OpenCode</span>
          <ConnectionDot status={connection.status} />
          <span class="conn-label" title={connection.error || connection.directory}>
            {statusLabel}
          </span>
          <button
            class="icon-btn"
            title="Reconnect"
            aria-label="Reconnect"
            onClick={() => post({ type: "reconnect" })}
          >
            ↻
          </button>
        </div>
        {connection.directory && (
          <div class="directory" title={connection.directory}>
            {connection.directory}
          </div>
        )}
        <div class="tabs-row">
          <div class="tabs" role="tablist" aria-label="Open chats">
            {state.sessions.map((tab) => {
              const active = tab.id === state.activeSessionID;
              return (
                <div class={`tab${active ? " active" : ""}`} key={tab.id}>
                  {tab.busy && <span class="spinner-dot" title="Working" />}
                  <button
                    class="tab-label"
                    role="tab"
                    aria-selected={active}
                    title={tab.sideThread ? `Side thread of “${tab.title || "Untitled chat"}”` : tab.title || "Untitled chat"}
                    onClick={() => post({ type: "selectSession", sessionID: tab.id })}
                  >
                    {tab.sideThread ? "↳ " : ""}
                    {tab.title || "Untitled chat"}
                  </button>
                  <button
                    class="tab-close"
                    title="Close tab"
                    aria-label="Close tab"
                    onClick={() => post({ type: "closeTab", sessionID: tab.id })}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          <div class="tabs-actions">
            <button class="icon-btn" title="New chat" aria-label="New chat" onClick={() => post({ type: "newSession" })}>
              ＋
            </button>
            <button
              class="icon-btn"
              title="Side thread: ask about this chat without adding to it"
              aria-label="Start a side thread"
              disabled={!state.activeSessionID || state.messages.length === 0}
              onClick={() => post({ type: "openSideThread" })}
            >
              ⑂
            </button>
            <button
              class="icon-btn"
              title="Recent sessions"
              aria-label="Recent sessions"
              aria-expanded={showHistory}
              onClick={() => {
                setShowHistory((value) => !value);
                post({ type: "refreshSessions" });
              }}
            >
              ☰
            </button>
          </div>
        </div>
        {showHistory && <HistoryPanel state={state} onClose={() => setShowHistory(false)} />}
      </header>

      {connection.status === "connecting" && (
        <div class="banner info">
          <span>Starting OpenCode service and connecting…</span>
        </div>
      )}
      {connection.status !== "connected" && connection.error && (
        <div class="banner error">
          <span>{connection.error}</span>
          <button onClick={() => post({ type: "reconnect" })}>Reconnect</button>
        </div>
      )}
      {state.error && (
        <div class="banner error">
          <span>{state.error}</span>
        </div>
      )}

      <div class="main">
        <div
          class="messages"
          ref={scrollRef}
          onClick={onMessagesClick}
          onScroll={(event) => {
            const container = event.currentTarget;
            stickToBottom.current = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
          }}
        >
          {state.activeSessionID && state.messages.length === 0 && !state.busy && (
            <div class="system-note">No messages in this chat yet.</div>
          )}
          {(!state.activeSessionID || state.messages.length === 0) && !state.busy && <EmptyState state={state} />}
          {sideThread && (
            <div class="side-thread-banner">
              <span>
                ↳ Side thread of <strong>{parentTitle}</strong>. It sees that whole chat; nothing here is added to it.
              </span>
              <span class="side-thread-actions">
                {thread.inherited.length > 0 && (
                  <button class="btn link" onClick={() => setShowInherited((value) => !value)}>
                    {showInherited ? "Hide" : "Show"} {thread.inherited.length} earlier message{thread.inherited.length === 1 ? "" : "s"}
                  </button>
                )}
                <button class="btn link" onClick={() => post({ type: "selectSession", sessionID: sideThread.parentID })}>
                  Back to main thread
                </button>
              </span>
            </div>
          )}
          {sideThread && showInherited && (
            <div class="side-thread-inherited">
              {thread.inherited.map((message) => (
                <MessageView key={message.id} message={message} />
              ))}
            </div>
          )}
          {sideThread && thread.own.length === 0 && !state.busy && (
            <div class="system-note">Ask a side question about this chat. The main thread stays as it is.</div>
          )}
          {thread.own.map((message) => (
            <MessageView key={message.id} message={message} />
          ))}
          {undone > 0 && (
            <div class="system-note undo-note">
              {undone} message{undone === 1 ? "" : "s"} undone. Your next message replaces them, or{" "}
              <button class="btn link" onClick={() => post({ type: "runBuiltin", name: "redo" })}>
                redo
              </button>
              .
            </div>
          )}
          {state.busy && (
            <div class="working">
              <span class="tool-status running" aria-hidden="true" />
              <span>{state.statusText ?? "Working…"}</span>
            </div>
          )}
        </div>

        <div class="pending-cards">
          {state.permissions.map((card) => (
            <PermissionCardView key={card.requestID} card={card} />
          ))}
          {state.forms.map((card) => (
            <FormCardView key={card.formID} card={card} />
          ))}
        </div>

        <Composer key={state.activeSessionID ?? "new-chat"} state={state} />
      </div>
    </div>
  );
}

const container = document.getElementById("root");
if (container) render(<App />, container);
