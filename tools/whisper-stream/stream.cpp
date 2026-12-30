// Based on examples/stream/stream.cpp from whisper.cpp 1.9.6 (https://github.com/ggml-org/whisper.cpp),
// MIT License, see LICENSE-whisper.cpp next to this file. Changed for OpenCode Chat voice input:
// --prewarm, start/stop/quit commands on stdin, "@@ <text>" output lines and a --gate for silence.
//
// Real-time speech recognition of input from a microphone
//
// A very quick-n-dirty implementation serving mainly as a proof of concept.
//
#include "common-sdl.h"
#include "common.h"
#include "common-whisper.h"
#include "whisper.h"

#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <cstring>
#include <cstdlib>
#include <cerrno>
#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <pthread.h>
#include <fstream>
#include <iostream>
#include <string>
#include <thread>
#include <vector>

static std::atomic<bool> g_stop_requested{false};  // end current recording
static std::atomic<bool> g_start_requested{false}; // begin a recording (--prewarm)
static std::atomic<bool> g_eof{false};

// command-line parameters
struct whisper_params {
    int32_t n_threads  = std::min(4, (int32_t) std::thread::hardware_concurrency());
    int32_t step_ms    = 3000;
    int32_t length_ms  = 10000;
    int32_t keep_ms    = 200;
    int32_t capture_id = -1;
    int32_t max_tokens = 32;
    int32_t audio_ctx  = 0;
    int32_t beam_size  = -1;

    float vad_thold    = 0.6f;
    float freq_thold   = 100.0f;
    float gate         = 0.0005f;

    bool translate     = false;
    bool no_fallback   = false;
    bool print_special = false;
    bool no_context    = true;
    bool no_timestamps = false;
    bool tinydiarize   = false;
    bool save_audio    = false; // save audio to wav file
    bool use_gpu       = true;
    bool flash_attn    = true;
    bool prewarm       = false; // load model, print [Ready], wait for "start" on stdin

    std::string language  = "en";
    std::string model     = "models/ggml-base.en.bin";
    std::string fname_out;
};

void whisper_print_usage(int argc, char ** argv, const whisper_params & params);

static bool whisper_params_parse(int argc, char ** argv, whisper_params & params) {
    for (int i = 1; i < argc; i++) {
        std::string arg = argv[i];

        if (arg == "-h" || arg == "--help") {
            whisper_print_usage(argc, argv, params);
            exit(0);
        }
        else if (arg == "-t"    || arg == "--threads")       { params.n_threads     = std::stoi(argv[++i]); }
        else if (                  arg == "--step")          { params.step_ms       = std::stoi(argv[++i]); }
        else if (                  arg == "--length")        { params.length_ms     = std::stoi(argv[++i]); }
        else if (                  arg == "--keep")          { params.keep_ms       = std::stoi(argv[++i]); }
        else if (arg == "-c"    || arg == "--capture")       { params.capture_id    = std::stoi(argv[++i]); }
        else if (arg == "-mt"   || arg == "--max-tokens")    { params.max_tokens    = std::stoi(argv[++i]); }
        else if (arg == "-ac"   || arg == "--audio-ctx")     { params.audio_ctx     = std::stoi(argv[++i]); }
        else if (arg == "-bs"   || arg == "--beam-size")     { params.beam_size     = std::stoi(argv[++i]); }
        else if (arg == "-vth"  || arg == "--vad-thold")     { params.vad_thold     = std::stof(argv[++i]); }
        else if (arg == "-fth"  || arg == "--freq-thold")    { params.freq_thold    = std::stof(argv[++i]); }
        else if (                  arg == "--gate")          { params.gate          = std::stof(argv[++i]); }
        else if (arg == "-tr"   || arg == "--translate")     { params.translate     = true; }
        else if (arg == "-nf"   || arg == "--no-fallback")   { params.no_fallback   = true; }
        else if (arg == "-ps"   || arg == "--print-special") { params.print_special = true; }
        else if (arg == "-kc"   || arg == "--keep-context")  { params.no_context    = false; }
        else if (arg == "-l"    || arg == "--language")      { params.language      = argv[++i]; }
        else if (arg == "-m"    || arg == "--model")         { params.model         = argv[++i]; }
        else if (arg == "-f"    || arg == "--file")          { params.fname_out     = argv[++i]; }
        else if (arg == "-tdrz" || arg == "--tinydiarize")   { params.tinydiarize   = true; }
        else if (arg == "-sa"   || arg == "--save-audio")    { params.save_audio    = true; }
        else if (arg == "-ng"   || arg == "--no-gpu")        { params.use_gpu       = false; }
        else if (arg == "-fa"   || arg == "--flash-attn")    { params.flash_attn    = true; }
        else if (arg == "-nfa"  || arg == "--no-flash-attn") { params.flash_attn    = false; }
        else if (                  arg == "--prewarm")       { params.prewarm       = true; }

        else {
            fprintf(stderr, "error: unknown argument: %s\n", arg.c_str());
            whisper_print_usage(argc, argv, params);
            exit(0);
        }
    }

    return true;
}

void whisper_print_usage(int /*argc*/, char ** argv, const whisper_params & params) {
    fprintf(stderr, "\n");
    fprintf(stderr, "usage: %s [options]\n", argv[0]);
    fprintf(stderr, "\n");
    fprintf(stderr, "options:\n");
    fprintf(stderr, "  -h,       --help          [default] show this help message and exit\n");
    fprintf(stderr, "  -t N,     --threads N     [%-7d] number of threads to use during computation\n",    params.n_threads);
    fprintf(stderr, "            --step N        [%-7d] audio step size in milliseconds\n",                params.step_ms);
    fprintf(stderr, "            --length N      [%-7d] audio length in milliseconds\n",                   params.length_ms);
    fprintf(stderr, "            --keep N        [%-7d] audio to keep from previous step in ms\n",         params.keep_ms);
    fprintf(stderr, "  -c ID,    --capture ID    [%-7d] capture device ID\n",                              params.capture_id);
    fprintf(stderr, "  -mt N,    --max-tokens N  [%-7d] maximum number of tokens per audio chunk\n",       params.max_tokens);
    fprintf(stderr, "  -ac N,    --audio-ctx N   [%-7d] audio context size (0 - all)\n",                   params.audio_ctx);
    fprintf(stderr, "  -bs N,    --beam-size N   [%-7d] beam size for beam search\n",                      params.beam_size);
    fprintf(stderr, "  -vth N,   --vad-thold N   [%-7.2f] voice activity detection threshold\n",           params.vad_thold);
    fprintf(stderr, "  -fth N,   --freq-thold N  [%-7.2f] high-pass frequency cutoff\n",                   params.freq_thold);
    fprintf(stderr, "            --gate N        [%-7.3f] loudest-100ms mean amplitude gate\n",                   params.gate);
    fprintf(stderr, "  -tr,      --translate     [%-7s] translate from source language to english\n",      params.translate ? "true" : "false");
    fprintf(stderr, "  -nf,      --no-fallback   [%-7s] do not use temperature fallback while decoding\n", params.no_fallback ? "true" : "false");
    fprintf(stderr, "  -ps,      --print-special [%-7s] print special tokens\n",                           params.print_special ? "true" : "false");
    fprintf(stderr, "  -kc,      --keep-context  [%-7s] keep context between audio chunks\n",              params.no_context ? "false" : "true");
    fprintf(stderr, "  -l LANG,  --language LANG [%-7s] spoken language\n",                                params.language.c_str());
    fprintf(stderr, "  -m FNAME, --model FNAME   [%-7s] model path\n",                                     params.model.c_str());
    fprintf(stderr, "  -f FNAME, --file FNAME    [%-7s] text output file name\n",                          params.fname_out.c_str());
    fprintf(stderr, "  -tdrz,    --tinydiarize   [%-7s] enable tinydiarize (requires a tdrz model)\n",     params.tinydiarize ? "true" : "false");
    fprintf(stderr, "  -sa,      --save-audio    [%-7s] save the recorded audio to a file\n",              params.save_audio ? "true" : "false");
    fprintf(stderr, "  -ng,      --no-gpu        [%-7s] disable GPU inference\n",                          params.use_gpu ? "false" : "true");
    fprintf(stderr, "  -fa,      --flash-attn    [%-7s] enable flash attention during inference\n",        params.flash_attn ? "true" : "false");
    fprintf(stderr, "  -nfa,     --no-flash-attn [%-7s] disable flash attention during inference\n",       params.flash_attn ? "false" : "true");
    fprintf(stderr, "\n");
}

int main(int argc, char ** argv) {
    ggml_backend_load_all();

    // SDL/ggml swallow SIGTERM/SIGINT: a prewarmed idle helper must still die on Kill()
    std::signal(SIGTERM, SIG_DFL);
    std::signal(SIGINT, SIG_DFL);

    whisper_params params;

    if (whisper_params_parse(argc, argv, params) == false) {
        return 1;
    }

    if (params.step_ms <= 0) {
        fprintf(stderr, "error: live stream requires --step > 0\n");
        return 1;
    }

    params.length_ms = std::max(params.length_ms, params.step_ms);

    // ring must be big enough to survive a slow inference step without overwriting un-read audio
    audio_async audio(std::max(params.length_ms, params.step_ms * 8));
    bool audioOpen = false;

    if (params.language != "auto" && whisper_lang_id(params.language.c_str()) == -1) {
        fprintf(stderr, "error: unknown language '%s'\n", params.language.c_str());
        whisper_print_usage(argc, argv, params);
        return 1;
    }

    struct whisper_context_params cparams = whisper_context_default_params();
    cparams.use_gpu    = params.use_gpu;
    cparams.flash_attn = params.flash_attn;

    struct whisper_context * ctx = whisper_init_from_file_with_params(params.model.c_str(), cparams);
    if (ctx == nullptr) {
        fprintf(stderr, "error: failed to initialize whisper context\n");
        return 2;
    }

    if (!whisper_is_multilingual(ctx)) {
        if (params.language != "en" || params.translate) {
            params.language = "en";
            params.translate = false;
            fprintf(stderr, "%s: WARNING: model is not multilingual, ignoring language and translation options\n", __func__);
        }
    }

    printf("[Ready]\n");
    fflush(stdout);

    std::thread input_thread([]() {
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line == "start") { g_start_requested.store(true); continue; }
            if (line == "stop" || line == "q") { g_stop_requested.store(true); continue; }
            if (line == "quit") { break; }
        }
        g_eof.store(true);
        g_start_requested.store(true);
        g_stop_requested.store(true);
    });
    input_thread.detach();

    auto has_voice = [&](const std::vector<float> & pcm) {
        if (pcm.empty()) return false;
        std::vector<float> copy = pcm;
        high_pass_filter(copy, params.freq_thold, WHISPER_SAMPLE_RATE);
        // loudest 100 ms frame, not the whole-step mean: a 2 s step's mean sits at the
        // gate for normal speech (pauses dilute it), so voiced steps were being skipped
        const size_t frame = WHISPER_SAMPLE_RATE / 10;
        double peak = 0.0;
        for (size_t i = 0; i < copy.size(); i += frame) {
            const size_t end = std::min(copy.size(), i + frame);
            double sum = 0.0;
            for (size_t j = i; j < end; j++) sum += fabsf(copy[j]);
            peak = std::max(peak, sum / (end - i));
        }
        return (float) peak > params.gate;
    };

    auto transcribe = [&](const std::vector<float> & pcm) {
        if (pcm.empty()) return;
        whisper_full_params wparams = whisper_full_default_params(params.beam_size > 1 ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
        wparams.print_progress   = false;
        wparams.print_special    = params.print_special;
        wparams.print_realtime   = false;
        wparams.print_timestamps = false;
        wparams.translate        = params.translate;
        wparams.single_segment   = false;
        wparams.max_tokens       = 0;
        wparams.language         = params.language.c_str();
        wparams.n_threads        = params.n_threads;
        wparams.beam_search.beam_size = params.beam_size;
        wparams.audio_ctx        = params.audio_ctx;
        wparams.tdrz_enable      = params.tinydiarize;
        wparams.temperature_inc  = params.no_fallback ? 0.0f : wparams.temperature_inc;
        wparams.prompt_tokens    = nullptr;
        wparams.prompt_n_tokens  = 0;

        if (whisper_full(ctx, wparams, pcm.data(), (int) pcm.size()) != 0) {
            fprintf(stderr, "%s: failed to process audio\n", argv[0]);
            return;
        }

        std::string raw;
        const int n_segments = whisper_full_n_segments(ctx);
        for (int i = 0; i < n_segments; ++i) {
            raw += whisper_full_get_segment_text(ctx, i);
        }

        std::string clean;
        bool pending_space = false;
        for (char c : raw) {
            if (isspace((unsigned char) c)) {
                pending_space = true;
                continue;
            }
            if (pending_space && !clean.empty()) clean += ' ';
            pending_space = false;
            clean += c;
        }
        if (clean.empty()) return;
        printf("@@ %s\n", clean.c_str());
        fflush(stdout);
    };

    if (!params.prewarm) {
        g_start_requested.store(true);
    }

    const int n_step = (int) ((1e-3 * params.step_ms) * WHISPER_SAMPLE_RATE);
    const int n_len  = (int) ((1e-3 * params.length_ms) * WHISPER_SAMPLE_RATE);
    // ponytail: drop-oldest backlog cap so we never fall unboundedly behind real time
    const int n_max_pending = 6 * n_step;

    std::vector<float> window;
    window.reserve(n_len);
    std::vector<float> pending;
    pending.reserve(n_len + n_max_pending);
    std::vector<float> chunk;

    auto consume = [&](bool drain) {
        while (!pending.empty()) {
            if ((int) pending.size() < n_step && !drain) break;
            const size_t take = std::min(pending.size(), (size_t) n_step);
            std::vector<float> step(pending.begin(), pending.begin() + take);
            pending.erase(pending.begin(), pending.begin() + take);

            const int keep = std::min((int) window.size(), std::max(0, n_len - (int) step.size()));
            std::vector<float> next;
            next.reserve(keep + step.size());
            if (keep > 0) next.insert(next.end(), window.end() - keep, window.end());
            next.insert(next.end(), step.begin(), step.end());
            window.swap(next);

            if (has_voice(step)) {
                const auto t0 = std::chrono::steady_clock::now();
                transcribe(window);
                const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::steady_clock::now() - t0).count();
                fprintf(stderr, "[perf] full=%lldms backlog=%d\n", (long long) ms, (int) pending.size());
            }
        }
    };

    while (!g_eof.load()) {
        // wait for a start command ([--prewarm] keeps the loaded model between recordings)
        while (!g_start_requested.load() && !g_stop_requested.load() && !g_eof.load()) {
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        if (g_eof.load()) break;
        if (g_stop_requested.load() && !g_start_requested.load()) {
            g_stop_requested.store(false);
            continue;
        }
        g_start_requested.store(false);

        // open the mic only when a recording actually begins: a prewarmed helper
        // must not occupy the capture device (privacy indicator) while idle
        // A private SSH reverse forward supplies 16 kHz mono float32 PCM.
        int mic = -1;
        if (const char * path = std::getenv("OPENCODE_MIC_SOCKET")) {
            sockaddr_un addr{};
            addr.sun_family = AF_UNIX;
            mic = socket(AF_UNIX, SOCK_STREAM, 0);
            if (mic < 0 || std::strlen(path) >= sizeof(addr.sun_path)) {
                fprintf(stderr, "Cannot create microphone socket or path too long.\n");
                return 1;
            }
            std::strcpy(addr.sun_path, path);
            if (connect(mic, (sockaddr *)&addr, sizeof(addr)) < 0) {
                fprintf(stderr, "Cannot connect to Mac microphone. Run mac-mic.py on your Mac.\n");
                return 1;
            }
        } else if (!audioOpen) {
            if (!audio.init(params.capture_id, WHISPER_SAMPLE_RATE)) {
                fprintf(stderr, "%s: audio.init() failed!\n", __func__);
                whisper_free(ctx);
                return 1;
            }
            // SDL blocks SIGINT/SIGTERM in the thread mask (app-event conversion); a
            // helper idling between recordings never pumps events, so restore default
            // handling here or the host's Kill() cannot terminate it.
            {
                sigset_t unblock;
                sigemptyset(&unblock);
                sigaddset(&unblock, SIGTERM);
                sigaddset(&unblock, SIGINT);
                pthread_sigmask(SIG_UNBLOCK, &unblock, nullptr);
                std::signal(SIGTERM, SIG_DFL);
                std::signal(SIGINT, SIG_DFL);
            }
            audioOpen = true;
        }
        if (audioOpen) audio.resume();

        // fresh session: discard stale buffered audio
        if (audioOpen) audio.clear();
        window.clear();
        pending.clear();

        printf("[Start speaking]\n");
        fflush(stdout);

        char bytes[16384 + sizeof(float)];
        size_t remainder = 0;
        while (!g_stop_requested.load() && !g_eof.load() && (mic >= 0 || sdl_poll_events())) {
            if (mic >= 0) {
                const auto n = recv(mic, bytes + remainder, 16384, MSG_DONTWAIT);
                if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)) {
                    std::this_thread::sleep_for(std::chrono::milliseconds(10));
                    continue;
                }
                if (n <= 0) {
                    fprintf(stderr, "Mac microphone disconnected. Check permission and restart mac-mic.py if needed.\n");
                    return 1;
                }
                const size_t total = remainder + n;
                chunk.resize(total / sizeof(float));
                remainder = total % sizeof(float);
                if (!chunk.empty()) std::memcpy(chunk.data(), bytes, total - remainder);
                std::memmove(bytes, bytes + total - remainder, remainder);
            } else {
                audio.get(0, chunk);
                audio.clear();
            }
            if (!chunk.empty()) {
                pending.insert(pending.end(), chunk.begin(), chunk.end());
                if ((int) pending.size() > n_max_pending) {
                    pending.erase(pending.begin(), pending.end() - n_max_pending);
                }
            }
            consume(false);
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
        }

        // drained on stop: capture the tail and flush the backlog so no words are lost
        if (mic >= 0) {
            close(mic);
            chunk.clear();
        } else {
            audio.get(0, chunk);
            audio.clear();
        }
        if (!chunk.empty()) {
            pending.insert(pending.end(), chunk.begin(), chunk.end());
        }
        consume(true);
        printf("[Done]\n");
        fflush(stdout);
        if (audioOpen) audio.pause();  // release the capture device between recordings

        g_stop_requested.store(false);
        if (!params.prewarm) break;
    }

    if (audioOpen) audio.pause();
    whisper_free(ctx);

    return 0;
}
