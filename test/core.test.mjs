import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

let core;
let dir;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opencode-core-test-"));
  const outfile = path.join(dir, "core.mjs");
  await build({
    entryPoints: ["src/core.ts"],
    bundle: true,
    format: "esm",
    platform: "node",
    outfile,
    logLevel: "silent",
  });
  core = await import(pathToFileURL(outfile).href);
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("mapServerMessage maps user and assistant records", () => {
  const user = core.mapServerMessage({
    id: "msg_u",
    type: "user",
    text: "hello",
    time: { created: 10 },
    files: [{ name: "a.ts", uri: "file:///a.ts" }, { uri: "file:///b.ts" }, "plain"],
  });
  assert.deepEqual(user, {
    id: "msg_u",
    role: "user",
    text: "hello",
    time: 10,
    files: ["a.ts", "file:///b.ts", "plain"],
  });

  const assistant = core.mapServerMessage({
    id: "msg_a",
    type: "assistant",
    time: { created: 20 },
    content: [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "hello" },
      { type: "text", text: " world" },
      {
        type: "tool",
        id: "t1",
        name: "read",
        state: {
          status: "completed",
          input: { filePath: "src/a.ts" },
          content: [{ type: "text", text: "line 1" }],
        },
      },
      {
        type: "tool",
        id: "t2",
        name: "bash",
        state: { status: "error", input: { command: "false" }, error: { message: "exit 1" } },
      },
    ],
  });
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.pending, true);
  assert.deepEqual(assistant.parts[0], { kind: "reasoning", text: "thinking" });
  assert.deepEqual(assistant.parts[1], { kind: "text", text: "hello world" });
  assert.deepEqual(assistant.parts[2], {
    kind: "tool",
    id: "t1",
    name: "read",
    status: "completed",
    input: { filePath: "src/a.ts" },
    content: "line 1",
  });
  assert.deepEqual(assistant.parts[3], {
    kind: "tool",
    id: "t2",
    name: "bash",
    status: "error",
    input: { command: "false" },
    error: "exit 1",
  });

  const done = core.mapServerMessage({
    id: "msg_done",
    type: "assistant",
    time: { created: 1, completed: 2 },
    content: [],
    error: { message: "boom" },
  });
  assert.equal(done.pending, false);
  assert.equal(done.error, "boom");

  for (const ignored of [
    { id: "m1", type: "idle", outcome: "succeeded", time: { created: 1 } },
    { id: "m2", type: "agent-switched", agent: "build", time: { created: 1 } },
    { id: "m3", type: "model-switched", model: { providerID: "p", id: "m" }, time: { created: 1 } },
    { type: "user", text: "no id" },
    null,
  ]) {
    assert.equal(core.mapServerMessage(ignored), undefined);
  }

  const system = core.mapServerMessage({ id: "m4", type: "system", text: "note", time: { created: 3 } });
  assert.deepEqual(system, { id: "m4", role: "system", text: "note", time: 3 });
});

test("applySessionEvent streams text, reasoning, and tools", () => {
  const sessionID = "ses_1";
  const base = [];
  const ev = (type, data) => ({ type, data: { sessionID, ...data } });

  let messages = core.applySessionEvent(base, ev("session.step.started", { assistantMessageID: "a1" }), sessionID);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].pending, true);

  messages = core.applySessionEvent(messages, ev("session.reasoning.delta", { assistantMessageID: "a1", delta: "think " }), sessionID);
  messages = core.applySessionEvent(messages, ev("session.reasoning.delta", { assistantMessageID: "a1", delta: "more" }), sessionID);
  messages = core.applySessionEvent(messages, ev("session.text.delta", { assistantMessageID: "a1", delta: "Hel" }), sessionID);
  messages = core.applySessionEvent(messages, ev("session.text.delta", { assistantMessageID: "a1", delta: "lo" }), sessionID);
  assert.deepEqual(messages[0].parts, [
    { kind: "reasoning", text: "think more" },
    { kind: "text", text: "Hello" },
  ]);

  messages = core.applySessionEvent(messages, ev("session.text.ended", { assistantMessageID: "a1", text: "Final" }), sessionID);
  assert.deepEqual(messages[0].parts[1], { kind: "text", text: "Final" });

  messages = core.applySessionEvent(messages, ev("session.tool.input.started", { assistantMessageID: "a1", id: "t1", name: "read" }), sessionID);
  messages = core.applySessionEvent(messages, ev("session.tool.input.delta", { assistantMessageID: "a1", id: "t1", delta: '{"filePath":' }), sessionID);
  messages = core.applySessionEvent(messages, ev("session.tool.input.delta", { assistantMessageID: "a1", id: "t1", delta: '"a.ts"}' }), sessionID);
  let tool = messages[0].parts.at(-1);
  assert.equal(tool.name, "read");
  assert.equal(tool.status, "streaming");
  assert.equal(tool.inputText, '{"filePath":"a.ts"}');

  messages = core.applySessionEvent(messages, ev("session.tool.input.ended", { assistantMessageID: "a1", id: "t1", text: '{"filePath":"a.ts"}' }), sessionID);
  tool = messages[0].parts.at(-1);
  assert.deepEqual(tool.input, { filePath: "a.ts" });
  assert.equal(tool.inputText, undefined);

  messages = core.applySessionEvent(messages, ev("session.tool.called", { assistantMessageID: "a1", id: "t1", input: { filePath: "a.ts" }, executed: false }), sessionID);
  tool = messages[0].parts.at(-1);
  assert.equal(tool.status, "running");
  assert.equal(tool.name, "read");

  messages = core.applySessionEvent(messages, ev("session.tool.success", { assistantMessageID: "a1", id: "t1", content: [{ type: "text", text: "ok" }, { type: "file", uri: "file:///x.png", name: "x.png" }], executed: true }), sessionID);
  tool = messages[0].parts.at(-1);
  assert.equal(tool.status, "completed");
  assert.equal(tool.content, "ok\n[file] x.png");

  messages = core.applySessionEvent(messages, ev("session.text.delta", { assistantMessageID: "a1", delta: "after tool" }), sessionID);
  assert.deepEqual(messages[0].parts.at(-1), { kind: "text", text: "after tool" });

  messages = core.applySessionEvent(messages, ev("session.tool.failed", { assistantMessageID: "a1", id: "t2", error: { message: "failed hard" }, executed: true }), sessionID);
  tool = messages[0].parts.at(-1);
  assert.equal(tool.id, "t2");
  assert.equal(tool.status, "error");
  assert.equal(tool.error, "failed hard");

  messages = core.applySessionEvent(messages, ev("session.step.ended", { assistantMessageID: "a1" }), sessionID);
  assert.equal(messages[0].pending, false);

  // Events from other sessions and unknown events leave the array untouched.
  const wrongTarget = core.applySessionEvent(messages, ev("session.text.delta", { assistantMessageID: "a1", delta: "other" }), "other");
  assert.equal(wrongTarget, messages);
  const otherSession = core.applySessionEvent(
    messages,
    { type: "session.text.delta", data: { sessionID: "ses_other", assistantMessageID: "a1", delta: "x" } },
    sessionID,
  );
  assert.equal(otherSession, messages);
  assert.equal(core.applySessionEvent(messages, { type: "session.future.thing", data: { sessionID } }, sessionID), messages);
  assert.equal(core.applySessionEvent(messages, null, sessionID), messages);
});

test("buildFormCards drops hidden/external fields and keeps conditions/options", () => {
  const cards = core.buildFormCards([
    {
      id: "form_1",
      sessionID: "ses_1",
      title: "Configure",
      fields: [
        { key: "mode", type: "string", title: "Mode", required: true, default: "fast", options: [{ value: "fast", label: "Fast" }] },
        { key: "secret", type: "string", hidden: true },
        { key: "external", type: "external", url: "https://example.com" },
        { key: "count", type: "integer", minimum: 1, maximum: 5, default: 2 },
        { key: "enabled", type: "boolean", default: true },
        { key: "extra", type: "string", when: [{ key: "mode", op: "eq", value: "fast" }], placeholder: "say more" },
        { key: "tags", type: "multiselect", options: [{ value: "a", label: "A" }], default: ["a"] },
      ],
    },
    { id: "form_empty", sessionID: "ses_1", title: "Empty", fields: [{ key: "x", type: "string", hidden: true }] },
    { id: "form_bad" },
  ]);
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0], {
    formID: "form_1",
    sessionID: "ses_1",
    title: "Configure",
    fields: [
      {
        key: "mode",
        type: "string",
        title: "Mode",
        required: true,
        default: "fast",
        options: [{ value: "fast", label: "Fast" }],
      },
      { key: "count", type: "integer", minimum: 1, maximum: 5, default: 2 },
      { key: "enabled", type: "boolean", default: true },
      {
        key: "extra",
        type: "string",
        placeholder: "say more",
        when: [{ key: "mode", op: "eq", value: "fast" }],
      },
      {
        key: "tags",
        type: "multiselect",
        default: ["a"],
        options: [{ value: "a", label: "A" }],
      },
    ],
  });
  assert.deepEqual(core.buildFormCards("nope"), []);
});

test("truncateTitle flattens whitespace and clips", () => {
  assert.equal(core.truncateTitle("  hello   world \n next  "), "hello world next");
  assert.equal(core.truncateTitle("   "), "New chat");
  const long = core.truncateTitle("x".repeat(100), 10);
  assert.equal(long.length, 10);
  assert.equal(long.at(-1), "…");
});

test("patchToBeforeAfter reconstructs both sides of a unified diff", () => {
  const patch = [
    "--- a/file.ts",
    "+++ b/file.ts",
    "@@ -1,3 +1,3 @@",
    " line1",
    "-old",
    "+new",
    " line3",
  ].join("\n");
  const { before, after } = core.patchToBeforeAfter(patch);
  assert.equal(before, "line1\nold\nline3\n");
  assert.equal(after, "line1\nnew\nline3\n");

  const fallback = core.patchToBeforeAfter("raw patch text");
  assert.deepEqual(fallback, { before: "", after: "raw patch text" });
});

test("errorText extracts messages from structured errors", () => {
  assert.equal(core.errorText(new Error("plain")), "plain");
  assert.equal(core.errorText("str"), "str");
  assert.equal(core.errorText({ message: "obj" }), "obj");
  assert.equal(core.errorText({ data: { message: "nested" } }), "nested");
  assert.equal(core.errorText(undefined), "");
});

test("editor context: label, prompt block, and stripping it back out of history", () => {
  const file = { file: "src/a.ts", languageId: "typescript" };
  assert.equal(core.editorContextLabel(file), "src/a.ts");
  assert.equal(core.editorContextLabel({ ...file, startLine: 3, endLine: 3 }), "src/a.ts:3");
  const selected = { ...file, startLine: 3, endLine: 9, selectedText: "const x = 1;" };
  assert.equal(core.editorContextLabel(selected), "src/a.ts:3-9");

  const block = core.formatEditorContext(selected);
  assert.match(block, /viewing src\/a\.ts/);
  assert.match(block, /selected lines 3-9:\n```typescript\nconst x = 1;\n```/);
  assert.doesNotMatch(core.formatEditorContext(file), /selected/);

  const sent = `fix this\n\n${block}`;
  assert.equal(core.stripEditorContext(sent), "fix this");
  const mapped = core.mapServerMessage({ id: "m1", type: "user", text: sent });
  assert.equal(mapped.text, "fix this");
  assert.deepEqual(mapped.files, ["src/a.ts:3-9"]);
  assert.equal(core.editorContextLabelFromText(`hi\n\n${core.formatEditorContext(file)}`), "src/a.ts");
  assert.equal(core.editorContextLabelFromText(`hi\n\n${core.formatEditorContext({ ...file, startLine: 4, endLine: 4, selectedText: "y" })}`), "src/a.ts:4");
  assert.equal(core.stripEditorContext("no context here"), "no context here");

  const huge = core.formatEditorContext({ ...selected, selectedText: "x".repeat(25000) });
  assert.match(huge, /truncated to 20000 characters/);
});

test("filterModels matches every word and keeps providers grouped", () => {
  const models = [
    { providerID: "anthropic", providerName: "Anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    { providerID: "opencode", providerName: "OpenCode Zen", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { providerID: "anthropic", providerName: "Anthropic", id: "claude-opus", name: "Claude Opus" },
  ];
  const ids = (list) => list.map((model) => model.id);
  assert.deepEqual(ids(core.filterModels(models, "")), ["claude-sonnet", "claude-opus", "deepseek-v4.1-flash"]);
  assert.deepEqual(ids(core.filterModels(models, "OPUS")), ["claude-opus"]);
  assert.deepEqual(ids(core.filterModels(models, "zen flash")), ["deepseek-v4.1-flash"]);
  assert.deepEqual(ids(core.filterModels(models, "anthropic claude")), ["claude-sonnet", "claude-opus"]);
  assert.deepEqual(ids(core.filterModels(models, "gpt")), []);
});

test("splitSideThread hides the history a side thread copied from its main thread", () => {
  const messages = [{ id: "a", time: 100 }, { id: "b", time: 200 }, { id: "c", time: 900 }, { id: "local" }];
  const ids = (list) => list.map((message) => message.id);
  const split = core.splitSideThread(messages, { parentID: "p", createdAt: 500 });
  assert.deepEqual(ids(split.inherited), ["a", "b"]);
  assert.deepEqual(ids(split.own), ["c", "local"]);
  assert.deepEqual(ids(core.splitSideThread(messages, undefined).own), ["a", "b", "c", "local"]);
  assert.equal(core.mapServerMessage({ id: "n", type: "synthetic", text: "<fork-notice>\nThis conversation is a fork" }), undefined);
});

test("messageCopyText copies the user's words or the model's answer without reasoning or tools", () => {
  assert.equal(core.messageCopyText({ id: "u", role: "user", text: "hi there" }), "hi there");
  const answer = {
    id: "a",
    role: "assistant",
    parts: [
      { kind: "reasoning", text: "thinking" },
      { kind: "text", text: "First **bold**\n" },
      { kind: "tool", id: "t", tool: "read", status: "completed" },
      { kind: "text", text: "  " },
      { kind: "text", text: "Second" },
    ],
  };
  assert.equal(core.messageCopyText(answer), "First **bold**\n\nSecond");
});

test("findSuggestion opens the / menu at the start and the @ menu after a space", () => {
  assert.deepEqual(core.findSuggestion("/rev", 4), { mode: "command", query: "rev", start: 0 });
  assert.equal(core.findSuggestion("/review now", 11), undefined);
  assert.equal(core.findSuggestion("see /rev", 8), undefined);
  assert.deepEqual(core.findSuggestion("look at @src/vo", 15), { mode: "file", query: "src/vo", start: 8 });
  assert.deepEqual(core.findSuggestion("@", 1), { mode: "file", query: "", start: 0 });
  assert.equal(core.findSuggestion("mail me@x.com", 13), undefined);
});

test("filterCommands and rankFiles put the closest matches first", () => {
  const commands = [{ name: "init" }, { name: "caveman-review" }, { name: "review" }, { name: "goal", description: "keep reviewing" }];
  assert.deepEqual(core.filterCommands(commands, "rev").map((c) => c.name), ["review", "caveman-review", "goal"]);
  const files = ["src/voice.ts", "test/voice.test.mjs", "README.md", "src/webview/index.tsx", "docs/overview.md"];
  assert.deepEqual(core.rankFiles(files, "voice"), ["src/voice.ts", "test/voice.test.mjs"]);
  assert.deepEqual(core.rankFiles(files, "swi"), ["src/webview/index.tsx"]);
  assert.equal(core.rankFiles(files, "").length, 5);
});

test("parseBuiltin knows OpenCode's built-ins, their aliases and which take arguments", () => {
  assert.deepEqual(core.parseBuiltin("/mcp"), { name: "mcps", args: "" });
  assert.deepEqual(core.parseBuiltin("  /resume "), { name: "sessions", args: "" });
  assert.deepEqual(core.parseBuiltin("/btw what does this do?"), { name: "btw", args: "what does this do?" });
  assert.deepEqual(core.parseBuiltin("/rename Voice fix"), { name: "rename", args: "Voice fix" });
  assert.equal(core.parseBuiltin("/undo everything please"), undefined);
  assert.equal(core.parseBuiltin("/review"), undefined);
  assert.equal(core.parseBuiltin("undo"), undefined);
  assert.equal(core.filterCommands(core.BUILTIN_COMMANDS, "mcp")[0].name, "mcps");
  assert.equal(core.filterCommands(core.BUILTIN_COMMANDS, "think")[0].name, "variants");
});
