import {
  capturePhoneCameraFrame,
  hapticTap,
  isNativeAndroid,
  loadSettingJson,
  LocalSpeechInput,
  playTone,
  saveSettingJson,
  StreamingLocalTts,
} from './native-bridge.js';
import { LocalMemoryPreview } from './memory-preview.js';
import {
  askViaPcProxy,
  askVlmStreaming,
  checkWatchDirect,
  fetchPcBridgeFrames,
  needsVisualContext,
  parseVoiceCommand,
} from './vlm-client.js';

const CONFIG_KEY = 'first_sight_app_config_v1';
const DEFAULT_CONFIG = {
  execMode: 'phone-direct',
  cameraSource: 'pc-bridge',
  bridgeUrl: 'http://192.168.137.1:8890',
  bridgeToken: 'hjl',
  vlmBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  vlmApiKey: '',
  vlmModel: 'qwen3.8-flash',
  ttsRate: 1.15,
};

const $ = (id) => document.getElementById(id);

const tts = new StreamingLocalTts();
const speechIn = new LocalSpeechInput();
const memoryPreview = new LocalMemoryPreview();

let config = { ...DEFAULT_CONFIG };
let busy = false;
let currentAbort = null;
let watchTimer = null;
let watchTarget = '';
let watchLastEtag = '';
let watchLastAlertAt = 0;

function setConnPill(status, label) {
  const pill = $('conn-pill');
  pill.className = `status-pill ${status || ''}`;
  $('conn-label').textContent = label;
}

function setSurface(mode, title, question = undefined, body = undefined, latency = undefined) {
  $('blind-surface').className = `blind-surface ${mode || ''}`;
  $('blind-state').textContent = title;
  if (question !== undefined) {
    const qEl = $('blind-question');
    if (question) {
      qEl.textContent = question;
      qEl.hidden = false;
    } else {
      qEl.hidden = true;
    }
  }
  if (body !== undefined) {
    $('blind-text').textContent = body;
  }
  if (latency !== undefined) {
    const lEl = $('blind-latency');
    if (latency) {
      lEl.textContent = latency;
      lEl.hidden = false;
    } else {
      lEl.hidden = true;
    }
  }
}

function updateModeStatusLabel() {
  const camTag = config.cameraSource === 'pc-bridge' ? '三摄桥接' : '手机相机';
  if (config.execMode === 'phone-direct') {
    if (!config.vlmApiKey) {
      setConnPill('warn', `请填 API Key · ${camTag}`);
    } else {
      setConnPill('', `手机直连 · ${camTag}`);
    }
  } else {
    setConnPill('', `电脑代理 · 本地播报`);
  }
}

function syncSettingsForm() {
  $('cfg-exec-mode').value = config.execMode;
  $('cfg-camera-source').value = config.cameraSource;
  $('cfg-bridge-url').value = config.bridgeUrl;
  $('cfg-bridge-token').value = config.bridgeToken;
  $('cfg-vlm-url').value = config.vlmBaseUrl;
  $('cfg-vlm-key').value = config.vlmApiKey;
  $('cfg-vlm-model').value = config.vlmModel;
  $('cfg-tts-rate').value = String(config.ttsRate);
  $('tts-rate-val').textContent = Number(config.ttsRate).toFixed(2);
  tts.setRate(config.ttsRate);
  updateModeStatusLabel();
}

function stopWatch() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  watchTarget = '';
  watchLastEtag = '';
  $('blind-watch-tag').hidden = true;
}

function startWatch(target) {
  stopWatch();
  watchTarget = target;
  watchLastAlertAt = 0;
  const tag = $('blind-watch-tag');
  tag.textContent = `持续关注中：${target}`;
  tag.hidden = false;

  const tick = async () => {
    if (!watchTarget || busy) return;
    try {
      if (config.execMode === 'phone-direct' && config.cameraSource === 'pc-bridge') {
        const res = await fetchPcBridgeFrames(config.bridgeUrl, config.bridgeToken, watchLastEtag);
        if (res.unchanged || !res.frames?.length) return;
        watchLastEtag = res.etag || '';
        const check = await checkWatchDirect({
          vlmBaseUrl: config.vlmBaseUrl,
          apiKey: config.vlmApiKey,
          model: config.vlmModel,
          target: watchTarget,
          frames: res.frames,
        });
        if (check.found && Date.now() - watchLastAlertAt > 12_000) {
          watchLastAlertAt = Date.now();
          const msg = `${check.direction}发现${watchTarget}：${check.summary}`;
          await hapticTap('HEAVY');
          playTone(880, 0.12);
          setSurface('alert', '发现关注目标', `持续关注：${watchTarget}`, msg);
          void tts.speakNow(msg);
        }
      }
    } catch {}
  };

  watchTimer = setInterval(tick, 4000);
  void tick();
}

async function acquireFramesForQuestion() {
  if (config.cameraSource === 'phone-camera') {
    const frame = await capturePhoneCameraFrame();
    return { frames: [frame], missingDirections: [] };
  }
  const bridge = await fetchPcBridgeFrames(config.bridgeUrl, config.bridgeToken);
  if (!bridge.frames?.length) {
    throw new Error('电脑三摄暂无画面，请确认帽子已在线或切换为手机自带摄像头');
  }
  return { frames: bridge.frames, missingDirections: bridge.missingDirections || [] };
}

async function executeQuestion(rawText) {
  const cmd = parseVoiceCommand(rawText);
  if (!cmd) {
    setSurface('', '轻触屏幕说话');
    return;
  }

  playTone(540, 0.06);
  if (cmd.kind === 'watch-stop') {
    stopWatch();
    const msg = '已停止持续关注';
    setSurface('', '轻触屏幕说话', `你说：${rawText}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  if (cmd.kind === 'watch-start') {
    startWatch(cmd.target);
    const msg = `已开始持续关注${cmd.target}，看到后会立刻震动提醒你`;
    setSurface('', '轻触屏幕说话', `持续关注：${cmd.target}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  if (currentAbort) {
    try { currentAbort.abort(); } catch {}
  }
  currentAbort = new AbortController();
  busy = true;
  await tts.stop();
  setSurface('thinking', '正在思考…', `你说：${cmd.question}`, '', '');

  const t0 = performance.now();
  let frameFetchMs = 0;

  try {
    if (config.execMode === 'pc-proxy') {
      const res = await askViaPcProxy({
        bridgeUrl: config.bridgeUrl,
        token: config.bridgeToken,
        question: cmd.question,
      });
      setSurface('speaking', '正在播报…', `你说：${cmd.question}`, res.answer, `总耗时 ${res.totalMs}ms · 本地零延迟播报`);
      await tts.speakNow(res.answer);
      setSurface('', '轻触屏幕说话', `你说：${cmd.question}`, res.answer);
      return;
    }

    // Phone-direct fast streaming path!
    let frames = [];
    let missingDirections = [];
    if (needsVisualContext(cmd.question)) {
      const tf0 = performance.now();
      setSurface('thinking', '正在获取画面…', `你说：${cmd.question}`, '');
      const snap = await acquireFramesForQuestion();
      frames = snap.frames;
      missingDirections = snap.missingDirections;
      frameFetchMs = Math.round(performance.now() - tf0);
    }

    setSurface('thinking', '正在生成回答…', `你说：${cmd.question}`, '');
    let firstSpoken = false;
    const res = await askVlmStreaming({
      vlmBaseUrl: config.vlmBaseUrl,
      apiKey: config.vlmApiKey,
      model: config.vlmModel,
      question: cmd.question,
      frames,
      missingDirections,
      signal: currentAbort.signal,
      onDelta: (partial) => {
        setSurface(firstSpoken ? 'speaking' : 'thinking', firstSpoken ? '正在播报…' : '正在回答…', undefined, partial);
      },
      onSentence: (sentence) => {
        if (!firstSpoken) {
          firstSpoken = true;
          const firstAudioMs = Math.round(performance.now() - t0);
          setSurface(
            'speaking',
            '正在播报…',
            undefined,
            undefined,
            `拉图 ${frameFetchMs}ms · 首句开口 ${firstAudioMs}ms`,
          );
        }
        tts.enqueue(sentence);
      },
    });

    const totalMs = Math.round(performance.now() - t0);
    setSurface(
      tts.speaking ? 'speaking' : '',
      tts.speaking ? '正在播报…' : '轻触屏幕说话',
      `你说：${cmd.question}`,
      res.answer || '已完成',
      `拉图 ${frameFetchMs}ms · 首字 ${res.firstTokenMs}ms · 总计 ${totalMs}ms`,
    );
  } catch (err) {
    if (err?.name === 'AbortError') return;
    const msg = err?.message || '暂时无法回答，请检查设置后重试';
    setSurface('alert', '轻触屏幕重试', `你说：${cmd.question}`, msg, '');
    void tts.speakNow(msg);
  } finally {
    busy = false;
    currentAbort = null;
  }
}

async function handleMainTap() {
  // Barge-in: tapping while speaking stops TTS immediately and begins listening!
  if (tts.speaking) {
    await tts.stop();
  }
  if (speechIn.active) {
    await speechIn.stop();
    setSurface('', '轻触屏幕说话');
    return;
  }
  await hapticTap('LIGHT');
  playTone(680, 0.07);
  setSurface('listening', '正在聆听…', null, '请直接说话…', '');

  await speechIn.start({
    onPartial: (txt) => {
      setSurface('listening', '正在聆听…', `正在识别：${txt}`, '');
    },
    onFinal: (txt) => {
      void executeQuestion(txt);
    },
    onError: (msg) => {
      setSurface('alert', '轻触屏幕说话', null, msg, '');
    },
  });
}

function renderMemoryList() {
  const listEl = $('mem-list');
  const items = memoryPreview.recent(10);
  if (!items.length) {
    listEl.innerHTML = '<div class="mem-item">暂无记录。你可以在上方手动录入一条三态观测体验在线学习估计。</div>';
    return;
  }
  const badge = { PRESENT: '看见', ABSENT_VERIFIED: '看过不在', NOT_OBSERVED: '未覆盖' };
  listEl.innerHTML = items
    .map(
      (it) =>
        `<div class="mem-item"><strong>${it.entity}</strong> @ ${it.place} · [${badge[it.state] || it.state}] · ${it.timeSlot}</div>`,
    )
    .join('');
}

async function refreshSpatialStatus() {
  const box = $('spatial-status-box');
  if (!config.bridgeUrl) return;
  try {
    const base = config.bridgeUrl.replace(/\/+$/, '');
    const r = await fetch(`${base}/api/spatial/status?token=${encodeURIComponent(config.bridgeToken || 'hjl')}`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return;
    const s = await r.json();
    box.textContent =
      s.mode === 'rgbd_live'
        ? `深度/位姿接口在线：${s.sensorName}（已收 ${s.packetsReceived} 帧）`
        : `深度/位姿接口已就绪（当前 RGB 占位模式，累计收到 ${s.packetsReceived || 0} 个深度包）`;
  } catch {
    box.textContent = '深度/位姿接口已预留（当前未连接电脑端，仅本地预览）';
  }
}

async function init() {
  config = await loadSettingJson(CONFIG_KEY, DEFAULT_CONFIG);
  syncSettingsForm();

  tts.onStateChange = (isSpeaking) => {
    if (!isSpeaking && !busy && !speechIn.active) {
      $('blind-surface').classList.remove('speaking');
      $('blind-state').textContent = '轻触屏幕说话';
    }
  };

  $('blind-surface').addEventListener('click', () => {
    void handleMainTap();
  });

  // Hardware volume-down key trigger from Android MainActivity (eyes-free!)
  window.addEventListener('first-sight-volume-trigger', () => {
    void handleMainTap();
  });

  // Settings modal handlers
  $('btn-settings').addEventListener('click', (e) => {
    e.stopPropagation();
    syncSettingsForm();
    $('modal-settings').hidden = false;
  });
  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').hidden = true;
  });

  $('cfg-tts-rate').addEventListener('input', (e) => {
    $('tts-rate-val').textContent = Number(e.target.value).toFixed(2);
  });

  $('btn-test-tts').addEventListener('click', () => {
    tts.setRate(Number($('cfg-tts-rate').value));
    void tts.speakNow('你好，我是随身视觉助手，本地零延迟语音已就绪。');
  });

  $('btn-test-bridge').addEventListener('click', async () => {
    const msg = $('bridge-test-msg');
    msg.textContent = '正在测试连接电脑三摄桥接…';
    try {
      const t0 = performance.now();
      const res = await fetchPcBridgeFrames($('cfg-bridge-url').value, $('cfg-bridge-token').value);
      const ms = Math.round(performance.now() - t0);
      msg.textContent = `连接成功 (${ms}ms) · 在线画面 ${res.frames.length} 路`;
    } catch (err) {
      msg.textContent = `连接失败：${err?.message || '请检查局域网 IP 和配对码'}`;
    }
  });

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    config = {
      execMode: $('cfg-exec-mode').value,
      cameraSource: $('cfg-camera-source').value,
      bridgeUrl: $('cfg-bridge-url').value.trim(),
      bridgeToken: $('cfg-bridge-token').value.trim() || 'hjl',
      vlmBaseUrl: $('cfg-vlm-url').value.trim(),
      vlmApiKey: $('cfg-vlm-key').value.trim(),
      vlmModel: $('cfg-vlm-model').value.trim() || 'qwen3.8-flash',
      ttsRate: Number($('cfg-tts-rate').value) || 1.15,
    };
    await saveSettingJson(CONFIG_KEY, config);
    syncSettingsForm();
    $('modal-settings').hidden = true;
    void tts.speakNow('设置已保存');
  });

  $('fallback-text-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('fallback-input').value.trim();
    if (!val) return;
    $('fallback-input').value = '';
    $('modal-settings').hidden = true;
    void executeQuestion(val);
  });

  // Memory Preview modal handlers
  $('btn-memory').addEventListener('click', (e) => {
    e.stopPropagation();
    renderMemoryList();
    void refreshSpatialStatus();
    $('modal-memory').hidden = false;
  });
  $('btn-close-memory').addEventListener('click', () => {
    $('modal-memory').hidden = true;
  });

  $('memory-observe-form').addEventListener('submit', (e) => {
    e.preventDefault();
    try {
      memoryPreview.addObservation({
        entity: $('mem-entity').value,
        place: $('mem-place').value,
        state: $('mem-state').value,
      });
      $('mem-entity').value = '';
      $('mem-place').value = '';
      renderMemoryList();
    } catch (err) {
      alert(err.message);
    }
  });

  $('memory-query-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('mem-query-entity').value.trim();
    if (!q) return;
    const res = memoryPreview.queryBelief(q);
    const box = $('mem-query-result');
    box.textContent = res.summaryText;
    box.hidden = false;
    void tts.speakNow(res.summaryText);
  });

  $('btn-clear-memory').addEventListener('click', () => {
    memoryPreview.clear();
    $('mem-query-result').hidden = true;
    renderMemoryList();
  });

  if (isNativeAndroid()) {
    $('bottom-hint').textContent = '安卓原生模式 · 音量下键或轻触全屏说话 · 零延迟本地语音';
  }
}

void init();
