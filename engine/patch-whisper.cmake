# 为固定版本增加中英二选一的语言识别。只编译安装包需要的两种 CPU 后端。

set(cpu_path "${SOURCE}/ggml/src/CMakeLists.txt")
file(READ "${cpu_path}" cpu_source)
string(FIND "${cpu_source}" "ggml_add_cpu_backend_variant(alderlake" full_variants)
if(NOT full_variants EQUAL -1)
    string(FIND "${cpu_source}" "        ggml_add_cpu_backend_variant(x64)" start)
    string(FIND "${cpu_source}" "    elseif(GGML_SYSTEM_ARCH STREQUAL \"ARM\")" end)
    if(start LESS 0 OR end LESS_EQUAL start)
        message(FATAL_ERROR "Unexpected whisper.cpp CPU variant list")
    endif()
    string(SUBSTRING "${cpu_source}" 0 ${start} before)
    string(SUBSTRING "${cpu_source}" ${end} -1 after)
    file(WRITE "${cpu_path}" "${before}        ggml_add_cpu_backend_variant(x64)\n        ggml_add_cpu_backend_variant(haswell SSE42 AVX F16C FMA AVX2 BMI2)\n${after}")
endif()

set(source_path "${SOURCE}/src/whisper.cpp")
file(READ "${source_path}" source)
string(FIND "${source}" "cadt_detect_zh_en" patched)
if(NOT patched EQUAL -1)
    return()
endif()
set(detect_from [=[
    // auto-detect language if not specified
    if (params.language == nullptr || strlen(params.language) == 0 || strcmp(params.language, "auto") == 0 || params.detect_language) {
]=])
set(detect_to [=[
    // CaDt-DataLens dictation only selects Mandarin or English.
    const bool cadt_detect_zh_en = params.language && strcmp(params.language, "zh-en") == 0;
    if (cadt_detect_zh_en) {
        // Use the short audio context during language detection, too.
        state->exp_n_audio_ctx = std::min(params.audio_ctx, whisper_n_audio_ctx(ctx));
    }
    if (cadt_detect_zh_en || params.language == nullptr || strlen(params.language) == 0 || strcmp(params.language, "auto") == 0 || params.detect_language) {
]=])
set(select_from [=[
        state->lang_id = lang_id;
        params.language = whisper_lang_str(lang_id);
]=])
set(select_to [=[
        if (cadt_detect_zh_en) {
            const int zh = whisper_lang_id("zh");
            const int en = whisper_lang_id("en");
            lang_id = probs[zh] >= probs[en] ? zh : en;
            if (lang_id == en) params.initial_prompt = nullptr;
        }
        state->lang_id = lang_id;
        params.language = whisper_lang_str(lang_id);
]=])
string(FIND "${source}" "${detect_from}" detect_at)
string(FIND "${source}" "${select_from}" select_at)
if(detect_at LESS 0 OR select_at LESS 0)
    message(FATAL_ERROR "Unexpected whisper.cpp language detection code")
endif()
string(REPLACE "${detect_from}" "${detect_to}" source "${source}")
string(REPLACE "const auto lang_id = whisper_lang_auto_detect_internal(ctx, state, 0, params.n_threads, probs.data(), params.abort_callback, params.abort_callback_user_data);"
    "auto lang_id = whisper_lang_auto_detect_internal(ctx, state, 0, params.n_threads, probs.data(), params.abort_callback, params.abort_callback_user_data);" source "${source}")
string(REPLACE "${select_from}" "${select_to}" source "${source}")
file(WRITE "${source_path}" "${source}")
