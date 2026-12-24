# OpenCode Chat for VS Code

Native VS Code chat client for the [OpenCode](https://opencode.ai) CLI, built on the official `@opencode/client` and `@opencode/client/service` packages.

## Features

- Sidebar chat view with streaming Markdown responses, reasoning blocks, and tool call cards.
- Type `/` at the start of a message for a menu of OpenCode commands (plus OpenCode's own built-ins: `/undo`, `/redo`, `/btw`, `/compact`, `/models`, `/mcps`, `/status`, `/export` and the rest; `/help` lists them all), or `@` to pick a project file to add as context (it is attached like Attach). Arrow keys or Tab/Enter to pick, Esc to close it. Esc in the message box also stops a running reply.
- Copy button on every message (hover to show): copies your prompt, or the model's answer as markdown without reasoning or tool output.
- Side threads: **⑂** forks the current chat so you can ask a side question with the whole conversation as context, without adding to the main thread. The copied history stays hidden behind a one-line banner with a link back.
- Session tabs persisted per workspace, plus a recent-sessions history panel.
- Model, variant, and agent pickers driven by the local OpenCode service.
- Interactive permission requests (allow once, always allow, reject) and structured form prompts.
- Editor context: the file you are on, and any lines you highlight, are sent with each prompt (shown as a chip above the composer; click it to leave them out).
- Attachments via file picker or editor context menu commands (explain, refactor, generate tests).
- File change viewer using VS Code's native diff editor.
- Local voice input: the **Mic** button (or `Cmd+Alt+V`) streams speech into the composer through a local whisper.cpp `whisper-stream` helper, the same one the OpenCode desktop voice plugin uses. Nothing leaves the machine.

## Requirements

- VS Code 1.94 or newer.
- OpenCode CLI installed. The extension runs `opencode serve --service` and discovers the endpoint with the official service helper. Set `opencodeChat.binaryPath` if the CLI is not on `PATH`.

## How it connects

The extension host owns the connection, authentication headers, and session state. It uses `Service.ensure()` from `@opencode/client/service` to start or reuse the local service, then talks to it exclusively through the versioned `@opencode/client` API. The webview only renders state snapshots and never sees the service password.

Unknown events from newer CLI releases are ignored, so minor CLI upgrades keep working. A future major CLI release should be paired with a matching `@opencode/client` bump.

## Settings

- `opencodeChat.binaryPath`: absolute path to the `opencode` executable (optional).
- `opencodeChat.notifyOnComplete`: show a notification when a chat finishes while the view is hidden (default `true`).
- `opencodeChat.voice.streamerPath`: `whisper-stream` helper for voice input (default `~/.local/bin/whisper-stream`).
- `opencodeChat.voice.modelPath`: whisper model for voice input (default `~/.cache/opencode/whisper/ggml-base.en.bin`).
- `opencodeChat.voice.language`: spoken language (default `en`).

## Commands

- `OpenCode: New Chat`
- `OpenCode: Focus Chat`
- `OpenCode: Add Selection to Chat`
- `OpenCode: Add File to Chat`
- `OpenCode: Explain Selection`
- `OpenCode: Refactor Selection`
- `OpenCode: Generate Tests`
- `OpenCode: Insert Command or Skill`
- `OpenCode: Stop Generation`
- `OpenCode: Open File Changes`
- `OpenCode: Reconnect`
- `OpenCode: Show Logs`
- `OpenCode: Start/Stop Voice Input`

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
npm run package
```

This produces a local `.vsix` that can be installed with `code --install-extension opencode-vscode-0.1.0.vsix`.
