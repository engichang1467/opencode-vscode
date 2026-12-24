import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

let voice;
let dir;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "opencode-voice-test-"));
  const outfile = path.join(dir, "voice.mjs");
  await build({ entryPoints: ["src/voice.ts"], bundle: true, format: "esm", platform: "node", outfile, logLevel: "silent" });
  voice = await import(pathToFileURL(outfile).href);
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

test("mergeTranscript keeps earlier text when a window starts on a stale word", () => {
  let text = "";
  for (const hypothesis of [
    "The quick brown fox jumps over the lazy dog. Today we are testing voice input for a long run.",
    "as input for a long recording. This sentence keeps going so that the total length is well beyond 7.",
    "as well beyond seven seconds. Number one, number two, number three, number three.",
    "Number three. Number four. Number five. The final words are purple elephant.",
  ]) text = voice.mergeTranscript(text, hypothesis);
  assert.match(text, /recording\. This sentence keeps going so that the total length is/);
  assert.match(text, /purple elephant\.$/);
  assert.equal(voice.mergeTranscript("hello there my friend how are", "my friend how are you today"), "hello there my friend how are you today");
});

test("Voice streams a fake helper's windows and settles on stop", async () => {
  const helper = path.join(dir, "fake-stream.sh");
  await writeFile(
    helper,
    `#!/bin/sh
echo "[Ready]"
while read line; do
  case "$line" in
    start) echo "[Start speaking]"; echo "@@ one two three four"; echo "@@ three four five six";;
    stop) echo "@@ five six seven"; echo "[Done]";;
  esac
done
`,
  );
  await chmod(helper, 0o755);
  const model = path.join(dir, "model.bin");
  await writeFile(model, "");
  const updates = [];
  const v = new voice.Voice(() => ({ streamerPath: helper, modelPath: model }), (update) => updates.push(update));
  const until = async (phase) => {
    for (let i = 0; i < 100 && updates.at(-1)?.phase !== phase; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  v.toggle();
  await until("recording");
  assert.equal(updates.at(-1).phase, "recording");
  v.toggle();
  await until("idle");
  const last = updates.at(-1);
  assert.equal(last.phase, "idle");
  assert.equal(last.text, "one two three four five six seven");
  assert.equal(last.error, undefined);
  v.dispose();
});
