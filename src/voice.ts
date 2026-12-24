import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";

// Live dictation through a local whisper.cpp `whisper-stream` helper, the same helper the
// OpenCode desktop voice plugin uses. A warm `--prewarm` process keeps the model loaded and
// records between "start" and "stop" lines on stdin; it prints "@@ <text>" for each 5 s
// window it re-hears, which mergeTranscript stitches into one transcript.

export type VoicePhase = "idle" | "starting" | "recording" | "stopping";

export type VoiceUpdate = {
  phase: VoicePhase;
  /** The whole transcript so far for this recording. */
  text: string;
  elapsed: number;
  error?: string;
};

export type VoiceOptions = {
  streamerPath?: string;
  modelPath?: string;
  language?: string;
  log?: (line: string) => void;
};

const MAX_SECONDS = 120;

function cleanTranscript(raw: string): string {
  return raw
    .replace(/\[BLANK_AUDIO\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");
}

export function mergeTranscript(current: string, hypothesis: string): string {
  const cur = cleanTranscript(current);
  const hyp = cleanTranscript(hypothesis);
  if (!hyp) return cur;
  if (!cur) return hyp;
  if (cur === hyp) return cur;

  const curWords = cur.split(/\s+/);
  const hypWords = hyp.split(/\s+/);
  const curNorm = curWords.map(normalizeWord);
  const hypNorm = hypWords.map(normalizeWord);
  // A hypothesis only re-hears the last few seconds, so an overlap can only start within
  // about its own length from the end. Searching further back anchors on stale repeats.
  const tailStart = Math.max(0, curWords.length - hypWords.length - 2);
  const maxOverlap = Math.min(hypWords.length, curWords.length - tailStart);

  for (let overlap = maxOverlap; overlap >= 2; overlap--) {
    for (let start = curWords.length - overlap; start >= tailStart; start--) {
      let matches = true;
      for (let i = 0; i < overlap; i++) {
        if (curNorm[start + i] !== hypNorm[i]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      if (overlap === hypWords.length) return cur;
      return curWords.slice(0, start).concat(hypWords).join(" ");
    }
  }

  for (let start = curWords.length - 1; start >= tailStart; start--) {
    if (curNorm[start] !== hypNorm[0]) continue;
    if (hypWords.length === 1) return cur;
    return curWords.slice(0, start).concat(hypWords).join(" ");
  }

  if (hypWords.length >= 2) {
    for (let start = tailStart; start <= curWords.length - hypWords.length; start++) {
      let matches = true;
      for (let i = 0; i < hypWords.length; i++) {
        if (curNorm[start + i] !== hypNorm[i]) {
          matches = false;
          break;
        }
      }
      if (matches) return cur;
    }
  }

  return curWords.concat(hypWords).join(" ");
}

export class Voice {
  private proc?: ChildProcessWithoutNullStreams;
  private phase: VoicePhase = "idle";
  private text = "";
  private startedAt = 0;
  private timer?: ReturnType<typeof setInterval>;
  private doneWaiter?: () => void;
  private stderr: string[] = [];
  private disposed = false;

  constructor(
    private readonly options: () => VoiceOptions,
    private readonly onUpdate: (update: VoiceUpdate) => void,
  ) {}

  /** Loads the model ahead of the first click so starting a recording is instant. */
  prewarm(): void {
    if (this.proc || this.disposed) return;
    const { streamerPath, modelPath } = this.paths();
    if (!existsSync(streamerPath) || !existsSync(modelPath)) return;
    const language = this.options().language || "en";
    const args = ["-m", modelPath, "-l", language, "-ng", "-t", "6", "--step", "2000", "--length", "5000", "--keep", "200", "--gate", "0.0005", "--prewarm"];
    const proc = spawn(streamerPath, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.stderr = [];
    createInterface({ input: proc.stdout }).on("line", (line) => this.handleLine(proc, line.trim()));
    createInterface({ input: proc.stderr }).on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.stderr.push(trimmed);
      if (this.stderr.length > 12) this.stderr.shift();
    });
    proc.on("error", (error) => this.handleExit(proc, error.message));
    proc.on("exit", (code) => this.handleExit(proc, `whisper-stream exited with code ${code ?? "?"}.`));
    this.log(`[voice] prewarm ${streamerPath}`);
  }

  toggle(): void {
    if (this.phase === "idle") this.start();
    else if (this.phase === "starting" || this.phase === "recording") void this.stop();
  }

  private start(): void {
    const { streamerPath, modelPath } = this.paths();
    if (!existsSync(streamerPath) || !existsSync(modelPath)) {
      this.emit("idle", `Voice input needs whisper-stream at ${streamerPath} and a model at ${modelPath}. Set opencodeChat.voice.streamerPath / modelPath.`);
      return;
    }
    this.prewarm();
    if (!this.proc) return;
    this.text = "";
    this.startedAt = Date.now();
    this.phase = "starting";
    this.emit("starting");
    this.proc.stdin.write("start\n");
    this.timer = setInterval(() => {
      if (this.phase !== "recording") return;
      this.emit("recording");
      if (this.elapsed() >= MAX_SECONDS) void this.stop();
    }, 1000);
  }

  private async stop(): Promise<void> {
    const proc = this.proc;
    this.clearTimer();
    this.phase = "stopping";
    this.emit("stopping");
    if (proc && proc.exitCode === null) {
      proc.stdin.write("stop\n");
      // the helper flushes its backlog before [Done]; cap the wait so a hung helper can't wedge the button
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 9000);
        this.doneWaiter = () => {
          clearTimeout(timeout);
          resolve();
        };
      });
      this.doneWaiter = undefined;
    }
    this.phase = "idle";
    this.emit("idle", this.text ? undefined : "No speech detected.");
  }

  private handleLine(proc: ChildProcessWithoutNullStreams, line: string): void {
    if (proc !== this.proc || !line) return;
    if (line === "[Ready]") return;
    if (line === "[Done]") {
      this.doneWaiter?.();
      return;
    }
    if (this.phase === "starting") {
      this.phase = "recording";
      this.emit("recording");
    }
    if (line.startsWith("@@ ") && (this.phase === "recording" || this.phase === "stopping")) {
      this.text = mergeTranscript(this.text, line.slice(3));
      this.emit(this.phase);
    }
  }

  private handleExit(proc: ChildProcessWithoutNullStreams, message: string): void {
    if (proc !== this.proc) return;
    this.proc = undefined;
    this.clearTimer();
    this.doneWaiter?.();
    if (this.disposed) return;
    const detail = this.stderr.find((line) => /error|failed|unable|could not|cannot/i.test(line)) ?? message;
    this.log(`[voice] helper exited: ${detail}`);
    if (this.phase !== "idle") {
      this.phase = "idle";
      this.emit("idle", `Voice input stopped: ${detail}`);
    }
  }

  private emit(phase: VoicePhase, error?: string): void {
    this.onUpdate({ phase, text: this.text, elapsed: this.elapsed(), error });
  }

  private elapsed(): number {
    return this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0;
  }

  private clearTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private paths(): { streamerPath: string; modelPath: string } {
    const options = this.options();
    const home = homedir();
    return {
      streamerPath: options.streamerPath || path.join(home, ".local/bin/whisper-stream"),
      modelPath: options.modelPath || path.join(home, ".cache/opencode/whisper/ggml-base.en.bin"),
    };
  }

  private log(line: string): void {
    this.options().log?.(line);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.proc?.kill();
    this.proc = undefined;
  }
}
