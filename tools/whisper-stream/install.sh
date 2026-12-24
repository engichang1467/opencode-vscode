#!/usr/bin/env bash
# Builds the whisper-stream helper that OpenCode Chat's voice input uses and downloads the
# English speech model it expects. Needs: curl, cmake, a C++ compiler and SDL2
# (macOS: `brew install cmake sdl2`; Debian/Ubuntu: `sudo apt install cmake build-essential libsdl2-dev`).
#
# The helper is whisper.cpp's `stream` example with changes for push-to-talk (see stream.cpp):
# it loads the model once (--prewarm), starts and stops recording on "start"/"stop" lines from
# stdin, and skips silent audio. Stock whisper.cpp builds don't have these options.
#
# Override the install locations with BIN_DIR, MODEL_DIR or MODEL (for example MODEL=small.en).
set -euo pipefail

WHISPER_VERSION=1.9.6
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
MODEL_DIR="${MODEL_DIR:-$HOME/.cache/opencode/whisper}"
MODEL="${MODEL:-base.en}"

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "Downloading whisper.cpp $WHISPER_VERSION…"
curl -fsSL "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v$WHISPER_VERSION.tar.gz" | tar -xz -C "$work"
src="$work/whisper.cpp-$WHISPER_VERSION"
cp "$here/stream.cpp" "$src/examples/stream/stream.cpp"

echo "Building whisper-stream…"
cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DWHISPER_SDL2=ON -DBUILD_SHARED_LIBS=OFF >/dev/null
cmake --build "$src/build" --target whisper-stream -j >/dev/null

mkdir -p "$BIN_DIR" "$MODEL_DIR"
install -m 755 "$src/build/bin/whisper-stream" "$BIN_DIR/whisper-stream"
echo "Installed $BIN_DIR/whisper-stream"

model_file="$MODEL_DIR/ggml-$MODEL.bin"
if [ -f "$model_file" ]; then
  echo "Model already present: $model_file"
else
  echo "Downloading the $MODEL model…"
  curl -fL --progress-bar -o "$model_file.part" "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$MODEL.bin"
  mv "$model_file.part" "$model_file"
  echo "Installed $model_file"
fi
