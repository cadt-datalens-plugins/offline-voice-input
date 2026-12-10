// 语音输入：录音经本机 Whisper、MCP 工具或服务商转写，再插回原草稿。
// 插件卸载、关闭面板或切换会话时释放麦克风。离线模式只在内存中传递录音。

const serviceId = 'speech';
const sampleRate = 16000;
const maxRecordingMs = 60000;
const micIcon = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><rect x="6" y="2" width="4" height="8" rx="2"/><path d="M4 7v1a4 4 0 0 0 8 0V7m-4 5v2m-2 0h4"/></svg>';
const stopIcon = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.3" fill="currentColor"/></svg>';
const busyIcons = '<svg class="voice-spinner" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="5" opacity=".24"/><path d="M8 3a5 5 0 0 1 5 5"/></svg>'
    + '<svg class="voice-cancel" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M5 5l6 6m0-6-6 6"/></svg>';
const busyStyles = `
    #offline-voice-input .voice-cancel,
    #offline-voice-input:is(:hover, :focus-visible) .voice-spinner { display: none; }
    #offline-voice-input:is(:hover, :focus-visible) .voice-cancel { display: block; }
    @media (prefers-reduced-motion: no-preference) {
        #offline-voice-input .voice-spinner { animation: cadt-voice-loading .85s linear infinite; }
    }
    @keyframes cadt-voice-loading { to { transform: rotate(360deg); } }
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
    return new Blob([encodeWav(pcm.subarray(0, sampleRate * maxRecordingMs / 1000))], {type: 'audio/wav'});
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
    if (!backend?.WebToolsConfigGet || !backend?.ExternalASR) {
        throw new Error('当前应用版本不支持服务商转写');
    }
    const config = await backend.WebToolsConfigGet();
    if (config?.enabled !== true || config.apiKeySet !== true || config.capabilities?.asr?.mode !== 'provider') {
        throw new Error('请在外部工具中启用服务提供商、填写 API Key，并将语音识别来源设为服务提供商');
    }
    const destination = new URL(config.baseUrl || config.defaultBaseUrl);
    const transcribeWav = async (wav, signal) => {
        const audio = await encodeRecordingForBackend(wav, signal);
        const current = await backend.WebToolsConfigGet();
        if (new URL(current.baseUrl || current.defaultBaseUrl).href !== destination.href) {
            throw new Error('服务商地址已改变，请重新录音');
        }
        signal.throwIfAborted();
        const result = await backend.ExternalASR('voice-input.wav', '', audio);
        return String(result?.text ?? '');
    };
    return {transcribeWav, host: destination.host};
}

async function transcribe(recording, job) {
    const signal = job.controller.signal;
    const wav = await recordingToWav(recording);
    signal.throwIfAborted();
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

function microphoneLevel(samples) {
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    return Math.min(1, Math.max(0, (Math.sqrt(energy / samples.length) - 0.005) * 5));
}

function showWaveform(canvas, stream) {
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
    const audio = new AudioContext();
    const source = audio.createMediaStreamSource(stream);
    const analyser = audio.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let previous = -Infinity;
    let frame = 0;

    function render(now) {
        frame = requestAnimationFrame(render);
        if (now - previous < 45) return;
        previous = now;
        analyser.getFloatTimeDomainData(samples);
        bars.copyWithin(0, 1);
        bars[bars.length - 1] = microphoneLevel(samples);
        draw.clearRect(0, 0, width, height);
        draw.beginPath();
        bars.forEach((level, index) => {
            const barHeight = 4 + level * 16;
            draw.roundRect(index * 4 + 1, (height - barHeight) / 2, 2, barHeight, 1);
        });
        draw.fill();
    }

    void audio.resume().catch(error => console.warn('无法读取录音电平', error));
    frame = requestAnimationFrame(render);
    return () => {
        cancelAnimationFrame(frame);
        source.disconnect();
        void audio.close().catch(error => console.warn('无法关闭录音电平监测', error));
    };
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

function mount(cadt) {
    const input = document.getElementById('ai-input');
    const anchorButton = document.getElementById('ai-stop');
    if (!input || !anchorButton?.parentElement) return;
    const panel = input.closest('#ai-panel');
    const button = document.createElement('button');
    const copy = document.createElement('button');
    const wave = document.createElement('canvas');
    const style = document.createElement('style');
    const lifetime = new AbortController();
    const on = {signal: lifetime.signal};
    let active = null;
    let pendingText = '';
    let composing = false;

    button.id = 'offline-voice-input';
    button.dataset.voiceSettings = 'true';
    button.type = copy.type = 'button';
    button.className = copy.className = 'ai-pill';
    button.style.minWidth = '28px';
    button.style.paddingInline = '5px';
    wave.id = 'offline-voice-waveform';
    wave.setAttribute('aria-hidden', 'true');
    wave.style.cssText = 'width:96px;height:24px;min-width:32px;flex:0 1 auto;color:var(--muted);pointer-events:none';
    copy.textContent = '复制转写';
    style.textContent = busyStyles;
    document.head.appendChild(style);
    anchorButton.before(copy, wave, button);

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
        button.dataset.tip = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', String(recording));
        button.setAttribute('aria-busy', String(phase === 'preparing' || phase === 'transcribing'));
        button.classList.toggle('active', !!phase);
        button.style.color = recording ? 'var(--danger, #e05252)' : '';
        button.style.background = recording ? 'color-mix(in srgb, var(--danger, #e05252) 12%, transparent)' : '';
        button.classList.toggle('hidden', prefs.enabled === false);
        copy.classList.toggle('hidden', prefs.enabled === false || !pendingText);
        wave.classList.toggle('hidden', !recording || !active?.stopWaveform || prefs.waveform === false);
    }

    function end(job, message) {
        if (!job || active !== job) return;
        active = null;
        clearTimeout(job.timer);
        job.stopWaveform?.();
        job.controller.abort();
        refresh();
        if (message) cadt.flash(message);
    }

    function finish(job) {
        job.phase = 'transcribing';
        clearTimeout(job.timer);
        job.stopWaveform?.();
        job.stopWaveform = null;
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
                end(job, '转写已插入草稿');
            } else {
                pendingText = text;
                end(job, '转写完成，点击输入区旁的「复制转写」取回文字');
            }
        } catch (error) {
            end(job, error.name === 'TimeoutError' ? '语音转写超时' : `语音输入：${error.message}`);
        }
    }

    async function start() {
        const prefs = recordingPreferences(document.documentElement);
        const host = window.__lens?.aiPanel;
        const sessionId = host?.bridgeGetState?.()?.viewingSessionId;
        if (prefs.enabled === false || !sessionId || composing || input.disabled || input.readOnly) return;
        if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder !== 'function') {
            cadt.flash('当前 WebView2 无法访问麦克风');
            return;
        }
        const anchor = document.activeElement === input
            ? {value: input.value, start: input.selectionStart, end: input.selectionEnd, changed: false}
            : null;
        const job = {anchor, host, sessionId, prefs, controller: new AbortController(), phase: 'preparing'};
        active = job;
        refresh();
        const {signal} = job.controller;
        const off = host.bridgeOnSessionSwitch(() => {
            if (job.phase === 'transcribing') job.sessionChanged = true;
            else end(job, '会话已切换，录音已取消');
        });
        signal.addEventListener('abort', off, {once: true});
        try {
            if (prefs.source === 'mcp') {
                job.transcribeWav = await prepareMcpRecording(prefs, window.__backend);
            } else if (prefs.source === 'provider') {
                const provider = await prepareProviderRecording(window.__backend);
                job.transcribeWav = provider.transcribeWav;
                job.providerHost = provider.host;
            } else {
                const port = await prepareEngine(cadt, signal);
                job.transcribeWav = (wav, requestSignal) => transcribeOffline(wav, port, requestSignal);
            }
            signal.throwIfAborted();
            const stream = await navigator.mediaDevices.getUserMedia({audio: true});
            if (signal.aborted) {
                stream.getTracks().forEach(track => track.stop());
                return;
            }
            handleRecording(stream, job, {fail: end, result: onResult});
            job.phase = 'recording';
            try {
                job.stopWaveform = showWaveform(wave, stream);
            } catch (error) {
                console.warn('无法显示录音声波', error);
            }
            job.timer = setTimeout(() => finish(job), maxRecordingMs);
            refresh();
        } catch (error) {
            const hint = {
                NotAllowedError: '请在 Windows 隐私设置中允许桌面应用访问麦克风',
                NotFoundError: '未检测到麦克风',
                NotReadableError: '麦克风无法使用，可能被其他应用占用',
            }[error.name] || error.message;
            end(job, `语音输入：${hint}`);
        }
    }

    button.addEventListener('mousedown', event => {
        if (document.activeElement === input) event.preventDefault();
    }, on);
    window.addEventListener('cadt-voice-input-settings', () => {
        const prefs = recordingPreferences(document.documentElement);
        if (active && (prefs.enabled === false || prefs.source !== active.prefs.source
            || (prefs.source === 'mcp' && prefs.mcpTool !== active.prefs.mcpTool))) end(active);
        else refresh();
    }, on);
    button.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (active?.phase === 'recording') finish(active);
        else if (active) end(active, '语音输入已取消');
        else void start();
    }, on);
    copy.addEventListener('click', async () => {
        const text = pendingText;
        try {
            if (window.__backend?.CopyText) await window.__backend.CopyText(text);
            else await navigator.clipboard.writeText(text);
            if (pendingText === text) pendingText = '';
            refresh();
            cadt.flash('已复制转写文字');
        } catch {
            cadt.flash('暂时无法复制转写文字，请再试一次');
        }
    }, on);
    input.addEventListener('input', () => { if (active?.anchor) active.anchor.changed = true; }, on);
    input.addEventListener('compositionstart', () => { composing = true; }, on);
    input.addEventListener('compositionend', () => { composing = false; }, on);
    const cancelOnEscape = event => {
        if (event.key !== 'Escape' || event.isComposing || !active) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        end(active, '语音输入已取消');
    };
    for (const target of [input, button]) {
        target.addEventListener('keydown', cancelOnEscape, {...on, capture: true});
    }
    // 面板折叠时停止录音。已提交给本机的转写可以完成，文字留在「复制转写」。
    const visibility = new MutationObserver(() => {
        if (active && active.phase !== 'transcribing' && !active.host.isOpen()) end(active);
    });
    if (panel) visibility.observe(panel, {attributes: true, attributeFilter: ['class']});
    const dispose = () => {
        end(active);
        lifetime.abort();
        visibility.disconnect();
        button.remove();
        copy.remove();
        wave.remove();
        style.remove();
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
