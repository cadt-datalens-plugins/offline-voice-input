// 离线语音插件的本机服务。宿主分配回环端口，录音在内存中送给 Whisper。
// 两条 HTTP 路由分别处理启动探测和来自 CaDt-DataLens WebView 的 WAV 转写。
#include <windows.h>
#include <algorithm>
#include <charconv>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <mutex>
#include <string_view>
#include <vector>

#include "httplib.h"
#include "ggml-backend.h"
#include "whisper.h"

namespace {
constexpr size_t header_size = 44;
constexpr size_t max_samples = 60 * WHISPER_SAMPLE_RATE;
constexpr size_t max_wav_size = header_size + max_samples * 2;
constexpr auto listen_host = "127.0.0.1";
constexpr auto origin_http = "http://wails.localhost";
constexpr auto origin_https = "https://wails.localhost";
constexpr auto vad_model = "models/ggml-silero-v6.2.0.bin";

int service_port() {
    const char * value = std::getenv("CADT_VOICE_PORT");
    if (!value) return 0;
    const std::string_view text(value);
    const char * end = text.data() + text.size();
    int port = 0;
    const auto result = std::from_chars(text.data(), end, port);
    return result.ec == std::errc{} && result.ptr == end && port > 0 && port <= 65535 ? port : 0;
}

uint32_t u16(std::string_view data, size_t offset) {
    return uint8_t(data[offset]) | (uint32_t(uint8_t(data[offset + 1])) << 8);
}

uint32_t u32(std::string_view data, size_t offset) {
    return u16(data, offset) | (u16(data, offset + 2) << 16);
}

std::vector<float> decode_wav(std::string_view data) {
    if (data.size() <= header_size || data.size() > max_wav_size || data.size() % 2 != 0
        || data.substr(0, 4) != "RIFF" || u32(data, 4) != data.size() - 8
        || data.substr(8, 8) != "WAVEfmt " || u32(data, 16) != 16
        || u16(data, 20) != 1 || u16(data, 22) != 1
        || u32(data, 24) != WHISPER_SAMPLE_RATE || u32(data, 28) != WHISPER_SAMPLE_RATE * 2
        || u16(data, 32) != 2 || u16(data, 34) != 16
        || data.substr(36, 4) != "data" || u32(data, 40) != data.size() - header_size) {
        return {};
    }
    std::vector<float> samples;
    samples.reserve((data.size() - header_size) / 2);
    for (size_t i = header_size; i < data.size(); i += 2) {
        const int value = int(u16(data, i));
        samples.push_back(float(value >= 32768 ? value - 65536 : value) / 32768);
    }
    return samples;
}

std::string simplified_chinese(const std::string & text) {
    if (text.empty()) return text;
    const int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), nullptr, 0);
    if (count <= 0) return text;
    std::wstring source(count, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), int(text.size()), source.data(), count)) return text;
    const int length = LCMapStringEx(L"zh-CN", LCMAP_SIMPLIFIED_CHINESE, source.data(), count,
                                    nullptr, 0, nullptr, nullptr, 0);
    if (length <= 0) return text;
    std::wstring mapped(length, L'\0');
    if (!LCMapStringEx(L"zh-CN", LCMAP_SIMPLIFIED_CHINESE, source.data(), count,
                       mapped.data(), length, nullptr, nullptr, 0)) return text;
    const int bytes = WideCharToMultiByte(CP_UTF8, 0, mapped.data(), length, nullptr, 0, nullptr, nullptr);
    if (bytes <= 0) return text;
    std::string result(bytes, '\0');
    if (!WideCharToMultiByte(CP_UTF8, 0, mapped.data(), length, result.data(), bytes, nullptr, nullptr)) return text;
    return result;
}

void transcribe(whisper_context * context, const httplib::Request & request, httplib::Response & response) {
    const auto wav = decode_wav(request.body);
    if (wav.empty()) {
        response.status = 400;
        return;
    }
    auto params = whisper_full_default_params(WHISPER_SAMPLING_BEAM_SEARCH);
    params.language = "zh-en";
    params.initial_prompt = "以下是简体中文和 English 听写。";
    params.n_threads = 4;
    // 一帧 20 ms，短录音保留两秒左右余量，长录音使用模型的完整窗口。
    const int max_context = whisper_n_audio_ctx(context);
    constexpr int samples_per_frame = WHISPER_SAMPLE_RATE / 50;
    const int frames = (int(wav.size()) + samples_per_frame - 1) / samples_per_frame;
    params.audio_ctx = std::min(max_context, std::max(384, frames + 120));
    params.vad = true;
    params.vad_model_path = vad_model;
    params.vad_params = whisper_vad_default_params();
    params.vad_params.min_speech_duration_ms = 150;
    params.vad_params.speech_pad_ms = 450;
    params.beam_search.beam_size = 3;
    params.greedy.best_of = 1;
    params.temperature_inc = 0;
    params.suppress_nst = true;
    params.no_context = true;
    params.print_progress = false;
    params.print_realtime = false;
    params.print_timestamps = false;
    if (whisper_full(context, params, wav.data(), int(wav.size())) != 0) {
        response.status = 500;
        return;
    }
    std::string text;
    const int segments = whisper_full_n_segments(context);
    for (int i = 0; i < segments; ++i) text += whisper_full_get_segment_text(context, i);
    response.set_header("Cache-Control", "no-store");
    response.set_content(simplified_chinese(text), "text/plain; charset=utf-8");
}

void serve_voice(httplib::Server & server, whisper_context * context, std::string authority) {
    server.set_payload_max_length(max_wav_size);
    server.set_pre_routing_handler([authority = std::move(authority)](const auto & req, auto & res) {
        using Result = httplib::Server::HandlerResponse;
        if (req.get_header_value("Host") != authority) {
            res.status = 403;
            return Result::Handled;
        }
        const auto origin = req.get_header_value("Origin");
        const bool from_webview = origin == origin_http || origin == origin_https;
        if (req.path == "/health" && req.method == "GET" && (origin.empty() || from_webview)) {
            if (from_webview) res.set_header("Access-Control-Allow-Origin", origin);
            return Result::Unhandled;
        }
        if (req.path != "/inference" || !from_webview) {
            res.status = 403;
            return Result::Handled;
        }
        res.set_header("Access-Control-Allow-Origin", origin);
        if (req.method == "OPTIONS") {
            res.set_header("Access-Control-Allow-Methods", "POST");
            res.set_header("Access-Control-Allow-Headers", "Content-Type");
            res.status = 204;
            return Result::Handled;
        }
        return Result::Unhandled;
    });
    server.Get("/health", [](const auto &, auto & res) { res.set_content("ok", "text/plain"); });
    // Whisper 上下文只处理一路录音。两个窗口同时提交时，后来的立即收到忙状态。
    server.Post("/inference", [context, gate = std::make_shared<std::mutex>()](
        const httplib::Request & req, httplib::Response & res) {
        const std::unique_lock lock(*gate, std::try_to_lock);
        if (!lock.owns_lock()) {
            res.status = 429;
            return;
        }
        transcribe(context, req, res);
    });
}
}

int main() {
    const int port = service_port();
    if (port == 0) {
        std::cerr << "CaDt-DataLens did not assign a voice service port.\n";
        return 1;
    }
    ggml_backend_load_all_from_path("runtime");
    if (!ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_CPU)) {
        std::cerr << "Cannot load a compatible voice CPU backend.\n";
        return 1;
    }
    auto params = whisper_context_default_params();
    params.use_gpu = false;
    std::unique_ptr<whisper_context, decltype(&whisper_free)> context(
        whisper_init_from_file_with_params("models/ggml-base-q5_1.bin", params), whisper_free);
    if (!context) {
        std::cerr << "Cannot load the bundled Whisper model.\n";
        return 1;
    }
    httplib::Server server;
    serve_voice(server, context.get(), std::string(listen_host) + ":" + std::to_string(port));
    if (!server.bind_to_port(listen_host, port)) {
        std::cerr << "Cannot bind the assigned loopback port.\n";
        return 1;
    }
    std::cout << "CADT_VOICE_READY " << GetCurrentProcessId() << " " << port << std::endl;
    return server.listen_after_bind() ? 0 : 1;
}
