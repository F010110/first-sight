import { runAgentTurn, runBackgroundSessionCompaction } from './agent-runtime.js';
import { fsError, fsLog, getFsLogs, sanitizeVlmBaseUrl } from './debug-log.js';
import {
  BRIDGE_STATES,
  BridgeHealthMonitor,
  probePcBridgeHealth,
} from './bridge-monitor.js';
import {
  formatRelativeAge,
  PersistentEpisodicMemory,
} from './episodic-memory.js';
import {
  capturePhoneCameraFrame,
  hapticDoubleShort,
  hapticLongDisconnect,
  hapticTap,
  loadSettingJson,
  LocalSpeechInput,
  playAlertCue,
  playErrorCue,
  playListenEndCue,
  playListenStartCue,
  playQuickScanCue,
  playThinkingTick,
  playTone,
  saveSettingJson,
  StreamingLocalTts,
} from './native-bridge.js';
import {
  addPersonalNote,
  DEFAULT_PROFILE,
  getLearnedBeliefsList,
  normalizeProfile,
  PROFILE_STORAGE_KEY,
  recordEarlyBargeInSignal,
  recordFollowupSlotSignal,
  recordSlowRepeatSignal,
  resetLearnedPreferences,
  setExplicitSalienceSlot,
} from './personalization.js';
import { PersistentSessionStore } from './session-store.js';
import { matchInstantLocalShortcut } from './skills.js';
import {
  askViaPcProxy,
  checkWatchDirect,
  fetchPcBridgeFrames,
} from './vlm-client.js';
import {
  CloudWavSpeechRecorder,
  HybridVoiceSpeaker,
  transcribeWithQwenAsr,
} from './voice-models.js';

const CONFIG_KEY = 'first_sight_app_config_v1';
const DEFAULT_CONFIG = {
  asrMode: 'cloud', // 'cloud' (qwen3-asr-flash) | 'device'
  asrEndMode: 'hybrid', // 'hybrid' (tap or 2.8s silence after speech) | 'manual' (tap only)
  ttsMode: 'neural', // 'neural' (qwen3-tts-flash) | 'native'
  ttsVoice: 'Cherry', // Cherry / Serena / Chelsie / Ethan
  textMode: 'transcript', // 'transcript' | 'minimal' | 'none'
  reduceMotion: false,
  execMode: 'phone-direct',
  cameraSource: 'pc-bridge',
  bridgeUrl: 'http://192.168.137.1:8890',
  bridgeToken: 'hjl',
  vlmBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  vlmApiKey: '',
  vlmModel: 'qwen3.8-flash',
  ttsRate: 1.1,
  guardSettings: false,
  autoPhoneCameraFallback: false,
};

const $ = (id) => document.getElementById(id);

const nativeTts = new StreamingLocalTts();
const speaker = new HybridVoiceSpeaker(nativeTts);
const deviceSpeechIn = new LocalSpeechInput();
const cloudRecorder = new CloudWavSpeechRecorder();
const sessionStore = new PersistentSessionStore({ maxPersistedEntries: 160, activeWindowTurns: 8 });
const episodicMemory = new PersistentEpisodicMemory({ maxEpisodes: 120 });
const bridgeMonitor = new BridgeHealthMonitor({
  noImageThreshold: 4, // ~24s consecutive no-image before warning
  disconnectThreshold: 3, // ~18s consecutive disconnect before warning
  staleFrameMs: 25_000,
  voiceCooldownMs: 90_000,
});

let config = { ...DEFAULT_CONFIG };
let userProfile = normalizeProfile(DEFAULT_PROFILE);
let busy = false;
let startingRecording = false;
let thinkingStartedAtMs = 0;
let uiState = 'idle'; // 'idle' | 'listening' | 'thinking' | 'speaking' | 'disconnected' | 'alert'
let currentAbort = null;
let thinkingTickTimer = null;
let thinkingDelayTimer = null;
let watchTimer = null;
let bridgeProbeTimer = null;
let watchTarget = '';
let watchLastEtag = '';
let watchLastAlertAt = 0;
let lastRepeatAt = 0;
let speechStartedAtMs = 0;
let compactionInFlight = false;

function isRecordingActive() {
  return cloudRecorder.active || deviceSpeechIn.active;
}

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

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyDisplayPreferences() {
  const root = document.documentElement;
  root.setAttribute('data-text-mode', config.textMode || 'transcript');
  root.setAttribute('data-reduce-motion', config.reduceMotion ? 'true' : 'false');
}

function setLiveAmplitude(level) {
  const surface = $('blind-surface');
  if (!surface) return;
  const clamped = Math.max(0, Math.min(1, Number(level) || 0));
  surface.style.setProperty('--amp', clamped.toFixed(3));
}

function getEffectiveIdleState() {
  if (config.cameraSource === 'pc-bridge' && bridgeMonitor.state === BRIDGE_STATES.PC_DISCONNECTED) {
    return 'disconnected';
  }
  return 'idle';
}

function renderSurfaceClasses() {
  const surface = $('blind-surface');
  if (!surface) return;
  const effective = uiState === 'idle' ? getEffectiveIdleState() : uiState;
  const classes = ['blind-surface', `state-${effective}`];
  if (config.cameraSource === 'pc-bridge' && bridgeMonitor.state === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE) {
    classes.push('link-no-image');
  }
  surface.className = classes.join(' ');

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    const bgByState = {
      idle: '#080e17',
      listening: '#1d1806',
      thinking: '#140f24',
      speaking: '#071c1b',
      disconnected: '#1f0c0c',
      alert: '#1f0c0c',
    };
    metaTheme.setAttribute('content', bgByState[effective] || '#080e17');
  }
}

function setSurface(state, title, question = undefined, body = undefined) {
  uiState = state || 'idle';
  renderSurfaceClasses();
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
    const bEl = $('blind-text');
    if (body) {
      bEl.textContent = body;
      bEl.hidden = false;
    } else {
      bEl.hidden = true;
    }
  }
}

function updateConnectionHint() {
  const hint = $('blind-conn-hint');
  if (!hint) return;
  renderSurfaceClasses();

  if (config.execMode === 'phone-direct' && !config.vlmApiKey) {
    hint.textContent = '请点击右上角「设置」填写 API Key';
    hint.hidden = false;
    return;
  }
  if (config.cameraSource === 'phone-camera') {
    hint.textContent = '';
    hint.hidden = true;
    return;
  }
  if (bridgeMonitor.state === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE) {
    hint.textContent = '电脑已连 · 暂未收到摄像头画面（可正常对话/查记忆）';
    hint.hidden = false;
    if (uiState === 'idle') $('blind-state').textContent = '轻触说话';
  } else if (bridgeMonitor.state === BRIDGE_STATES.PC_DISCONNECTED) {
    hint.textContent = '未连电脑 · 独立运行中（可对话/查记忆/手机拍照）';
    hint.hidden = false;
    if (uiState === 'idle') $('blind-state').textContent = '未连电脑';
  } else {
    hint.textContent = '';
    hint.hidden = true;
    if (uiState === 'idle') $('blind-state').textContent = '轻触说话';
  }
}

function getBridgeStatusSummaryForPrompt() {
  if (config.cameraSource === 'phone-camera') {
    return '当前配置为手机自带摄像头模式（独立运行）。';
  }
  switch (bridgeMonitor.state) {
    case BRIDGE_STATES.ONLINE_LIVE:
      return `电脑三摄桥接在线（${bridgeMonitor.onlineCameraCount}/${bridgeMonitor.totalCameraCount} 路画面可用）。`;
    case BRIDGE_STATES.PC_CONNECTED_NO_IMAGE:
      return '手机已连接电脑，但电脑暂未收到摄像头图片（仍可纯对话、查本地记忆或调用 capture_phone_camera）。';
    case BRIDGE_STATES.PC_DISCONNECTED:
      return '手机当前未连接到电脑，处于独立运行模式（可纯对话、查本地记忆或调用 capture_phone_camera）。';
    default:
      return '电脑三摄桥接初始化中。';
  }
}

function handleBridgeMonitorResult(res, { allowVoice = true } = {}) {
  updateConnectionHint();
  if (allowVoice && res.voiceNotice && !busy && !speaker.speaking && !isRecordingActive()) {
    if (res.state === BRIDGE_STATES.PC_DISCONNECTED || res.state === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE) {
      void hapticLongDisconnect();
    }
    void speaker.speakNow(res.voiceNotice);
  }
}

function startBridgeHealthLoop() {
  if (bridgeProbeTimer) {
    clearInterval(bridgeProbeTimer);
    bridgeProbeTimer = null;
  }
  bridgeMonitor.reset();
  if (config.cameraSource !== 'pc-bridge') {
    updateConnectionHint();
    return;
  }
  const runProbe = async () => {
    if (config.cameraSource !== 'pc-bridge') return;
    const sample = await probePcBridgeHealth(config.bridgeUrl, config.bridgeToken, bridgeMonitor.staleFrameMs);
    const res = bridgeMonitor.recordSample(sample);
    handleBridgeMonitorResult(res, { allowVoice: true });
  };
  void runProbe();
  bridgeProbeTimer = setInterval(runProbe, 6000);
}

function syncSpeakerConfig() {
  speaker.configure({
    mode: config.ttsMode || 'neural',
    voice: config.ttsVoice || 'Cherry',
    model: 'qwen3-tts-flash',
    vlmBaseUrl: config.vlmBaseUrl,
    apiKey: config.vlmApiKey,
    rate: config.ttsRate || 1.1,
  });
}

function syncSettingsForm() {
  $('cfg-asr-mode').value = config.asrMode || 'cloud';
  $('cfg-asr-end-mode').value = config.asrEndMode || 'hybrid';
  $('cfg-tts-mode').value = config.ttsMode || 'neural';
  $('cfg-tts-voice').value = config.ttsVoice || 'Cherry';
  $('cfg-text-mode').value = config.textMode || 'transcript';
  $('cfg-reduce-motion').checked = Boolean(config.reduceMotion);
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
  $('cfg-auto-phone-fallback').checked = Boolean(config.autoPhoneCameraFallback);
  syncSpeakerConfig();
  applyDisplayPreferences();
  updateConnectionHint();
}

async function persistProfile() {
  await saveSettingJson(PROFILE_STORAGE_KEY, userProfile);
}

async function triggerBackgroundCompaction(minOverflowEntries = 8) {
  if (compactionInFlight || config.execMode !== 'phone-direct' || !config.vlmApiKey) {
    return { compacted: false, reason: 'busy_or_unconfigured' };
  }
  compactionInFlight = true;
  try {
    return await runBackgroundSessionCompaction({
      sessionStore,
      vlmBaseUrl: config.vlmBaseUrl,
      apiKey: config.vlmApiKey,
      model: config.vlmModel,
      minOverflowEntries,
    });
  } finally {
    compactionInFlight = false;
  }
}

function renderSessionInspector() {
  const sStats = sessionStore.getStats();
  const eStats = episodicMemory.getStats();
  const beliefs = getLearnedBeliefsList(userProfile);

  const statEl = $('session-stats-line');
  if (statEl) {
    statEl.textContent = `持久化 Session：${sStats.totalTurns} 轮对话（已语义压缩 ${sStats.compactionCount} 次）· 情景记忆 ${eStats.episodeCount} 条 · 物品档案 ${eStats.entityCount} 个 · 习得偏好 ${beliefs.length} 条`;
  }

  const prefBox = $('learned-prefs-box');
  if (prefBox) {
    const items = [
      ...(sStats.compactedSummary
        ? [`<div class="mini-item"><span>[长期压缩记忆] ${escapeHtml(sStats.compactedSummary)}</span></div>`]
        : []),
      ...beliefs.map((b) => `<div class="mini-item"><span>[在线习得] <strong>${escapeHtml(b.label)}</strong> · ${escapeHtml(b.detail)}</span></div>`),
      ...userProfile.personalNotes.map((n) => `<div class="mini-item"><span>[个人备注] ${escapeHtml(n.text)}</span></div>`),
    ];
    prefBox.innerHTML = items.length
      ? items.join('')
      : '<div class="field-hint">暂无压缩摘要或偏好（持续使用满 12 轮后自动后台语义压缩）。</div>';
  }

  const listBox = $('session-entries-box');
  if (listBox) {
    const epHtml = eStats.recentEpisodes.slice(0, 6).map((ep) => {
      const thumb = ep.thumbBase64
        ? `<img class="mini-thumb" src="data:image/jpeg;base64,${ep.thumbBase64}" alt="" />`
        : '';
      const pin = ep.pinned ? '📌 ' : '';
      return `<div class="mini-item">${thumb}<span>${pin}${formatRelativeAge(ep.timestamp)}${ep.sceneTag ? ` [${escapeHtml(ep.sceneTag)}]` : ''}：${escapeHtml(ep.summary)}</span></div>`;
    });
    const turnHtml = sStats.recentEntries.slice(0, 6).map((e) => {
      const role = e.kind === 'user' ? '用户' : '同视';
      const sk = e.skillsUsed?.length ? ` [${e.skillsUsed.join(',')}]` : '';
      return `<div class="mini-item"><span><strong>${role}${escapeHtml(sk)}</strong>（${formatRelativeAge(e.timestamp)}）：${escapeHtml(e.text)}</span></div>`;
    });
    const combined = [...epHtml, ...turnHtml];
    listBox.innerHTML = combined.length
      ? combined.join('')
      : '<div class="field-hint">持久化会话为空。</div>';
  }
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
  tag.textContent = `持续关注：${target}`;
  tag.hidden = false;

  const tick = async () => {
    if (!watchTarget || busy) return;
    try {
      if (config.execMode === 'phone-direct' && config.cameraSource === 'pc-bridge') {
        const res = await fetchPcBridgeFrames(config.bridgeUrl, config.bridgeToken, watchLastEtag);
        if (!res.unchanged) {
          const mon = bridgeMonitor.recordSample({
            pcReachable: res.pcReachable,
            freshCameraCount: res.freshCount || 0,
            totalCameras: 3,
          });
          handleBridgeMonitorResult(mon, { allowVoice: false });
        }
        if (res.unchanged || !res.frames?.length) return;
        watchLastEtag = res.etag || '';
        const check = await checkWatchDirect({
          vlmBaseUrl: config.vlmBaseUrl,
          apiKey: config.vlmApiKey,
          model: config.vlmModel,
          target: watchTarget,
          frames: res.frames,
          directionStyle: userProfile.directionStyle,
        });
        if (check.found && Date.now() - watchLastAlertAt > 12_000) {
          watchLastAlertAt = Date.now();
          const msg = `${check.direction}发现${watchTarget}，${check.summary}`;
          await hapticTap('HEAVY');
          playAlertCue();
          setSurface('speaking', '发现目标', `持续关注：${watchTarget}`, msg);
          void speaker.speakNow(msg);
          void episodicMemory.recordEpisode({
            question: `持续关注：${watchTarget}`,
            summary: msg,
            frames: res.frames,
            entities: [watchTarget],
            source: 'watch',
          });
        }
      }
    } catch {}
  };

  watchTimer = setInterval(tick, 4000);
  void tick();
}

async function acquireFramesGracefully({ forcePhoneCamera = false } = {}) {
  if (forcePhoneCamera || config.cameraSource === 'phone-camera') {
    try {
      const frame = await capturePhoneCameraFrame();
      sessionStore.recordLiveSnapshot([frame], []);
      return {
        available: true,
        source: 'phone_camera',
        frames: [frame],
        missingDirections: [],
        notice: '',
      };
    } catch (err) {
      return {
        available: false,
        source: 'none',
        frames: [],
        missingDirections: ['front', 'left', 'right'],
        notice: `未能调用手机相机（${err?.message || '用户取消或无权限'}）`,
      };
    }
  }

  const bridge = await fetchPcBridgeFrames(config.bridgeUrl, config.bridgeToken, '', bridgeMonitor.staleFrameMs);
  const monRes = bridgeMonitor.recordSample({
    pcReachable: bridge.pcReachable,
    freshCameraCount: bridge.freshCount || 0,
    totalCameras: 3,
  });
  handleBridgeMonitorResult(monRes, { allowVoice: false });

  if (bridge.frames && bridge.frames.length > 0) {
    sessionStore.recordLiveSnapshot(bridge.frames, bridge.missingDirections || []);
    return {
      available: true,
      source: 'pc_bridge',
      frames: bridge.frames,
      missingDirections: bridge.missingDirections || [],
      notice: '',
    };
  }

  if (config.autoPhoneCameraFallback) {
    try {
      const phoneFrame = await capturePhoneCameraFrame();
      sessionStore.recordLiveSnapshot([phoneFrame], []);
      return {
        available: true,
        source: 'phone_camera_fallback',
        frames: [phoneFrame],
        missingDirections: [],
        notice: '电脑暂未收到三摄图片，已自动改用手机相机拍摄。',
      };
    } catch {}
  }

  const notice = bridge.pcReachable
    ? '手机已连接到电脑，但电脑暂未收到摄像头图片'
    : '当前未连接到电脑，无法获取电脑摄像头图片';
  return {
    available: false,
    pcReachable: bridge.pcReachable,
    source: 'none',
    frames: [],
    missingDirections: ['front', 'left', 'right'],
    notice,
  };
}

async function triggerRepeatLast(forceSlow = false) {
  const last = sessionStore.getLastSpokenAnswer();
  if (!last) {
    const msg = '还没有可重读的上一条回答';
    setSurface('idle', '轻触说话', null, msg);
    void speaker.speakNow(msg);
    return;
  }
  const now = Date.now();
  const useSlow = forceSlow || now - lastRepeatAt < 4000;
  lastRepeatAt = now;

  if (useSlow) {
    const learned = recordSlowRepeatSignal(userProfile, config.ttsRate);
    userProfile = learned.profile;
    if (learned.suggestedRate) {
      config.ttsRate = learned.suggestedRate;
      syncSpeakerConfig();
      void saveSettingJson(CONFIG_KEY, config);
    }
    void persistProfile();
  }

  const rate = useSlow ? 0.85 : null;
  await hapticTap('LIGHT');
  playTone(useSlow ? 520 : 640, 0.06);
  setSurface('speaking', useSlow ? '慢速重读' : '播报中', null, last);
  speechStartedAtMs = Date.now();
  await speaker.speakNow(last, rate);
}

async function executeVlmSkill(skillName, args = {}, ctx = {}) {
  switch (skillName) {
    case 'capture_panoramic_view': {
      const snap = await acquireFramesGracefully({ forcePhoneCamera: false });
      if (!snap.available) {
        const cached = sessionStore.getLatestLiveSnapshot();
        return {
          toolOutput: {
            available: false,
            pc_reachable: Boolean(snap.pcReachable),
            notice: snap.notice,
            hint: '请如实告知用户当前未收到电脑摄像头图片；如用户需要看眼前，可提示说“用手机看”或调用 recall_memory 查历史记录。',
            has_recent_snapshot: Boolean(cached),
          },
        };
      }
      return {
        liveFrames: snap.frames,
        toolOutput: {
          available: true,
          source: snap.source,
          captured_directions: snap.frames.map((f) => f.direction),
          missing_directions: snap.missingDirections,
          focus_hint: args.focus_hint || '',
        },
        imageAttachment: {
          note: `【技能：全景环视】已附上视角：${snap.frames.map((f) => f.direction).join('、')}；缺失视角：${snap.missingDirections.join('、') || '无'}。请用自然八方位（正前方、左前方、右前方、左侧、右侧、左后方、右后方，严禁“几点钟”）简洁描述关键布局，绝不编造缺失方向。`,
          frames: snap.frames,
        },
      };
    }

    case 'read_text_and_medicine': {
      const snap = await acquireFramesGracefully({ forcePhoneCamera: false });
      if (!snap.available) {
        return {
          toolOutput: {
            available: false,
            pc_reachable: Boolean(snap.pcReachable),
            notice: snap.notice,
            hint: '当前未收到实时画面，无法读字；请如实说明并提示可说“用手机拍一下”。',
          },
        };
      }
      return {
        liveFrames: snap.frames,
        toolOutput: {
          available: true,
          source: snap.source,
          target_item: args.target_item || '文字与药盒标签',
        },
        imageAttachment: {
          note: '【技能：读字与辨药引导】请准确朗读清晰可见的文字、药名、用法用量与有效期。若画面模糊、反光、太近、偏斜或被手指遮挡，严禁猜字，直接用简短口语指挥用户移动或调整角度。',
          frames: snap.frames,
        },
      };
    }

    case 'check_daily_state': {
      const snap = await acquireFramesGracefully({ forcePhoneCamera: false });
      if (!snap.available) {
        return { toolOutput: { available: false, notice: snap.notice } };
      }
      return {
        liveFrames: snap.frames,
        toolOutput: { available: true, check_item: args.item || '状态' },
        imageAttachment: {
          note: `【技能：日常状态核查（${args.item || '状态'}）】请先用一句话给明确结论（已关/开着/整齐等），再补一句方位说明；看不清或不在画面内直接说明无法确认。`,
          frames: snap.frames,
        },
      };
    }

    case 'capture_phone_camera': {
      const snap = await acquireFramesGracefully({ forcePhoneCamera: true });
      if (!snap.available) {
        return { toolOutput: { available: false, notice: snap.notice } };
      }
      return {
        liveFrames: snap.frames,
        toolOutput: { available: true, source: 'phone_camera', purpose: args.purpose || '' },
        imageAttachment: {
          note: `【技能：手机自带相机实拍】目的：${args.purpose || '查看眼前'}。请直接描述画面回答用户。`,
          frames: snap.frames,
        },
      };
    }

    case 'manage_watch': {
      if (args.action === 'stop') {
        stopWatch();
        return { toolOutput: { ok: true, watching: false, message: '已停止持续关注' } };
      }
      const target = String(args.target || '').trim();
      if (!target) return { toolOutput: { ok: false, error: '未指定要持续关注的目标' } };
      startWatch(target);
      return { toolOutput: { ok: true, watching: true, target, message: `已开始后台持续关注${target}` } };
    }

    case 'recall_memory': {
      const query = String(args.query || '').trim();
      const hit = episodicMemory.retrieveForQuery(query, { maxResults: 3 });
      const includeThumb = args.include_thumbnail !== false;
      return {
        toolOutput: {
          found: hit.episodes.length > 0 || hit.entityProfiles.length > 0,
          memory_summary: hit.contextText || '手机本地持久化情景记忆中暂无匹配记录。',
          matched_episodes: hit.episodes.length,
          matched_entities: hit.entityProfiles.length,
        },
        imageAttachment:
          includeThumb && hit.refFrame
            ? {
                note: `【手机本地历史参考图】${hit.refFrame.label}（非当前实时画面，仅用于历史回忆或物品外观比对）。`,
                frames: [{ direction: hit.refFrame.label, jpegBase64: hit.refFrame.jpegBase64 }],
              }
            : null,
      };
    }

    case 'save_memory_or_preference': {
      const kind = args.kind || 'personal_note';
      const isVisualPin = kind === 'pin_scene' || kind === 'pin_object' || Boolean(args.pin_current_frame);

      // Enforce mandatory real-time scene recognition BEFORE persisting any explicit scene/object memory!
      if (isVisualPin) {
        const turnFrames = Array.isArray(ctx?.capturedLiveFrames) ? ctx.capturedLiveFrames : [];
        const hasSceneTag = Boolean(String(args.scene_tag || '').trim());
        if (turnFrames.length === 0 || !hasSceneTag) {
          const snap = turnFrames.length > 0
            ? { available: true, frames: turnFrames }
            : await acquireFramesGracefully({ forcePhoneCamera: false });
          if (snap.available && snap.frames.length > 0) {
            fsLog('MEMORY', { action: 'require_scene_recognition', kind, hasSceneTag, frames: snap.frames.length });
            return {
              liveFrames: turnFrames.length > 0 ? [] : snap.frames,
              imageAttachment: {
                note: '【记忆写入前必做：场景识别】请先观察这组实时画面，确定用户当前所处的具体场景名称（scene_tag，如“宿舍书桌旁”“客厅沙发区”）和环境特征（scene_description），然后立即再次调用 save_memory_or_preference 填入 scene_tag、scene_description、entity_name 与 summary 完成写入。',
                frames: snap.frames,
              },
              toolOutput: {
                ok: false,
                needs_scene_recognition: true,
                message: '已获取当前实时画面，请先识别当前所处场景后再调用 save_memory_or_preference 落盘保存（必须填写 scene_tag 和 scene_description）。',
              },
            };
          }
        }
      }

      const changes = [];
      if (args.direction_style === 'clock' || args.direction_style === 'relative') {
        userProfile = normalizeProfile({
          ...userProfile,
          directionStyle: args.direction_style,
          directionStyleExplicit: true,
        });
        changes.push(`方位习惯=${args.direction_style}`);
      }
      if (['concise', 'balanced', 'detailed'].includes(args.verbosity)) {
        userProfile = normalizeProfile({ ...userProfile, verbosity: args.verbosity });
        changes.push(`详略=${args.verbosity}`);
      }
      if (args.user_name) {
        userProfile = normalizeProfile({ ...userProfile, userName: String(args.user_name).trim() });
        changes.push(`称呼=${args.user_name}`);
      }
      if (args.salience_slot) {
        userProfile = setExplicitSalienceSlot(
          userProfile,
          args.salience_skill || 'followup_qa',
          String(args.salience_slot).trim(),
        );
        changes.push(`优先关注=${args.salience_slot}`);
      }
      if (kind === 'personal_note' && args.summary) {
        const cat = /(?:过敏|药|忌口|高血压|糖尿病)/.test(args.summary)
          ? 'health'
          : /(?:杯|钥匙|眼镜|杖|手机|钱包|药盒)/.test(args.summary)
            ? 'item'
            : 'habit';
        userProfile = addPersonalNote(userProfile, args.summary, cat);
        changes.push(`备注=${args.summary}`);
      }
      if (changes.length > 0) await persistProfile();

      let pinnedPhoto = false;
      let savedSceneTag = '';
      if (isVisualPin) {
        const frames = (Array.isArray(ctx?.capturedLiveFrames) && ctx.capturedLiveFrames.length > 0)
          ? ctx.capturedLiveFrames
          : (sessionStore.getLatestLiveSnapshot()?.frames || []);
        savedSceneTag = String(args.scene_tag || '').trim() || '未连相机场景';
        const sceneDesc = String(args.scene_description || '').trim();
        const detailSummary = [
          args.summary || args.entity_name || savedSceneTag,
          sceneDesc ? `（当前场景特征：${sceneDesc}）` : '',
        ].filter(Boolean).join('');
        await episodicMemory.pinMemory({
          sceneTag: savedSceneTag,
          entityName: args.entity_name || '',
          description: detailSummary,
          frames,
        });
        pinnedPhoto = frames.length > 0;
        changes.push(`场景[${savedSceneTag}]记忆=${args.entity_name || args.summary || '已保存'}`);
        fsLog('MEMORY', { action: 'explicit_saved', sceneTag: savedSceneTag, entity: args.entity_name || '', pinnedPhoto });
      }
      return {
        toolOutput: {
          ok: true,
          persisted: true,
          scene_tag: savedSceneTag || undefined,
          pinned_photo: pinnedPhoto,
          saved_changes: changes,
        },
      };
    }

    case 'control_playback': {
      if (args.action === 'repeat_last') {
        await triggerRepeatLast(false);
        return { stopAgentLoop: true, directSpokenText: sessionStore.getLastSpokenAnswer(), toolOutput: { ok: true } };
      }
      if (args.action === 'slow_reread') {
        await triggerRepeatLast(true);
        return { stopAgentLoop: true, directSpokenText: sessionStore.getLastSpokenAnswer(), toolOutput: { ok: true } };
      }
      if (args.action === 'new_session') {
        await sessionStore.resetSession();
        const msg = '已开启全新会话，你的长期情景记忆与偏好仍已保留';
        setSurface('speaking', '播报中', null, msg);
        void speaker.speakNow(msg);
        return { stopAgentLoop: true, directSpokenText: msg, toolOutput: { ok: true } };
      }
      return { toolOutput: { ok: false } };
    }

    default:
      return { toolOutput: { ok: false, error: `未知技能: ${skillName}` } };
  }
}

async function executeUserUtterance(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    setSurface('idle', '轻触说话');
    return;
  }

  const instant = matchInstantLocalShortcut(text);
  if (instant && instant.action === 'repeat_last') {
    await triggerRepeatLast(Boolean(instant.slow));
    return;
  }

  const slotUpdate = recordFollowupSlotSignal(userProfile, sessionStore.getLastSkillUsed(), text);
  if (slotUpdate.promotedSlot) {
    userProfile = slotUpdate.profile;
    void persistProfile();
  }

  if (currentAbort) {
    try { currentAbort.abort(); } catch {}
  }
  currentAbort = new AbortController();
  busy = true;
  thinkingStartedAtMs = Date.now();
  await speaker.stop();

  setSurface('thinking', '思考中', text, '');
  startThinkingCue();

  try {
    if (config.execMode === 'pc-proxy') {
      const res = await askViaPcProxy({
        bridgeUrl: config.bridgeUrl,
        token: config.bridgeToken,
        question: text,
      });
      stopThinkingCue();
      await sessionStore.appendEntry({ kind: 'user', text });
      await sessionStore.appendEntry({ kind: 'assistant', text: res.answer });
      setSurface('speaking', '播报中', text, res.answer);
      speechStartedAtMs = Date.now();
      await speaker.speakNow(res.answer);
      return;
    }

    if (!config.vlmApiKey) {
      stopThinkingCue();
      const localRecall = episodicMemory.formatDirectRecallSummary(text);
      const msg = localRecall || '请先点击右上角“设置”填写 API Key';
      setSurface('speaking', '播报中', text, msg);
      speechStartedAtMs = Date.now();
      await speaker.speakNow(msg);
      return;
    }

    // High-threshold pure-text auto memory match (<1ms): automatically surface relevant
    // explicitly-pinned memories even if the VLM wouldn't think to call recall_memory.
    const autoMem = episodicMemory.matchAutoMemoryByText(text, {
      threshold: 0.62,
      maxResults: 2,
      onlyPinned: true,
    });
    if (autoMem.matched) {
      fsLog('MEMORY', {
        action: 'auto_text_match',
        topScore: autoMem.topScore,
        hits: autoMem.episodes.map((e) => ({ scene: e.sceneTag, score: e.score, reasons: e.reasons })),
      });
    }

    let firstSpoken = false;
    const result = await runAgentTurn({
      userText: text,
      vlmBaseUrl: config.vlmBaseUrl,
      apiKey: config.vlmApiKey,
      model: config.vlmModel,
      userProfile,
      sessionStore,
      bridgeStatusSummary: getBridgeStatusSummaryForPrompt(),
      autoMemoryContext: autoMem.matched ? autoMem.contextText : '',
      skillExecutor: executeVlmSkill,
      signal: currentAbort.signal,
      onSkillStart: (_name, displayName) => {
        setSurface('thinking', `${displayName}中`, text);
      },
      onDelta: (partial) => {
        setSurface(firstSpoken ? 'speaking' : 'thinking', firstSpoken ? '播报中' : '思考中', text, partial);
      },
      onSentence: (sentence) => {
        if (!firstSpoken) {
          firstSpoken = true;
          speechStartedAtMs = Date.now();
          stopThinkingCue();
          setSurface('speaking', '播报中', text);
        }
        speaker.enqueue(sentence);
      },
    });

    stopThinkingCue();

    // Explicit-only visual memory policy: do NOT auto-record casual visual turns into episodicMemory.
    // Episodic visual memories are written strictly when the user explicitly requests saving (via save_memory_or_preference + scene recognition).
    void triggerBackgroundCompaction(8);

    if (!result.directHandled) {
      setSurface(
        speaker.speaking ? 'speaking' : 'idle',
        speaker.speaking ? '播报中' : '轻触说话',
        text,
        result.answer || '已完成',
      );
    }
  } catch (err) {
    stopThinkingCue();
    if (err?.name === 'AbortError') return;
    await hapticTap('HEAVY');
    playErrorCue();
    const msg = err?.message || '暂时无法回答，请检查设置后重试';
    setSurface('alert', '轻触重试', text, msg);
    void speaker.speakNow(msg);
  } finally {
    stopThinkingCue();
    busy = false;
    currentAbort = null;
    updateConnectionHint();
  }
}

async function handleVoiceTrigger() {
  if (startingRecording) return;

  // Tap while recording -> immediately finish and send to ASR!
  if (cloudRecorder.active) {
    await cloudRecorder.stopAndEmit();
    return;
  }
  if (deviceSpeechIn.active) {
    playListenEndCue();
    void hapticDoubleShort();
    await deviceSpeechIn.stop();
    setSurface('idle', '轻触说话');
    return;
  }

  // Tap while thinking -> ignore brief accidental bounce (<800ms), allow intentional cancel after 800ms
  if (busy && !speaker.speaking) {
    if (Date.now() - thinkingStartedAtMs < 800) return;
    if (currentAbort) {
      try { currentAbort.abort(); } catch {}
    }
    stopThinkingCue();
    busy = false;
    setSurface('idle', getEffectiveIdleState() === 'disconnected' ? '未连电脑' : '轻触说话', null, '已取消当前思考，轻触屏幕重新说话');
    return;
  }

  // Barge-in during TTS playback -> immediately stop speaking and start listening!
  if (speaker.speaking) {
    const spokenElapsed = Date.now() - speechStartedAtMs;
    await speaker.stop();
    if (speechStartedAtMs > 0 && spokenElapsed > 250 && spokenElapsed < 2800) {
      userProfile = recordEarlyBargeInSignal(userProfile, sessionStore.getLastSkillUsed());
      void persistProfile();
    }
  }

  const useCloudAsr = config.asrMode !== 'device' && Boolean(config.vlmApiKey && config.vlmBaseUrl);
  if (useCloudAsr) {
    startingRecording = true;
    try {
      const ok = await cloudRecorder.start({
        endMode: config.asrEndMode || 'hybrid',
        onAmplitude: (amp) => {
          setLiveAmplitude(amp);
        },
        onComplete: async (audio) => {
          setLiveAmplitude(0);
          playListenEndCue();
          void hapticDoubleShort();
          setSurface('thinking', '识别中', null, '');
          startThinkingCue();
          try {
            const text = await transcribeWithQwenAsr({
              vlmBaseUrl: config.vlmBaseUrl,
              apiKey: config.vlmApiKey,
              wavBase64: audio?.wavBase64 || null,
              wavBytes: audio?.wavBytes || null,
              asrModel: 'qwen3-asr-flash',
            });
            stopThinkingCue();
            if (!text) {
              setSurface('idle', '轻触说话', null, '没听清刚才的话，轻触屏幕再说一遍');
              void speaker.speakNow('没听清刚才的话，请再说一遍');
              return;
            }
            await executeUserUtterance(text);
          } catch (err) {
            stopThinkingCue();
            playErrorCue();
            const msg = err?.message || '语音识别失败，请稍后重试';
            setSurface('alert', '识别异常', null, msg);
            void speaker.speakNow('语音识别暂时失败，请再试一次');
          }
        },
        onError: (msg) => {
          setLiveAmplitude(0);
          playErrorCue();
          setSurface('idle', getEffectiveIdleState() === 'disconnected' ? '未连电脑' : '轻触说话', null, msg);
          void speaker.speakNow(msg);
        },
      });
      if (ok) {
        // Confirm recording actually started BEFORE showing listening UI + chime
        await hapticTap('LIGHT');
        playListenStartCue();
        setLiveAmplitude(0);
        const endHint = (config.asrEndMode === 'manual')
          ? '说完后轻触屏幕结束'
          : '请说话，说完轻触屏幕或停顿即可结束';
        setSurface('listening', '聆听中', null, endHint);
      }
    } finally {
      startingRecording = false;
    }
    return;
  }

  // Fallback: Android system SpeechRecognition
  await hapticTap('LIGHT');
  playListenStartCue();
  setLiveAmplitude(0);
  setSurface('listening', '聆听中', null, '请说话，说完轻触屏幕结束');
  await deviceSpeechIn.start({
    onPartial: (txt) => {
      setLiveAmplitude(0.45);
      setSurface('listening', '聆听中', txt, '');
    },
    onFinal: (txt) => {
      setLiveAmplitude(0);
      playListenEndCue();
      void hapticDoubleShort();
      void executeUserUtterance(txt);
    },
    onError: (msg) => {
      setLiveAmplitude(0);
      playErrorCue();
      setSurface('idle', getEffectiveIdleState() === 'disconnected' ? '未连电脑' : '轻触说话', null, msg);
    },
  });
}

function bindBlindGestures(surfaceEl) {
  let downX = 0;
  let downY = 0;
  let tracking = false;

  surfaceEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    downX = e.clientX;
    downY = e.clientY;
    tracking = true;
  });

  surfaceEl.addEventListener('pointerup', (e) => {
    if (!tracking) return;
    tracking = false;
    const dist = Math.hypot(e.clientX - downX, e.clientY - downY);
    if (dist > 30) return; // ignore swipe/drag
    void handleVoiceTrigger();
  });

  surfaceEl.addEventListener('pointercancel', () => {
    tracking = false;
  });
}

function bindGuardedButton(btnEl, onOpen) {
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
      if (!opened) void speaker.speakNow('已开启防误触，请长按设置按钮打开');
      return;
    }
    onOpen();
  });
}

async function init() {
  config = await loadSettingJson(CONFIG_KEY, DEFAULT_CONFIG);
  if (config.vlmBaseUrl) {
    const cleaned = sanitizeVlmBaseUrl(config.vlmBaseUrl);
    if (cleaned !== config.vlmBaseUrl) {
      config.vlmBaseUrl = cleaned;
      await saveSettingJson(CONFIG_KEY, config);
      fsLog('CONFIG', { action: 'auto_sanitized_url', url: cleaned });
    }
  }
  userProfile = normalizeProfile(await loadSettingJson(PROFILE_STORAGE_KEY, DEFAULT_PROFILE));
  await Promise.all([sessionStore.init(), episodicMemory.init()]);
  syncSettingsForm();
  startBridgeHealthLoop();
  fsLog('INIT', {
    asrMode: config.asrMode,
    asrEndMode: config.asrEndMode,
    ttsMode: config.ttsMode,
    ttsVoice: config.ttsVoice,
    vlmBaseUrl: config.vlmBaseUrl,
    vlmModel: config.vlmModel,
    hasApiKey: Boolean(config.vlmApiKey),
    hasNativeAudio: Boolean(window?.Capacitor?.Plugins?.FirstSightAudio),
  });

  // Expose structured DevTools debug handle (accessible via `adb forward` + WebView DevTools; never exposes raw API key)
  window.__FS_DEBUG__ = {
    getState() {
      return {
        uiState,
        busy,
        startingRecording,
        recordingActive: isRecordingActive(),
        usingNativeAudio: Boolean(cloudRecorder.usingNative),
        hasNativeAudioPlugin: Boolean(window?.Capacitor?.Plugins?.FirstSightAudio),
        speaking: speaker.speaking,
        bridgeState: bridgeMonitor.state,
        config: {
          ...config,
          vlmApiKey: config.vlmApiKey ? `***(${config.vlmApiKey.length} chars)` : '',
        },
        sessionStats: sessionStore.getStats(),
        episodicStats: episodicMemory.getStats(),
        recentLogs: getFsLogs(40),
      };
    },
    getLogs(limit = 80) {
      return getFsLogs(limit);
    },
    ask(text) {
      fsLog('DEBUG', { action: 'ask', text });
      return executeUserUtterance(text);
    },
    triggerVoice() {
      fsLog('DEBUG', { action: 'triggerVoice' });
      return handleVoiceTrigger();
    },
    async setConfig(partial = {}) {
      config = { ...config, ...partial };
      if (config.vlmBaseUrl) config.vlmBaseUrl = sanitizeVlmBaseUrl(config.vlmBaseUrl);
      await saveSettingJson(CONFIG_KEY, config);
      syncSettingsForm();
      startBridgeHealthLoop();
      fsLog('DEBUG', { action: 'setConfig', keys: Object.keys(partial) });
      return this.getState().config;
    },
    compactNow() {
      return triggerBackgroundCompaction(2);
    },
    testMemoryMatch(query, threshold = 0.62) {
      return episodicMemory.matchAutoMemoryByText(query, { threshold, maxResults: 3, onlyPinned: true });
    },
  };

  speaker.onStateChange = (isSpeaking) => {
    if (!isSpeaking && !busy && !isRecordingActive()) {
      setSurface('idle', getEffectiveIdleState() === 'disconnected' ? '未连电脑' : '轻触说话');
    } else if (isSpeaking && !isRecordingActive()) {
      setSurface('speaking', '播报中');
    }
  };

  bindBlindGestures($('blind-surface'));

  bindGuardedButton($('btn-settings'), () => {
    syncSettingsForm();
    renderSessionInspector();
    $('modal-settings').hidden = false;
    void speaker.speakNow('已打开设置');
  });

  $('btn-close-settings').addEventListener('click', () => {
    $('modal-settings').hidden = true;
    void speaker.speakNow('已返回主界面');
  });

  $('cfg-tts-rate').addEventListener('input', (e) => {
    $('tts-rate-val').textContent = Number(e.target.value).toFixed(2);
  });

  $('btn-test-tts').addEventListener('click', () => {
    speaker.configure({
      mode: $('cfg-tts-mode').value,
      voice: $('cfg-tts-voice').value,
      vlmBaseUrl: $('cfg-vlm-url').value.trim(),
      apiKey: $('cfg-vlm-key').value.trim(),
      rate: Number($('cfg-tts-rate').value) || 1.1,
    });
    void speaker.speakNow('你好，我是同视随身视觉助手，很高兴陪你一起看世界。');
  });

  $('btn-test-bridge').addEventListener('click', async () => {
    const msg = $('bridge-test-msg');
    msg.textContent = '正在测试连接电脑三摄桥接…';
    const t0 = performance.now();
    const res = await fetchPcBridgeFrames($('cfg-bridge-url').value, $('cfg-bridge-token').value);
    const ms = Math.round(performance.now() - t0);
    if (!res.pcReachable) {
      msg.textContent = `未连上电脑：${res.errorReason}`;
    } else if (res.freshCount > 0) {
      msg.textContent = `电脑已连 (${ms}ms) · 在线有效画面 ${res.freshCount} 路`;
    } else {
      msg.textContent = `电脑已连 (${ms}ms)，但暂未收到摄像头新画面（App 仍可独立运行）`;
    }
  });

  $('settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    config = {
      asrMode: $('cfg-asr-mode').value || 'cloud',
      asrEndMode: $('cfg-asr-end-mode').value || 'hybrid',
      ttsMode: $('cfg-tts-mode').value || 'neural',
      ttsVoice: $('cfg-tts-voice').value || 'Cherry',
      textMode: $('cfg-text-mode').value || 'transcript',
      reduceMotion: $('cfg-reduce-motion').checked,
      execMode: $('cfg-exec-mode').value,
      cameraSource: $('cfg-camera-source').value,
      bridgeUrl: $('cfg-bridge-url').value.trim(),
      bridgeToken: $('cfg-bridge-token').value.trim() || 'hjl',
      vlmBaseUrl: sanitizeVlmBaseUrl($('cfg-vlm-url').value),
      vlmApiKey: $('cfg-vlm-key').value.trim(),
      vlmModel: $('cfg-vlm-model').value.trim() || 'qwen3.8-flash',
      ttsRate: Number($('cfg-tts-rate').value) || 1.1,
      guardSettings: $('cfg-guard-settings').checked,
      autoPhoneCameraFallback: $('cfg-auto-phone-fallback').checked,
    };
    await saveSettingJson(CONFIG_KEY, config);
    syncSettingsForm();
    startBridgeHealthLoop();
    $('modal-settings').hidden = true;
    setSurface('idle', getEffectiveIdleState() === 'disconnected' ? '未连电脑' : '轻触说话', '', '');
    fsLog('CONFIG', { action: 'saved', vlmBaseUrl: config.vlmBaseUrl, vlmModel: config.vlmModel, asrEndMode: config.asrEndMode });
    void speaker.speakNow('设置已保存，已返回主界面');
  });

  $('fallback-text-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const val = $('fallback-input').value.trim();
    if (!val) return;
    $('fallback-input').value = '';
    $('modal-settings').hidden = true;
    void executeUserUtterance(val);
  });

  $('btn-compact-now')?.addEventListener('click', async () => {
    const statEl = $('session-stats-line');
    if (statEl) statEl.textContent = '正在执行后台 LLM 语义压缩…';
    const res = await triggerBackgroundCompaction(2);
    renderSessionInspector();
    void speaker.speakNow(
      res.compacted
        ? `已完成记忆压缩，合并了${res.mergedCount}条历史记录`
        : '当前还没有需要压缩的溢出历史对话',
    );
  });

  $('btn-reset-session').addEventListener('click', async () => {
    await sessionStore.resetSession();
    renderSessionInspector();
    void speaker.speakNow('已开启新会话');
  });

  $('btn-reset-learned').addEventListener('click', async () => {
    userProfile = resetLearnedPreferences(userProfile);
    await persistProfile();
    renderSessionInspector();
    void speaker.speakNow('已重置习得偏好');
  });

  $('btn-clear-episodic').addEventListener('click', async () => {
    await episodicMemory.clearAll();
    renderSessionInspector();
    void speaker.speakNow('已清空本地情景记忆');
  });
}

void init();
