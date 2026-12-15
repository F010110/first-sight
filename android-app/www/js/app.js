import {
  capturePhoneCameraFrame,
  hapticTap,
  isNativeAndroid,
  loadSettingJson,
  LocalSpeechInput,
  playAlertCue,
  playErrorCue,
  playListenStartCue,
  playQuickScanCue,
  playThinkingTick,
  playTone,
  saveSettingJson,
  StreamingLocalTts,
} from './native-bridge.js';
import { LocalMemoryPreview } from './memory-preview.js';
import { routeToSkill } from './skills.js';
import {
  askViaPcProxy,
  askVlmStreaming,
  checkWatchDirect,
  fetchPcBridgeFrames,
} from './vlm-client.js';
import { BoundedWorkingMemory } from './working-memory.js';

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
  guardSettings: false,
};

const SKILL_LABELS = {
  describe_surroundings: '全景环视',
  guided_ocr: '读字引导',
  daily_check: '状态核查',
  chat_only: '快捷对话',
  followup_qa: '连续追问',
};

const $ = (id) => document.getElementById(id);

const tts = new StreamingLocalTts();
const speechIn = new LocalSpeechInput();
const workingMemory = new BoundedWorkingMemory({ maxTurns: 4, maxVisualSnapshots: 2 });
const memoryPreview = new LocalMemoryPreview();

let config = { ...DEFAULT_CONFIG };
let busy = false;
let currentAbort = null;
let thinkingTickTimer = null;
let thinkingDelayTimer = null;
let watchTimer = null;
let watchTarget = '';
let watchLastEtag = '';
let watchLastAlertAt = 0;
let lastRepeatAt = 0;

function stopThinkingCue() {
  if (thinkingDelayTimer) {
    clearTimeout(thinkingDelayTimer);
    thinkingDelayTimer = null;
  }
  if (thinkingTickTimer) {
    clearInterval(thinkingTickTimer);
    thinkingTickTimer = null;
  }
}

function startThinkingCue() {
  stopThinkingCue();
  thinkingDelayTimer = setTimeout(() => {
    playThinkingTick();
    thinkingTickTimer = setInterval(playThinkingTick, 1500);
  }, 1200);
}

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
  $('cfg-guard-settings').checked = Boolean(config.guardSettings);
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
          const msg = `${check.direction}发现${watchTarget}，${check.summary}`;
          await hapticTap('HEAVY');
          playAlertCue();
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

async function triggerRepeatLast(forceSlow = false) {
  const last = workingMemory.lastSpokenAnswer;
  if (!last) {
    const msg = '还没有可重读的上一条回答';
    setSurface('', '轻触屏幕说话', null, msg, '');
    void tts.speakNow(msg);
    return;
  }
  const now = Date.now();
  const useSlow = forceSlow || now - lastRepeatAt < 4000;
  lastRepeatAt = now;
  const rate = useSlow ? 0.85 : null;
  await hapticTap('LIGHT');
  playTone(useSlow ? 520 : 640, 0.06);
  setSurface('speaking', useSlow ? '慢速重读…' : '正在重读…', useSlow ? '慢速复述（0.85x）' : '复述上一条', last, '本地零延迟重播');
  await tts.speakNow(last, rate);
}

async function executeQuestion(rawText, forcedSkill = null) {
  const routed = forcedSkill || routeToSkill(rawText, { hasPreviousTurn: workingMemory.summaryCount().turns > 0 });
  if (!routed) {
    setSurface('', '轻触屏幕说话');
    return;
  }

  // Instant local skills (zero network!)
  if (routed.skill === 'repeat_last') {
    await triggerRepeatLast(Boolean(routed.slow));
    return;
  }

  if (routed.skill === 'clear_context') {
    workingMemory.clear();
    const msg = '已开启新话题，清空了刚才的短期对话记忆';
    playTone(600, 0.07);
    setSurface('', '轻触屏幕说话', `你说：${routed.rawText}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  if (routed.skill === 'watch_stop') {
    stopWatch();
    const msg = '已停止持续关注';
    playTone(520, 0.07);
    setSurface('', '轻触屏幕说话', `你说：${routed.rawText}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  if (routed.skill === 'watch_start') {
    startWatch(routed.target);
    const msg = `已开始持续关注${routed.target}，发现后会立刻提醒你`;
    playTone(720, 0.07);
    setSurface('', '轻触屏幕说话', `持续关注：${routed.target}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  if (currentAbort) {
    try { currentAbort.abort(); } catch {}
  }
  currentAbort = new AbortController();
  busy = true;
  await tts.stop();
  playTone(540, 0.06);

  const skillTag = SKILL_LABELS[routed.skill] || '视觉问答';
  setSurface('thinking', '正在思考…', `${skillTag}：${routed.question}`, '', '');
  startThinkingCue();

  const t0 = performance.now();
  let frameFetchMs = 0;

  try {
    if (config.execMode === 'pc-proxy') {
      const res = await askViaPcProxy({
        bridgeUrl: config.bridgeUrl,
        token: config.bridgeToken,
        question: routed.question,
      });
      stopThinkingCue();
      workingMemory.recordTurn({
        skillId: routed.skill,
        question: routed.question,
        answer: res.answer,
        hadFreshFrames: true,
      });
      setSurface('speaking', '正在播报…', `${skillTag}：${routed.question}`, res.answer, `总耗时 ${res.totalMs}ms · 本地零延迟播报`);
      await tts.speakNow(res.answer);
      return;
    }

    // Phone-direct fast streaming path with Skill + Bounded RGB Working Memory!
    let frames = [];
    let missingDirections = [];
    let previousSnapshot = null;

    if (routed.needFreshFrames) {
      const tf0 = performance.now();
      setSurface('thinking', '正在获取画面…', `${skillTag}：${routed.question}`, '');
      try {
        const snap = await acquireFramesForQuestion();
        frames = snap.frames;
        missingDirections = snap.missingDirections;
        frameFetchMs = Math.round(performance.now() - tf0);
      } catch (camErr) {
        // If user asked a follow-up question and we have a recent RGB snapshot, degrade gracefully!
        const cached = workingMemory.getLatestSnapshot();
        if (routed.includePreviousSnapshot && cached) {
          previousSnapshot = cached;
        } else {
          throw camErr;
        }
      }
    }

    if (routed.includePreviousSnapshot && !previousSnapshot) {
      previousSnapshot = workingMemory.getPreviousDistinctSnapshot(frames);
    }

    const historyMessages =
      routed.skill === 'describe_surroundings' ? [] : workingMemory.getRecentHistoryMessages();

    setSurface('thinking', '正在生成回答…', `${skillTag}：${routed.question}`, '');
    let firstSpoken = false;

    const res = await askVlmStreaming({
      vlmBaseUrl: config.vlmBaseUrl,
      apiKey: config.vlmApiKey,
      model: config.vlmModel,
      skillId: routed.skill,
      question: routed.question,
      frames,
      missingDirections,
      historyMessages,
      previousSnapshot,
      signal: currentAbort.signal,
      onDelta: (partial) => {
        setSurface(firstSpoken ? 'speaking' : 'thinking', firstSpoken ? '正在播报…' : '正在回答…', undefined, partial);
      },
      onSentence: (sentence) => {
        if (!firstSpoken) {
          firstSpoken = true;
          stopThinkingCue();
          const firstAudioMs = Math.round(performance.now() - t0);
          setSurface(
            'speaking',
            '正在播报…',
            undefined,
            undefined,
            `${skillTag} · 拉图 ${frameFetchMs}ms · 首句 ${firstAudioMs}ms`,
          );
        }
        tts.enqueue(sentence);
      },
    });

    stopThinkingCue();
    if (frames.length > 0) {
      workingMemory.recordVisualSnapshot(frames, missingDirections);
    }
    if (res.answer) {
      workingMemory.recordTurn({
        skillId: routed.skill,
        question: routed.question,
        answer: res.answer,
        hadFreshFrames: frames.length > 0,
      });
    }

    const memStats = workingMemory.summaryCount();
    const totalMs = Math.round(performance.now() - t0);
    setSurface(
      tts.speaking ? 'speaking' : '',
      tts.speaking ? '正在播报…' : '轻触屏幕说话',
      `${skillTag}：${routed.question}`,
      res.answer || '已完成',
      `${skillTag} · 拉图 ${frameFetchMs}ms · 总计 ${totalMs}ms · 短期记忆 ${memStats.turns}轮`,
    );
  } catch (err) {
    stopThinkingCue();
    if (err?.name === 'AbortError') return;
    await hapticTap('HEAVY');
    playErrorCue();
    const msg = err?.message || '暂时无法回答，请检查设置后重试';
    setSurface('alert', '轻触屏幕重试', `${skillTag}：${routed.question}`, msg, '');
    void tts.speakNow(msg);
  } finally {
    stopThinkingCue();
    busy = false;
    currentAbort = null;
  }
}

async function triggerQuickPanoramicScan() {
  if (speechIn.active) await speechIn.stop();
  if (tts.speaking) await tts.stop();
  await hapticTap('MEDIUM');
  playQuickScanCue();
  await executeQuestion('一键环视周围环境', {
    skill: 'describe_surroundings',
    question: '请用两到三句简短口语说明我正前方、左侧和右侧的环境布局和重要物体。',
    needFreshFrames: true,
    includePreviousSnapshot: false,
    rawText: '一键环视周围环境',
  });
}

async function handleVoiceTrigger() {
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
  playListenStartCue();
  setSurface('listening', '正在聆听…', null, '请直接说话…', '');

  await speechIn.start({
    onPartial: (txt) => {
      setSurface('listening', '正在聆听…', `正在识别：${txt}`, '');
    },
    onFinal: (txt) => {
      void executeQuestion(txt);
    },
    onError: (msg) => {
      playErrorCue();
      setSurface('alert', '轻触屏幕说话', null, msg, '');
    },
  });
}

/**
 * Eyes-free full-screen gesture controller:
 * - Single tap: start voice / interrupt TTS
 * - Double tap: zero-latency repeat last answer (double tap again -> 0.85x slow re-read)
 * - Long press (650ms): one-press panoramic 3-cam surroundings scan without speaking
 */
function bindBlindGestures(surfaceEl) {
  let pressTimer = null;
  let longPressFired = false;
  let singleTapTimer = null;
  let lastTapAt = 0;

  const cancelPress = () => {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  };

  surfaceEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    longPressFired = false;
    cancelPress();
    pressTimer = setTimeout(() => {
      longPressFired = true;
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      void triggerQuickPanoramicScan();
    }, 650);
  });

  surfaceEl.addEventListener('pointerup', () => {
    cancelPress();
    if (longPressFired) {
      longPressFired = false;
      return;
    }
    const now = Date.now();
    if (now - lastTapAt < 300) {
      // Double tap -> repeat / slow re-read!
      lastTapAt = 0;
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      void triggerRepeatLast(false);
    } else {
      lastTapAt = now;
      // Short window to distinguish double tap while keeping barge-in snappy
      singleTapTimer = setTimeout(() => {
        singleTapTimer = null;
        void handleVoiceTrigger();
      }, 240);
    }
  });

  surfaceEl.addEventListener('pointercancel', cancelPress);
  surfaceEl.addEventListener('pointerleave', cancelPress);
}

/**
 * Optional long-press anti-misclick guard for top-bar Settings / Memory buttons.
 */
function bindGuardedTopButton(btnEl, onOpen) {
  let holdTimer = null;
  let opened = false;

  btnEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    opened = false;
    if (!config.guardSettings) return;
    holdTimer = setTimeout(() => {
      opened = true;
      void hapticTap('MEDIUM');
      onOpen();
    }, 800);
  });

  const cancel = (e) => {
    e.stopPropagation();
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  };

  btnEl.addEventListener('pointercancel', cancel);
  btnEl.addEventListener('pointerleave', cancel);
  btnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (config.guardSettings) {
      if (!opened) {
        void tts.speakNow('已开启防误触，请长按按钮打开');
      }
      return;
    }
    onOpen();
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

  bindBlindGestures($('blind-surface'));

  // Physical volume keys from Android MainActivity
  window.addEventListener('first-sight-volume-trigger', () => {
    void handleVoiceTrigger();
  });
  window.addEventListener('first-sight-quick-scan', () => {
    void triggerQuickPanoramicScan();
  });

  bindGuardedTopButton($('btn-settings'), () => {
    syncSettingsForm();
    $('modal-settings').hidden = false;
    void tts.speakNow('已打开设置');
  });

  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').hidden = true;
    void tts.speakNow('已返回主界面');
  });

  $('cfg-tts-rate').addEventListener('input', (e) => {
    $('tts-rate-val').textContent = Number(e.target.value).toFixed(2);
  });

  $('btn-test-tts').addEventListener('click', () => {
    tts.setRate(Number($('cfg-tts-rate').value));
    void tts.speakNow('你好，我是随身视觉助手，本地零延迟外放语音已就绪。');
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
      guardSettings: $('cfg-guard-settings').checked,
    };
    await saveSettingJson(CONFIG_KEY, config);
    syncSettingsForm();
    $('modal-settings').hidden = true;
    void tts.speakNow('设置已保存，已返回主界面');
  });

  $('fallback-text-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('fallback-input').value.trim();
    if (!val) return;
    $('fallback-input').value = '';
    $('modal-settings').hidden = true;
    void executeQuestion(val);
  });

  bindGuardedTopButton($('btn-memory'), () => {
    renderMemoryList();
    void refreshSpatialStatus();
    $('modal-memory').hidden = false;
    void tts.speakNow('已打开记忆预览');
  });

  $('btn-close-memory').addEventListener('click', () => {
    $('modal-memory').hidden = true;
    void tts.speakNow('已返回主界面');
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
    $('bottom-hint').textContent = '音量下键说话 · 音量上键一键环视 · 双击重读/慢读 · 本地外放零延迟';
  }
}

void init();
