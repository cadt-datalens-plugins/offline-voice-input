// 语音输入：录音经本机 Whisper、MCP 工具或服务商转写，再插回原草稿。
// 插件卸载、关闭面板或切换会话时释放麦克风。离线模式只在内存中传递录音。

const serviceId = 'speech';
const sampleRate = 16000;
const maxRecordingMs = 60000;
const silenceMs = 8000;
const speechRms = 0.008;
const voiceConsentKey = 'cadt.offline-voice-input.upload-origin';
const voiceShortcut = 'Ctrl+Shift+Space';
const holdDelayMs = 250;
const micIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="6" y="2" width="4" height="8" rx="2"/><path d="M4 7v1a4 4 0 0 0 8 0V7m-4 5v2m-2 0h4"/></svg>';
const stopIcon = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.3" fill="currentColor"/></svg>';
const busyIcons = '<svg class="voice-spinner" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5" opacity=".24"/><path d="M8 3a5 5 0 0 1 5 5"/></svg>'
    + '<svg class="voice-cancel" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l6 6m0-6-6 6"/></svg>';
const voiceStyles = `
    #offline-voice-input .voice-cancel,
    #offline-voice-input:is(:hover, :focus-visible) .voice-spinner { display: none; }
    #offline-voice-input:is(:hover, :focus-visible) .voice-cancel { display: block; }
    @media (prefers-reduced-motion: no-preference) {
        #offline-voice-input .voice-spinner { animation: cadt-voice-loading .85s linear infinite; }
    }
    @keyframes cadt-voice-loading { to { transform: rotate(360deg); } }
    .offline-voice-status {
        color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums;
        white-space: nowrap; flex: 0 0 auto;
    }
    .offline-voice-dialog {
        box-sizing: border-box; max-width: min(360px, calc(100vw - 24px));
        padding: 16px; border: 1px solid var(--border); border-radius: 8px;
        background: var(--panel); color: var(--text); overflow-wrap: anywhere;
    }
    .offline-voice-dialog::backdrop { background: rgb(0 0 0 / .35); }
    .offline-voice-dialog h2 { font-size: 14px; margin: 0 0 8px; }
    .offline-voice-dialog p { font-size: 12px; margin: 0 0 16px; line-height: 1.55; }
    .offline-voice-dialog form { display: flex; justify-content: flex-end; gap: 8px; }
`;

// WebView2 录出的 Opus 先由 Web Audio 解码、重采样和混成单声道。
// 本机引擎直接读取 16 kHz 单声道 PCM WAV。
async function recordingToWav(recording) {
    const decoder = new OfflineAudioContext(1, 1, sampleRate);
    const decoded = await decoder.decodeAudioData(await recording.arrayBuffer());
    const mixer = new OfflineAudioContext(1, decoded.length, sampleRate);
    const source = mixer.createBufferSource();
    source.buffer = decoded;
    source.connect(mixer.destination);
    source.start();
    const pcm = (await mixer.startRendering()).getChannelData(0);
    return pcm.subarray(0, sampleRate * maxRecordingMs / 1000);
}

function encodeWav(pcm) {
    const buffer = new ArrayBuffer(44 + pcm.length * 2);
    const view = new DataView(buffer);
    view.setUint32(0, 0x52494646); // RIFF
    view.setUint32(4, buffer.byteLength - 8, true);
    view.setUint32(8, 0x57415645); // WAVE
    view.setUint32(12, 0x666d7420); // fmt
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    view.setUint32(36, 0x64617461); // data
    view.setUint32(40, pcm.length * 2, true);
    pcm.forEach((sample, index) => {
        const clipped = Math.max(-1, Math.min(1, sample));
        view.setInt16(44 + index * 2, Math.round(clipped * (clipped < 0 ? 32768 : 32767)), true);
    });
    return buffer;
}

function localRequest(port, path, signal, body) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机语音端口无效');
    return fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET', body, signal,
        redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
}

function readyPort(logs, pid) {
    if (!Number.isInteger(pid) || pid < 1) return 0;
    for (const line of (logs || []).slice().reverse()) {
        const match = /^CADT_VOICE_READY (\d+) (\d{1,5})$/.exec(line);
        if (match && Number(match[1]) === pid) {
            const port = Number(match[2]);
            if (port >= 1 && port <= 65535) return port;
        }
    }
    return 0;
}

async function prepareEngine(cadt, signal) {
    signal.throwIfAborted();
    try {
        await cadt.startService(serviceId);
    } catch (error) {
        throw new Error(`无法启动本机语音引擎，请确认已导入 Windows x64 完整包（${error.message}）`);
    }
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
        signal.throwIfAborted();
        const status = await cadt.getServiceStatus(serviceId);
        if (status.state === 'failed') throw new Error('本机语音引擎启动失败，请重新导入 Windows x64 完整包后重试');
        const port = status.state === 'running' ? readyPort(await cadt.getServiceLogs(serviceId), status.pid) : 0;
        if (port) {
            const response = await localRequest(port, '/health', AbortSignal.any([signal, AbortSignal.timeout(6000)]))
                .catch(error => {
                    signal.throwIfAborted();
                    throw new Error('无法访问本机语音引擎，请检查 WebView2 的本地网络权限', {cause: error});
                });
            if (!response.ok) throw new Error('本机语音引擎未就绪，请重试');
            return port;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('本机语音引擎加载超时，请重试');
}

async function transcribeOffline(wav, port, signal) {
    const response = await localRequest(port, '/inference', AbortSignal.any([signal, AbortSignal.timeout(120000)]), wav);
    if (response.status === 429) throw new Error('本机语音引擎正在处理另一段录音，请稍后重试');
    if (!response.ok) throw new Error(`本机识别服务返回 HTTP ${response.status}`);
    return response.text();
}

function recordingPreferences(root) {
    try {
        return JSON.parse(root.dataset.voiceInputPreferences || '{}') || {};
    } catch {
        // 旧版宿主没有语音设置；属性异常时也使用离线默认值。
        return {};
    }
}

async function encodeRecordingForBackend(wav, signal) {
    const bytes = new Uint8Array(await wav.arrayBuffer());
    signal.throwIfAborted();
    let binary = '';
    for (let start = 0; start < bytes.length; start += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
    }
    return btoa(binary);
}

async function prepareMcpRecording(prefs, backend) {
    if (!prefs.mcpTool) throw new Error('请在设置 → AI 助手选择 MCP 转写工具');
    if (!backend?.MCPRecordingTools || !backend?.MCPTranscribeRecording) {
        throw new Error('当前应用版本不支持麦克风录音走 MCP');
    }
    const tools = await backend.MCPRecordingTools();
    if (!tools?.includes(prefs.mcpTool)) throw new Error('MCP 转写工具未就绪，请在设置中检查');
    return async (wav, signal) => backend.MCPTranscribeRecording(prefs.mcpTool, await encodeRecordingForBackend(wav, signal));
}

async function prepareProviderRecording(backend) {
    if (!backend?.WebToolsConfigGet || !backend?.ExternalASRRecording) {
        throw new Error('请更新 CaDt-DataLens 后使用服务商转写');
    }
    const config = await backend.WebToolsConfigGet();
    // 服务提供商可配置多家：语音识别绑定的那一家（capabilities.asr.providerId）
    // 必须已启用且配了 Key；旧单份配置形状（enabled/apiKeySet/baseUrl）仍兼容读。
    const asrCap = config?.capabilities?.asr;
    const bound = asrCap?.mode === 'provider'
        ? (config.providers || []).find((p) => p && p.id === asrCap.providerId)
        : null;
    const ready = bound
        ? (bound.enabled === true && bound.apiKeySet === true)
        : (config?.enabled === true && config.apiKeySet === true && asrCap?.mode === 'provider');
    if (!ready) {
        throw new Error('请在外部工具中启用服务提供商、填写 API Key，并将语音识别来源设为服务提供商');
    }
    const baseUrl = (bound && bound.baseUrl) || config.baseUrl || config.defaultBaseUrl;
    const destination = new URL(baseUrl);
    if (!['http:', 'https:'].includes(destination.protocol) || destination.username || destination.password) {
        throw new Error('服务商基础地址无效');
    }
    const transcribeWav = async (wav, signal) => {
        const audio = await encodeRecordingForBackend(wav, signal);
        signal.throwIfAborted();
        const result = await backend.ExternalASRRecording(baseUrl, audio);
        return String(result?.text ?? '');
    };
    return {transcribeWav, host: destination.host, origin: destination.origin};
}

async function transcribe(recording, job) {
    const signal = job.controller.signal;
    const pcm = await recordingToWav(recording);
    signal.throwIfAborted();
    if (!hasRecordingSpeech(pcm)) throw new Error('没有检测到说话，请再试一次');
    const wav = new Blob([encodeWav(pcm)], {type: 'audio/wav'});
    const text = (await job.transcribeWav(wav, signal)).trim();
    return job.prefs.chinesePunctuation === false ? text : normalizeChinesePunctuation(text);
}

function normalizeChinesePunctuation(text) {
    const fullWidth = {',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；'};
    // 先跳过网址、反引号内的代码和数字内部的分隔符，再逐句统一标点。
    const tokens = /`[^`\r\n]*`|https?:\/\/[^\s\p{Script=Han}，。！？；：、<>"`]*[A-Za-z0-9#/_=%+\-]|(?<=[A-Za-z0-9])\.(?=[A-Za-z0-9])|(?<=\d)[,:](?=\d)|\.{2,}|(?:(?<end>[.?!]+|[。！？\r\n]+)|(?<separator>[,;:]))[ \t]*/giu;
    const result = [];
    const marks = [];
    let sentenceStart = 0;
    function appendSentence(end) {
        if (/\p{Script=Han}/u.test(text.slice(sentenceStart, end))) {
            for (const mark of marks) {
                result.push(text.slice(sentenceStart, mark.start).replace(/[ \t]+$/, ''), mark.value);
                sentenceStart = mark.end;
            }
        }
        result.push(text.slice(sentenceStart, end));
        sentenceStart = end;
        marks.length = 0;
    }
    for (const match of text.matchAll(tokens)) {
        const {end, separator} = match.groups;
        const punctuation = separator || (end && /^[.?!]/.test(end) ? end : '');
        if (punctuation) marks.push({
            start: match.index,
            end: match.index + match[0].length,
            value: Array.from(punctuation, char => fullWidth[char]).join(''),
        });
        if (end) appendSentence(match.index + match[0].length);
    }
    appendSentence(text.length);
    return result.join('');
}

// 只在两个拉丁/数字词边界之间补空格，中文和标点原样插入。
function withWordSpacing(text, before, after) {
    const headSpace = /[\p{Script=Latin}0-9]$/u.test(before) && /^[\p{Script=Latin}0-9]/u.test(text);
    const tailSpace = /[\p{Script=Latin}0-9]$/u.test(text) && /^[\p{Script=Latin}0-9]/u.test(after);
    return (headSpace ? ' ' : '') + text + (tailSpace ? ' ' : '');
}

function draftInsertionAnchor(value, anchor, focused) {
    if (!focused || !anchor) return {value, start: value.length, end: value.length};
    return !anchor.changed && value === anchor.value ? anchor : null;
}

function insertDraft(input, anchor, text) {
    const insertion = withWordSpacing(text, anchor.value.slice(0, anchor.start), anchor.value.slice(anchor.end));
    input.focus();
    input.setSelectionRange(anchor.start, anchor.end);
    // insertText 走浏览器的撤销栈。兼容不支持该操作的 WebView。
    if (document.activeElement !== input || !document.execCommand('insertText', false, insertion)) {
        input.setRangeText(insertion, anchor.start, anchor.end, 'end');
        input.dispatchEvent(new Event('input', {bubbles: true}));
    }
}

function sampleRms(samples) {
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    return samples.length ? Math.sqrt(energy / samples.length) : 0;
}

function microphoneLevel(samples) {
    return Math.min(1, Math.max(0, (sampleRms(samples) - 0.005) * 5));
}

function hasRecordingSpeech(pcm) {
    // 短促的敲击不算说话；累计至少 120 ms 有声采样才交给转写。
    const frame = sampleRate / 50;
    let voicedFrames = 0;
    for (let start = 0; start + frame <= pcm.length; start += frame) {
        if (sampleRms(pcm.subarray(start, start + frame)) >= speechRms && ++voicedFrames === 6) return true;
    }
    return false;
}

function observeSilence(state, rms, now) {
    if (rms >= speechRms) {
        state.lastVoiceAt = now;
        return false;
    }
    return state.lastVoiceAt !== null && now - state.lastVoiceAt >= silenceMs;
}

function drawWaveform(canvas) {
    const width = 96;
    const height = 24;
    const bars = new Float32Array(24);
    const scale = window.devicePixelRatio || 1;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const draw = canvas.getContext('2d');
    if (!draw) return;
    draw.scale(scale, scale);
    draw.fillStyle = getComputedStyle(canvas).color;
    return (samples) => {
        bars.copyWithin(0, 1);
        bars[bars.length - 1] = microphoneLevel(samples);
        draw.clearRect(0, 0, width, height);
        draw.beginPath();
        bars.forEach((level, index) => {
            const barHeight = 4 + level * 16;
            draw.roundRect(index * 4 + 1, (height - barHeight) / 2, 2, barHeight, 1);
        });
        draw.fill();
    };
}

function monitorMicrophone(stream, onSamples) {
    const audio = new AudioContext();
    const source = audio.createMediaStreamSource(stream);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
        if (audio.state !== 'running') return;
        analyser.getFloatTimeDomainData(samples);
        onSamples(samples);
    }, 50);

    void audio.resume().catch(error => console.warn('无法读取录音电平', error));
    return () => {
        clearInterval(timer);
        source.disconnect();
        void audio.close().catch(error => console.warn('无法关闭录音电平监测', error));
    };
}

function recordingDuration(ms) {
    const seconds = Math.min(60, Math.floor(ms / 1000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function isVoiceShortcut(event) {
    return !event.isComposing && event.keyCode !== 229 && event.code === 'Space'
        && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
}

function voiceHoldAction(event) {
    const modifier = event.key === 'Control' || event.key === 'Alt';
    if (event.type === 'keyup') {
        return modifier && (!event.ctrlKey || !event.altKey) ? 'release' : '';
    }
    if (!modifier || event.isComposing || event.keyCode === 229
        || event.shiftKey || event.metaKey || event.getModifierState?.('AltGraph')) return 'cancel';
    return !event.repeat && event.ctrlKey && event.altKey ? 'start' : '';
}

function bindVoiceHold({canStart, start, stop}, signal) {
    let timer = 0;
    const on = {signal, capture: true};
    function clearHold() {
        clearTimeout(timer);
        timer = 0;
    }
    const cancel = () => { clearHold(); stop(true); };
    const release = () => { clearHold(); stop(false); };
    function onKey(event) {
        if (!event.isTrusted) return;
        if (event.type === 'keydown' && event.key === 'Escape') { clearHold(); return; }
        switch (voiceHoldAction(event)) {
            case 'start':
                if (!timer && canStart()) {
                    // 给现有 Ctrl+Alt+字母 快捷键留出触发时间。
                    timer = setTimeout(() => {
                        timer = 0;
                        if (canStart()) start();
                    }, holdDelayMs);
                }
                break;
            case 'release': release(); break;
            case 'cancel': cancel(); break;
        }
    }
    window.addEventListener('keydown', onKey, on);
    window.addEventListener('keyup', onKey, on);
    window.addEventListener('blur', cancel, {signal});
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); }, {signal});
    signal.addEventListener('abort', clearHold, {once: true});
}

function bindVoiceToggle(input, button, {allowed, toggle, cancel}, signal) {
    const on = {signal, capture: true};
    button.addEventListener('mousedown', event => {
        if (document.activeElement === input) event.preventDefault();
    }, {signal});
    input.addEventListener('keydown', event => {
        if (!event.isTrusted || !isVoiceShortcut(event) || !allowed()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) toggle();
    }, on);
    const cancelOnEscape = event => {
        if (event.key !== 'Escape' || event.isComposing || !cancel()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    input.addEventListener('keydown', cancelOnEscape, on);
    button.addEventListener('keydown', cancelOnEscape, on);
}

function requestVoiceAction(dialog, {heading, message, action, cancel}, signal) {
    if (signal.aborted) return Promise.resolve(false);
    dialog.querySelector('h2').textContent = heading;
    dialog.querySelector('p').textContent = message;
    dialog.querySelector('[value="yes"]').textContent = action;
    dialog.querySelector('[value="no"]').textContent = cancel;
    dialog.returnValue = '';
    return new Promise(resolve => {
        const abort = () => dialog.close('no');
        signal.addEventListener('abort', abort, {once: true});
        dialog.addEventListener('close', () => {
            signal.removeEventListener('abort', abort);
            resolve(!signal.aborted && dialog.returnValue === 'yes');
        }, {once: true});
        dialog.showModal();
    });
}

function voiceConsent() {
    // 每个 WebView 配置只记最近同意的来源。设置切换至其他来源时重新确认。
    let cached = '';
    return {
        get() {
            try {
                return localStorage.getItem(voiceConsentKey) || cached;
            } catch {
                // 禁用存储时仅在当前窗口记住同意。
                return cached;
            }
        },
        remember(origin) {
            cached = origin;
            try {
                localStorage.setItem(voiceConsentKey, origin);
            } catch (error) {
                console.warn('语音上传同意仅在当前窗口有效', error);
            }
        },
    };
}

function createVoiceDialog() {
    const dialog = document.createElement('dialog');
    dialog.className = 'offline-voice-dialog';
    dialog.setAttribute('aria-labelledby', 'offline-voice-dialog-title');
    dialog.setAttribute('aria-describedby', 'offline-voice-dialog-message');
    dialog.innerHTML = [
        '<h2 id="offline-voice-dialog-title"></h2><p id="offline-voice-dialog-message"></p>',
        '<form method="dialog"><button class="dlg-btn" value="no" autofocus></button>',
        '<button class="dlg-btn primary" value="yes"></button></form>',
    ].join('');
    dialog.querySelector('[value="yes"]').addEventListener('click', event => {
        if (!event.isTrusted) event.preventDefault();
    });
    document.body.appendChild(dialog);
    return dialog;
}

function showVoiceError(body) {
    const center = window.__lens?.messageCenter;
    if (typeof center?.add === 'function') {
        // 旧版宿主只识别 toast，新版用 toastOnly 避免留下历史消息。
        center.add({kind: 'error', title: '语音输入', body}, {toast: true, toastOnly: true});
    } else {
        console.warn('语音输入：' + body);
    }
}

async function openMicrophoneSettings() {
    try {
        if (!window.runtime?.BrowserOpenURL) throw new Error('系统设置入口不可用');
        await window.runtime.BrowserOpenURL('ms-settings:privacy-microphone');
    } catch {
        showVoiceError('请打开 Windows 设置 → 隐私和安全性 → 麦克风');
    }
}

function handleRecording(stream, job, handlers) {
    const {signal} = job.controller;
    signal.addEventListener('abort', () => stream.getTracks().forEach(track => track.stop()), {once: true});
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    const on = {signal};
    recorder.addEventListener('dataavailable', event => {
        if (event.data.size) chunks.push(event.data);
    }, on);
    recorder.addEventListener('error', () => handlers.fail(job, '麦克风录音失败'), on);
    recorder.addEventListener('stop', () => {
        if (job.phase !== 'transcribing') {
            handlers.fail(job, '麦克风录音意外停止');
            return;
        }
        void handlers.result(job, new Blob(chunks, {type: recorder.mimeType}));
    }, on);
    for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => handlers.fail(job, '麦克风已断开'), on);
    }
    recorder.start();
    job.stopRecording = () => {
        recorder.stop();
        stream.getTracks().forEach(track => track.stop());
    };
}

function createVoiceControls(anchorButton) {
    const button = document.createElement('button');
    const copy = document.createElement('button');
    const settings = document.createElement('button');
    const wave = document.createElement('canvas');
    const duration = document.createElement('span');
    const style = document.createElement('style');
    button.id = 'offline-voice-input';
    button.dataset.voiceSettings = 'true';
    button.type = copy.type = settings.type = 'button';
    button.className = copy.className = settings.className = 'ai-pill';
    button.style.minWidth = '28px';
    button.style.paddingInline = '5px';
    wave.id = 'offline-voice-waveform';
    wave.setAttribute('aria-hidden', 'true');
    wave.style.cssText = 'width:96px;height:24px;min-width:32px;flex:0 1 auto;color:var(--muted);pointer-events:none';
    copy.textContent = '复制转写';
    settings.textContent = '打开麦克风设置';
    duration.className = 'offline-voice-status';
    duration.id = 'offline-voice-duration';
    duration.title = '已录音时长';
    duration.setAttribute('aria-hidden', 'true');
    style.textContent = voiceStyles;
    document.head.appendChild(style);
    anchorButton.before(copy, settings, duration, wave, button);
    const dialog = createVoiceDialog();
    return {button, copy, settings, wave, duration, dialog, dispose: () => {
        for (const element of [button, copy, settings, duration, wave, dialog, style]) element.remove();
    }};
}

async function prepareTranscriber(job, cadt, dialog, consent) {
    const {prefs, controller: {signal}} = job;
    if (prefs.source === 'mcp') {
        return prepareMcpRecording(prefs, window.__backend);
    }
    if (prefs.source === 'provider') {
        if (document.documentElement.dataset.voiceInputVerifiedProvider !== 'true') {
            throw new Error('请更新 CaDt-DataLens 后使用服务商转写');
        }
        const provider = await prepareProviderRecording(window.__backend);
        signal.throwIfAborted();
        if (consent.get() !== provider.origin) {
            const accepted = await requestVoiceAction(dialog, {
                heading: '允许向服务商上传录音？',
                message: `停录后会将整段音频发送到 ${provider.origin} 转写，可能产生服务费。本次同意将用于该服务商的后续录音。`,
                action: '同意并录音',
                cancel: '取消',
            }, signal);
            if (!accepted) return null;
            consent.remember(provider.origin);
        }
        job.providerHost = provider.host;
        return provider.transcribeWav;
    }
    const port = await prepareEngine(cadt, signal);
    return (wav, requestSignal) => transcribeOffline(wav, port, requestSignal);
}

function watchRecording(job, stream, controls, finish) {
    const start = performance.now();
    const updateDuration = () => { controls.duration.textContent = recordingDuration(performance.now() - start); };
    updateDuration();
    const clock = setInterval(updateDuration, 250);
    const max = setTimeout(() => finish(job), maxRecordingMs);
    let stopMonitor;
    try {
        const draw = drawWaveform(controls.wave);
        const silence = {lastVoiceAt: null};
        stopMonitor = monitorMicrophone(stream, samples => {
            if (!controls.wave.classList.contains('hidden')) draw?.(samples);
            if (observeSilence(silence, sampleRms(samples), performance.now())) finish(job);
        });
    } catch (error) {
        console.warn('无法监测录音电平', error);
    }
    job.stopMonitoring = () => {
        clearTimeout(max);
        clearInterval(clock);
        stopMonitor?.();
        job.stopMonitoring = null;
    };
    return !!stopMonitor;
}

function mount(cadt) {
    const input = document.getElementById('ai-input');
    const anchorButton = document.getElementById('ai-stop');
    if (!input || !anchorButton?.parentElement) return;
    const panel = input.closest('#ai-panel');
    const controls = createVoiceControls(anchorButton);
    const {button, copy, settings, wave, duration, dialog} = controls;
    const lifetime = new AbortController();
    const on = {signal: lifetime.signal};
    const consent = voiceConsent();
    let active = null;
    let pendingText = '';
    let composing = false;
    let microphoneBlocked = false;

    function refresh() {
        const phase = active?.phase;
        const prefs = recordingPreferences(document.documentElement);
        const recording = phase === 'recording';
        const label = {
            preparing: '正在准备语音引擎，点击取消',
            recording: active?.providerHost
                ? `正在录音，点击停止并上传至 ${active.providerHost} 转写`
                : '正在录音，点击停止并转写',
            transcribing: '正在转写，点击取消',
        }[phase] || {mcp: 'MCP 语音输入', provider: '服务商语音输入，停录后上传音频'}[prefs.source] || '离线语音输入';
        button.innerHTML = recording ? stopIcon : phase ? busyIcons : micIcon;
        const keys = prefs.holdToRecord === true ? `${voiceShortcut} / 按住 Ctrl+Alt` : voiceShortcut;
        button.dataset.tip = phase ? label : `${label}（${keys}）`;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-keyshortcuts', 'Control+Shift+Space');
        button.setAttribute('aria-pressed', String(recording));
        button.setAttribute('aria-busy', String(phase === 'preparing' || phase === 'transcribing'));
        button.classList.toggle('active', !!phase);
        button.style.color = recording ? 'var(--danger, #e05252)' : '';
        button.style.background = recording ? 'color-mix(in srgb, var(--danger, #e05252) 12%, transparent)' : '';
        button.classList.toggle('hidden', prefs.enabled === false);
        copy.classList.toggle('hidden', prefs.enabled === false || !pendingText);
        settings.classList.toggle('hidden', prefs.enabled === false || !!phase || !microphoneBlocked);
        wave.classList.toggle('hidden', !recording || !active?.hasWaveform || prefs.waveform === false);
        duration.classList.toggle('hidden', !recording);
    }

    function end(job, message) {
        if (!job || active !== job) return;
        active = null;
        job.stopMonitoring?.();
        job.controller.abort();
        refresh();
        if (message) showVoiceError(message);
    }

    function finish(job) {
        if (active !== job || job.phase !== 'recording') return;
        job.phase = 'transcribing';
        job.stopMonitoring?.();
        try {
            job.stopRecording();
            refresh();
        } catch {
            end(job, '麦克风录音意外停止，请重试');
        }
    }

    async function onResult(job, recording) {
        try {
            if (!recording.size) throw new Error('录音为空，请再说一次');
            const text = await transcribe(recording, job);
            if (active !== job) return;
            if (!text) throw new Error('没有识别到内容，请再说一次');
            const {host, sessionId} = job;
            const anchor = draftInsertionAnchor(input.value, job.anchor, document.activeElement === input);
            if (anchor && !job.sessionChanged && !composing && host.isOpen() && !input.disabled && !input.readOnly
                && host.bridgeComposerExpandState(sessionId)?.ok) {
                insertDraft(input, anchor, text);
            } else {
                pendingText = text;
            }
            end(job);
        } catch (error) {
            end(job, error?.name === 'TimeoutError' ? '语音转写超时' : (error?.message || '语音转写失败，请重试'));
        }
    }

    const canUseVoice = () => !composing && !dialog.open && !input.disabled && !input.readOnly
        && recordingPreferences(document.documentElement).enabled !== false && window.__lens?.aiPanel?.isOpen();

    async function start(hold = false) {
        const prefs = recordingPreferences(document.documentElement);
        const host = window.__lens?.aiPanel;
        const sessionId = host?.bridgeGetState?.()?.viewingSessionId;
        if (active || !sessionId || !canUseVoice()) return;
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function') {
            showVoiceError('当前 WebView2 无法访问麦克风');
            return;
        }
        const anchor = document.activeElement === input
            ? {value: input.value, start: input.selectionStart, end: input.selectionEnd, changed: false}
            : null;
        const job = {anchor, host, sessionId, prefs, hold, controller: new AbortController(), phase: 'preparing'};
        active = job;
        refresh();
        const {signal} = job.controller;
        const off = host.bridgeOnSessionSwitch(() => {
            if (job.phase === 'transcribing') job.sessionChanged = true;
            else end(job);
        });
        signal.addEventListener('abort', off, {once: true});
        try {
            job.transcribeWav = await prepareTranscriber(job, cadt, dialog, consent);
            if (!job.transcribeWav) { end(job); return; }
            signal.throwIfAborted();
            const stream = await navigator.mediaDevices.getUserMedia({audio: true});
            if (signal.aborted) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            microphoneBlocked = false;
            handleRecording(stream, job, {fail: end, result: onResult});
            job.phase = 'recording';
            job.hasWaveform = watchRecording(job, stream, controls, finish);
            refresh();
        } catch (error) {
            if (active !== job) return;
            if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
                microphoneBlocked = true;
                end(job, '麦克风权限被拒绝。请打开麦克风设置，允许桌面应用访问后重试。');
                return;
            }
            const hint = {
                NotFoundError: '未检测到麦克风',
                NotReadableError: '麦克风无法使用，可能被其他应用占用',
            }[error?.name] || error?.message || '无法开始录音，请重试';
            end(job, hint);
        }
    }

    window.addEventListener('cadt-voice-input-settings', () => {
        const prefs = recordingPreferences(document.documentElement);
        if (active && (prefs.enabled === false || prefs.source !== active.prefs.source
            || (active.hold && active.phase !== 'transcribing' && prefs.holdToRecord !== true)
            || (prefs.source === 'mcp' && prefs.mcpTool !== active.prefs.mcpTool))) end(active);
        else refresh();
    }, on);
    button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (active?.phase === 'recording') finish(active);
        else if (active) end(active);
        else void start();
    }, on);
    settings.addEventListener('click', openMicrophoneSettings, on);
    copy.addEventListener('click', async () => {
        const text = pendingText;
        try {
            if (window.__backend?.CopyText) await window.__backend.CopyText(text);
            else await navigator.clipboard.writeText(text);
            if (pendingText === text) pendingText = '';
            refresh();
        } catch {
            showVoiceError('暂时无法复制转写文字，请再试一次');
        }
    }, on);
    input.addEventListener('input', () => { if (active?.anchor) active.anchor.changed = true; }, on);
    input.addEventListener('compositionstart', () => { composing = true; }, on);
    input.addEventListener('compositionend', () => { composing = false; }, on);
    bindVoiceToggle(input, button, {
        allowed: canUseVoice,
        toggle: () => {
            if (active?.phase === 'recording') finish(active);
            else if (!active) void start();
        },
        cancel: () => { if (!active) return false; end(active); return true; },
    }, lifetime.signal);
    bindVoiceHold({
        canStart: () => !active && document.activeElement === input && canUseVoice()
            && recordingPreferences(document.documentElement).holdToRecord === true,
        start: () => void start(true),
        stop: cancelled => {
            if (!active?.hold || active.phase === 'transcribing') return;
            if (!cancelled && active.phase === 'recording') finish(active);
            else end(active);
        },
    }, lifetime.signal);
    // 面板折叠时停止录音。已提交给本机的转写可以完成，文字留在「复制转写」。
    const visibility = new MutationObserver(() => {
        if (active && active.phase !== 'transcribing' && !active.host.isOpen()) end(active);
    });
    if (panel) visibility.observe(panel, {attributes: true, attributeFilter: ['class']});
    const dispose = () => {
        end(active);
        lifetime.abort();
        visibility.disconnect();
        controls.dispose();
    };
    window.addEventListener('pagehide', dispose, on);
    refresh();
    return dispose;
}

module.exports = {
    apply(cadt) {
        const dir = cadt.getPluginDir().replace(/[\\/]+$/, '');
        cadt.registerService({
            id: serviceId,
            exe: dir + '/runtime/cadt-voice.exe',
            healthURL: 'http://127.0.0.1:{PORT}/health',
            ports: [{env: 'CADT_VOICE_PORT', health: true}],
        });
        cadt.effect(() => mount(cadt));
    },
};
