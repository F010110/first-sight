import { runAgentTurn, runBackgroundSessionCompaction } from './agent-runtime.js';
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
  hapticTap,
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

const CONFIG_KEY = 'first_sight_app_config_v1';
const DEFAULT_CONFIG = {
  theme: 'dark', // 'dark' | 'light' pure monochrome
  execMode: 'phone-direct',
  cameraSource: 'pc-bridge',
  bridgeUrl: 'http://192.168.137.1:8890',
  bridgeToken: 'hjl',
  vlmBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  vlmApiKey: '',
  vlmModel: 'qwen3.8-flash',
  ttsRate: 1.15,
  guardSettings: false,
  autoPhoneCameraFallback: false,
};

const $ = (id) => document.getElementById(id);

const tts = new StreamingLocalTts();
const speechIn = new LocalSpeechInput();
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

function applyTheme() {
  const theme = config.theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', theme === 'light' ? '#ffffff' : '#000000');
  }
}

async function persistProfile() {
  await saveSettingJson(PROFILE_STORAGE_KEY, userProfile);
}

function setConnStatus(level, label) {
  const el = $('conn-status');
  if (!el) return;
  el.className = `conn-status ${level || ''}`;
  $('conn-label').textContent = label;
}

function setSurface(mode, title, sub = undefined, question = undefined, body = undefined) {
  $('blind-surface').className = `blind-surface ${mode || ''}`;
  $('blind-state').textContent = title;
  if (sub !== undefined) {
    const sEl = $('blind-sub');
    if (sub) {
      sEl.textContent = sub;
      sEl.hidden = false;
    } else {
      sEl.hidden = true;
    }
  }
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

function updateModeStatusLabel() {
  if (config.execMode === 'phone-direct' && !config.vlmApiKey) {
    setConnStatus('warn', '请在右上角设置填写 API Key');
    return;
  }
  if (config.cameraSource === 'phone-camera') {
    setConnStatus('', '手机独立运行 · 自带相机');
    return;
  }
  const pill = bridgeMonitor.getStatusPill();
  setConnStatus(pill.level, pill.label);
}

function handleBridgeMonitorResult(res, { allowVoice = true } = {}) {
  updateModeStatusLabel();
  if (allowVoice && res.voiceNotice && !busy && !tts.speaking && !speechIn.active) {
    void tts.speakNow(res.voiceNotice);
  }
}

function startBridgeHealthLoop() {
  if (bridgeProbeTimer) {
    clearInterval(bridgeProbeTimer);
    bridgeProbeTimer = null;
  }
  bridgeMonitor.reset();
  if (config.cameraSource !== 'pc-bridge') {
    updateModeStatusLabel();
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

function syncSettingsForm() {
  $('cfg-theme').value = config.theme === 'light' ? 'light' : 'dark';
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
  tts.setRate(config.ttsRate);
  applyTheme();
  updateModeStatusLabel();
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
      : '<div class="field-hint">暂无压缩摘要或偏好（持续使用满 12 轮后自动后台语义压缩，也可点击下方手动触发）。</div>';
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
  tag.textContent = `持续关注中：${target}`;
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
          setSurface('alert', '发现关注目标', `持续关注：${watchTarget}`, undefined, msg);
          void tts.speakNow(msg);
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

/**
 * Non-throwing frame fetcher used by VLM visual skills.
 */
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
    setSurface('', '轻触屏幕说话', '', null, msg);
    void tts.speakNow(msg);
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
      tts.setRate(config.ttsRate);
      void saveSettingJson(CONFIG_KEY, config);
    }
    void persistProfile();
  }

  const rate = useSlow ? 0.85 : null;
  await hapticTap('LIGHT');
  playTone(useSlow ? 520 : 640, 0.06);
  setSurface('speaking', useSlow ? '慢速重读…' : '正在重读…', '', null, last);
  speechStartedAtMs = Date.now();
  await tts.speakNow(last, rate);
}

/**
 * Strict Skill Executor called ONLY by the VLM inside runAgentTurn().
 */
async function executeVlmSkill(skillName, args = {}) {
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
          note: `【技能：全景环视】已附上视角：${snap.frames.map((f) => f.direction).join('、')}；缺失视角：${snap.missingDirections.join('、') || '无'}。请用简洁口语按方位交代关键布局，绝不编造缺失方向。`,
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
        return {
          toolOutput: { available: false, notice: snap.notice },
        };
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
        return {
          toolOutput: { available: false, notice: snap.notice },
        };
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
      if (!target) {
        return { toolOutput: { ok: false, error: '未指定要持续关注的目标' } };
      }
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
      const changes = [];

      if (args.direction_style === 'clock' || args.direction_style === 'relative') {
        userProfile = normalizeProfile({ ...userProfile, directionStyle: args.direction_style });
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
      if (changes.length > 0) {
        await persistProfile();
      }

      let pinnedPhoto = false;
      if (kind === 'pin_scene' || kind === 'pin_object' || args.pin_current_frame) {
        let frames = sessionStore.getLatestLiveSnapshot()?.frames || [];
        if (!frames.length) {
          const snap = await acquireFramesGracefully({ forcePhoneCamera: false });
          frames = snap.frames;
        }
        await episodicMemory.pinMemory({
          sceneTag: args.scene_tag || '',
          entityName: args.entity_name || '',
          description: args.summary || args.scene_tag || args.entity_name || '用户钉选记忆',
          frames,
        });
        pinnedPhoto = frames.length > 0;
        changes.push(`情景钉选=${args.scene_tag || args.entity_name || '已保存'}`);
      }

      return {
        toolOutput: {
          ok: true,
          persisted: true,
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
        setSurface('speaking', '已开启新会话', '', null, msg);
        void tts.speakNow(msg);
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
    setSurface('', '轻触屏幕说话', '');
    return;
  }

  // Only zero-latency local playback repeat/slow-read bypasses network
  const instant = matchInstantLocalShortcut(text);
  if (instant && instant.action === 'repeat_last') {
    await triggerRepeatLast(Boolean(instant.slow));
    return;
  }

  // Implicit online learning: detect repeated follow-up topics to auto-promote salience slots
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
  await tts.stop();
  playTone(540, 0.06);

  setSurface('thinking', '正在思考…', '', text, '');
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
      setSurface('speaking', '正在播报…', '', text, res.answer);
      speechStartedAtMs = Date.now();
      await tts.speakNow(res.answer);
      return;
    }

    // Pure offline recall if user has not entered API key yet
    if (!config.vlmApiKey) {
      stopThinkingCue();
      const localRecall = episodicMemory.formatDirectRecallSummary(text);
      const msg = localRecall || '请先点击右上角“设置”填写大模型 API Key';
      setSurface('speaking', localRecall ? '本地记忆' : '需要设置', '', text, msg);
      speechStartedAtMs = Date.now();
      await tts.speakNow(msg);
      return;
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
      skillExecutor: executeVlmSkill,
      signal: currentAbort.signal,
      onSkillStart: (_name, displayName) => {
        setSurface('thinking', `正在${displayName}…`, `技能：${displayName}`, text);
      },
      onDelta: (partial) => {
        setSurface(firstSpoken ? 'speaking' : 'thinking', firstSpoken ? '正在播报…' : '正在回答…', undefined, text, partial);
      },
      onSentence: (sentence) => {
        if (!firstSpoken) {
          firstSpoken = true;
          speechStartedAtMs = Date.now();
          stopThinkingCue();
          setSurface('speaking', '正在播报…', undefined, text);
        }
        tts.enqueue(sentence);
      },
    });

    stopThinkingCue();

    // Silently persist captured visual episode to IndexedDB when live frames were used
    if (result.capturedLiveFrames.length > 0 && result.answer) {
      void episodicMemory.recordEpisode({
        question: text,
        summary: result.answer,
        frames: result.capturedLiveFrames,
        source: result.skillsUsed[0] || 'agent',
      });
    }

    // Fire-and-forget background LLM semantic compaction when overflow turns accumulate (0ms voice latency!)
    void triggerBackgroundCompaction(8);

    if (!result.directHandled) {
      const skillHint = result.skillsUsed.length ? `已用技能：${result.skillsUsed.join(' / ')}` : '';
      setSurface(
        tts.speaking ? 'speaking' : '',
        tts.speaking ? '正在播报…' : '轻触屏幕说话',
        skillHint,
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
    setSurface('alert', '轻触屏幕重试', '', text, msg);
    void tts.speakNow(msg);
  } finally {
    stopThinkingCue();
    busy = false;
    currentAbort = null;
  }
}

async function handleVoiceTrigger() {
  if (tts.speaking) {
    const spokenElapsed = Date.now() - speechStartedAtMs;
    await tts.stop();
    if (speechStartedAtMs > 0 && spokenElapsed > 250 && spokenElapsed < 2800) {
      userProfile = recordEarlyBargeInSignal(userProfile, sessionStore.getLastSkillUsed());
      void persistProfile();
    }
  }
  if (speechIn.active) {
    await speechIn.stop();
    setSurface('', '轻触屏幕说话', '');
    return;
  }
  await hapticTap('LIGHT');
  playListenStartCue();
  setSurface('listening', '正在聆听…', '', null, '请直接说话…');

  await speechIn.start({
    onPartial: (txt) => {
      setSurface('listening', '正在聆听…', '', txt, '');
    },
    onFinal: (txt) => {
      void executeUserUtterance(txt);
    },
    onError: (msg) => {
      playErrorCue();
      setSurface('alert', '轻触屏幕说话', '', null, msg);
    },
  });
}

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
      playQuickScanCue();
      void executeUserUtterance('帮我环视一下周围有什么');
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
      lastTapAt = 0;
      if (singleTapTimer) {
        clearTimeout(singleTapTimer);
        singleTapTimer = null;
      }
      void triggerRepeatLast(false);
    } else {
      lastTapAt = now;
      singleTapTimer = setTimeout(() => {
        singleTapTimer = null;
        void handleVoiceTrigger();
      }, 240);
    }
  });

  surfaceEl.addEventListener('pointercancel', cancelPress);
  surfaceEl.addEventListener('pointerleave', cancelPress);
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
      if (!opened) void tts.speakNow('已开启防误触，请长按设置按钮打开');
      return;
    }
    onOpen();
  });
}

async function init() {
  config = await loadSettingJson(CONFIG_KEY, DEFAULT_CONFIG);
  userProfile = normalizeProfile(await loadSettingJson(PROFILE_STORAGE_KEY, DEFAULT_PROFILE));
  await Promise.all([sessionStore.init(), episodicMemory.init()]);
  syncSettingsForm();
  startBridgeHealthLoop();

  tts.onStateChange = (isSpeaking) => {
    if (!isSpeaking && !busy && !speechIn.active) {
      $('blind-surface').classList.remove('speaking');
      $('blind-state').textContent = '轻触屏幕说话';
    }
  };

  bindBlindGestures($('blind-surface'));

  window.addEventListener('first-sight-volume-trigger', () => {
    void handleVoiceTrigger();
  });
  window.addEventListener('first-sight-quick-scan', () => {
    playQuickScanCue();
    void executeUserUtterance('帮我环视一下周围有什么');
  });

  bindGuardedButton($('btn-settings'), () => {
    syncSettingsForm();
    renderSessionInspector();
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
    void tts.speakNow('你好，我是随身视觉助手，本地语音已就绪。');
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
      theme: $('cfg-theme').value === 'light' ? 'light' : 'dark',
      execMode: $('cfg-exec-mode').value,
      cameraSource: $('cfg-camera-source').value,
      bridgeUrl: $('cfg-bridge-url').value.trim(),
      bridgeToken: $('cfg-bridge-token').value.trim() || 'hjl',
      vlmBaseUrl: $('cfg-vlm-url').value.trim(),
      vlmApiKey: $('cfg-vlm-key').value.trim(),
      vlmModel: $('cfg-vlm-model').value.trim() || 'qwen3.8-flash',
      ttsRate: Number($('cfg-tts-rate').value) || 1.15,
      guardSettings: $('cfg-guard-settings').checked,
      autoPhoneCameraFallback: $('cfg-auto-phone-fallback').checked,
    };
    await saveSettingJson(CONFIG_KEY, config);
    syncSettingsForm();
    startBridgeHealthLoop();
    $('modal-settings').hidden = true;
    void tts.speakNow('设置已保存，已返回主界面');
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
    void tts.speakNow(
      res.compacted
        ? `已完成记忆压缩，合并了${res.mergedCount}条历史记录`
        : '当前还没有需要压缩的溢出历史对话',
    );
  });

  $('btn-reset-session').addEventListener('click', async () => {
    await sessionStore.resetSession();
    renderSessionInspector();
    void tts.speakNow('已开启新会话');
  });

  $('btn-reset-learned').addEventListener('click', async () => {
    userProfile = resetLearnedPreferences(userProfile);
    await persistProfile();
    renderSessionInspector();
    void tts.speakNow('已重置习得偏好');
  });

  $('btn-clear-episodic').addEventListener('click', async () => {
    await episodicMemory.clearAll();
    renderSessionInspector();
    void tts.speakNow('已清空本地情景记忆');
  });
}

void init();
