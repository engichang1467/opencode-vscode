# OpenCode Chat for VS Code (unofficial)

Unofficial VS Code client for [OpenCode](https://opencode.ai), built on OpenCode's published `@opencode/client` and `@opencode/client/service` packages.

> This is a community project. It is not made, endorsed or supported by the OpenCode team. "OpenCode" is the name of their project, used here only to say what this extension works with. Report problems with this extension in this repository, not to OpenCode.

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
- Local voice input (optional, needs a one-time setup, see [Voice input](#voice-input-optional)): the microphone button (or `Cmd+Alt+V`) streams speech into the composer through a local whisper.cpp helper. Nothing leaves the machine.

## Requirements

- VS Code 1.94 or newer.
- OpenCode CLI installed. The extension runs `opencode serve --service` and discovers the endpoint with the official service helper. Set `opencodeChat.binaryPath` if the CLI is not on `PATH`.

## Voice input (optional)

Everything else works without this. The microphone button needs two things on your machine:

| What | Default path | Size |
| --- | --- | --- |
| `whisper-stream`, a small speech-to-text helper built from [whisper.cpp](https://github.com/ggml-org/whisper.cpp) | `~/.local/bin/whisper-stream` | a few MB |
| The `base.en` Whisper model (English) | `~/.cache/opencode/whisper/ggml-base.en.bin` | about 148 MB |

The helper is **not** the stock whisper.cpp `whisper-stream`: it is whisper.cpp 1.9.6's `stream` example with changes for push-to-talk (it loads the model once and stays ready, starts and stops recording when the extension tells it to, and skips silent audio). The changed source is in [`tools/whisper-stream/stream.cpp`](tools/whisper-stream/stream.cpp). A stock build won't work.

### Install

1. Install the build tools:
   - macOS: `brew install cmake sdl2` (and the Xcode Command Line Tools: `xcode-select --install`)
   - Debian/Ubuntu: `sudo apt install cmake build-essential libsdl2-dev curl`
2. From a clone of this repository, run:

   ```sh
   ./tools/whisper-stream/install.sh
   ```

   It downloads whisper.cpp 1.9.6, builds the helper with the changed `stream.cpp`, installs it to `~/.local/bin/whisper-stream`, and downloads the `base.en` model to `~/.cache/opencode/whisper/`. It takes a few minutes. If the model is already there it isn't downloaded again.
3. Reload VS Code (**Developer: Reload Window**). The first press of the microphone button may ask for microphone access; allow it for VS Code.

### Which model

`base.en` is the default and the one the extension is tuned for: it is fast enough to transcribe while you speak on a laptop CPU and accurate for English. Other models from the same [whisper.cpp model list](https://huggingface.co/ggerganov/whisper.cpp) work too:

- **Faster, less accurate:** `MODEL=tiny.en ./tools/whisper-stream/install.sh`
- **More accurate, slower:** `MODEL=small.en ./tools/whisper-stream/install.sh`
- **Other languages:** use a model without `.en` (for example `MODEL=base`), then set `opencodeChat.voice.language` to your language code (such as `de` or `ja`).

When you use a model other than `base.en`, point `opencodeChat.voice.modelPath` at it, for example `~/.cache/opencode/whisper/ggml-small.en.bin`. To install somewhere else, set `BIN_DIR` or `MODEL_DIR` when running the script and update `opencodeChat.voice.streamerPath` / `opencodeChat.voice.modelPath` to match.

If the helper or model is missing, the microphone button shows a message naming the path it looked for.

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
