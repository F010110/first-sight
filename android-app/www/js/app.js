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
import {
  addPersonalNote,
  applyVisionPreset,
  DEFAULT_PROFILE,
  getLearnedBeliefsList,
  getProfileSummaryTags,
  normalizeProfile,
  PROFILE_STORAGE_KEY,
  recordEarlyBargeInSignal,
  recordFollowupSlotSignal,
  recordSlowRepeatSignal,
  removePersonalNote,
  resetLearnedPreferences,
  setExplicitSalienceSlot,
} from './personalization.js';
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
  autoPhoneCameraFallback: false,
};

const SKILL_LABELS = {
  describe_surroundings: '全景环视',
  guided_ocr: '读字引导',
  daily_check: '状态核查',
  memory_recall: '记忆回溯',
  pin_memory: '钉选记忆',
  chat_only: '快捷对话',
  followup_qa: '连续追问',
};

const $ = (id) => document.getElementById(id);

const tts = new StreamingLocalTts();
const speechIn = new LocalSpeechInput();
const workingMemory = new BoundedWorkingMemory({ maxTurns: 4, maxVisualSnapshots: 2 });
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
let lastAnsweredSkillId = 'followup_qa';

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

async function hapticFeedback(level = 'LIGHT') {
  if (userProfile.hapticStrength === 'off') return;
  const mapped =
    userProfile.hapticStrength === 'strong'
      ? level === 'LIGHT'
        ? 'MEDIUM'
        : 'HEAVY'
      : level;
  await hapticTap(mapped);
}

function escapeHtml(raw) {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function applyProfileToUi() {
  const root = document.documentElement;
  root.setAttribute('data-theme', userProfile.theme);
  root.setAttribute('data-scale', userProfile.textScale);
  root.setAttribute('data-preset', userProfile.preset);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', userProfile.theme === 'light_hc' ? '#faf9f5' : '#070a10');
  }
  const tagsEl = $('profile-tags');
  if (tagsEl) {
    const tags = getProfileSummaryTags(userProfile, episodicMemory.getStats());
    tagsEl.innerHTML = tags
      .map((t, idx) => `<span class="profile-tag${idx === 0 ? ' highlight' : ''}">${escapeHtml(t)}</span>`)
      .join('');
  }
}

function renderPersonalNotes() {
  const listEl = $('prof-notes-list');
  if (!listEl) return;
  if (!userProfile.personalNotes.length) {
    listEl.innerHTML = '<div class="field-hint">暂无个人备注。可在此添加，或直接语音说“记住我的水杯是蓝色的”“记住我对青霉素过敏”。</div>';
    return;
  }
  const catLabel = { health: '用药/健康', item: '常找物品', habit: '生活习惯' };
  listEl.innerHTML = userProfile.personalNotes
    .map(
      (n) => `
      <div class="note-item">
        <div class="note-item-left">
          <span class="note-cat">${catLabel[n.category] || '习惯'}</span>
          <span>${escapeHtml(n.text)}</span>
        </div>
        <button type="button" class="note-del" data-del-note="${escapeHtml(n.id)}">删除</button>
      </div>`,
    )
    .join('');
}

function syncProfileForm() {
  $('prof-theme').value = userProfile.theme;
  $('prof-text-scale').value = userProfile.textScale;
  $('prof-direction').value = userProfile.directionStyle;
  $('prof-verbosity').value = userProfile.verbosity;
  $('prof-name').value = userProfile.userName;
  $('prof-haptic').value = userProfile.hapticStrength;
  $('prof-safety').checked = Boolean(userProfile.safetyPriority);
  document.querySelectorAll('[data-preset-btn]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-preset-btn') === userProfile.preset);
  });
  renderPersonalNotes();
  applyProfileToUi();
}

async function persistProfile() {
  await saveSettingJson(PROFILE_STORAGE_KEY, userProfile);
  applyProfileToUi();
}

function setConnPill(status, label) {
  const pill = $('conn-pill');
  pill.className = `status-pill ${status || ''}`;
  $('conn-label').textContent = label;
}

function updateBridgeBanner(state) {
  const banner = $('bridge-banner');
  const txt = $('bridge-banner-text');
  if (!banner || !txt) return;

  if (config.cameraSource !== 'pc-bridge') {
    banner.hidden = true;
    return;
  }
  if (state === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE) {
    banner.className = 'bridge-banner';
    txt.textContent = '已连电脑，暂未收到摄像头图片 · 仍可语音对话或查本地记忆';
    banner.hidden = false;
  } else if (state === BRIDGE_STATES.PC_DISCONNECTED) {
    banner.className = 'bridge-banner err';
    txt.textContent = '未连接到电脑 · 手机独立运行中（对话/记忆/手机相机可用）';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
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
  if (config.execMode === 'phone-direct' && !config.vlmApiKey) {
    setConnPill('warn', '请先填 API Key');
    updateBridgeBanner(BRIDGE_STATES.UNKNOWN);
    return;
  }
  if (config.cameraSource === 'phone-camera') {
    setConnPill('', '手机独立 · 自带相机');
    updateBridgeBanner(BRIDGE_STATES.UNKNOWN);
    return;
  }
  const pill = bridgeMonitor.getStatusPill();
  setConnPill(pill.level, pill.label);
  updateBridgeBanner(bridgeMonitor.state);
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
  if ($('cfg-auto-phone-fallback')) {
    $('cfg-auto-phone-fallback').checked = Boolean(config.autoPhoneCameraFallback);
  }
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
          await hapticFeedback('HEAVY');
          playAlertCue();
          setSurface('alert', '发现关注目标', `持续关注：${watchTarget}`, msg);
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
 * Non-throwing frame acquisition:
 * Never crashes the app when PC is disconnected or PC has no camera image!
 * Returns { frames, missingDirections, liveCameraNotice, source }.
 */
async function acquireFramesGracefully({ forcePhoneCamera = false } = {}) {
  if (forcePhoneCamera || config.cameraSource === 'phone-camera') {
    try {
      const frame = await capturePhoneCameraFrame();
      return { frames: [frame], missingDirections: [], liveCameraNotice: '', source: 'phone' };
    } catch (err) {
      return {
        frames: [],
        missingDirections: ['front', 'left', 'right'],
        liveCameraNotice: `未能调用手机相机（${err?.message || '已取消或无权限'}）`,
        source: 'none',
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
    return {
      frames: bridge.frames,
      missingDirections: bridge.missingDirections || [],
      liveCameraNotice: '',
      source: 'pc-bridge',
    };
  }

  // Optional automatic phone-camera fallback if user enabled it in Settings
  if (config.autoPhoneCameraFallback) {
    try {
      const phoneFrame = await capturePhoneCameraFrame();
      return {
        frames: [phoneFrame],
        missingDirections: [],
        liveCameraNotice: '',
        source: 'phone-fallback',
      };
    } catch {}
  }

  const notice = bridge.pcReachable
    ? '手机已连接到电脑，但电脑暂未收到三摄帽子的实时画面'
    : '当前未连接到电脑桥接服务，无法获取电脑摄像头图片';

  return {
    frames: [],
    missingDirections: ['front', 'left', 'right'],
    liveCameraNotice: notice,
    source: 'none',
  };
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

  // Implicit Online Preference Learning: repeated slow re-reads adapt pacing & clarity!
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
  await hapticFeedback('LIGHT');
  playTone(useSlow ? 520 : 640, 0.06);
  setSurface('speaking', useSlow ? '慢速重读…' : '正在重读…', useSlow ? '慢速复述（0.85x）' : '复述上一条', last, '本地零延迟重播');
  speechStartedAtMs = Date.now();
  await tts.speakNow(last, rate);
}

async function executeQuestion(rawText, forcedSkill = null) {
  const routed = forcedSkill || routeToSkill(rawText, { hasPreviousTurn: workingMemory.summaryCount().turns > 0 });
  if (!routed) {
    setSurface('', '轻触屏幕说话');
    return;
  }

  // 1. Instant local repeat / slow re-read
  if (routed.skill === 'repeat_last') {
    await triggerRepeatLast(Boolean(routed.slow));
    return;
  }

  // 2. Clear short-term conversation context (keeps persistent episodic memory safe!)
  if (routed.skill === 'clear_context') {
    workingMemory.clear();
    const msg = '已开启新话题，清空了刚才的短期对话上下文，本地情景记忆仍已保留';
    playTone(600, 0.07);
    setSurface('', '轻触屏幕说话', `你说：${routed.rawText}`, msg, '');
    void tts.speakNow(msg);
    return;
  }

  // 3. Pin current scene / personal object into phone-local persistent episodic memory
  if (routed.skill === 'pin_memory') {
    setSurface('thinking', '正在保存本地记忆…', `钉选记忆：${routed.rawText}`, '');
    const snap = await acquireFramesGracefully({ forcePhoneCamera: Boolean(routed.forcePhoneCamera) });
    const framesToPin = snap.frames.length ? snap.frames : (workingMemory.getLatestSnapshot()?.frames || []);
    await episodicMemory.pinMemory({
      sceneTag: routed.pin.sceneTag,
      entityName: routed.pin.entityName,
      description: routed.pin.description,
      frames: framesToPin,
    });
    applyProfileToUi();
    await hapticFeedback('MEDIUM');
    playTone(740, 0.07);
    const hasPic = framesToPin.length > 0 ? '并保存了当前画面快照' : '（当前无实时图，已保存文字记录）';
    const msg = `已永久记入手机本地记忆：${routed.pin.description}，${hasPic}`;
    setSurface('speaking', '已记入本地记忆', `钉选记忆：${routed.rawText}`, msg, '本地 IndexedDB 持久化');
    void tts.speakNow(msg);
    return;
  }

  // 4. Instant local user personalization & online correction voice command
  if (routed.skill === 'personalize_update') {
    const cmd = routed.command;
    let spoken = cmd.spoken || '个性化设置已更新';
    if (cmd.action === 'set_preset') {
      const applied = applyVisionPreset(userProfile, cmd.preset);
      userProfile = applied.profile;
      if (applied.appPatch) {
        config = { ...config, ...applied.appPatch };
        await saveSettingJson(CONFIG_KEY, config);
        syncSettingsForm();
      }
      await persistProfile();
      syncProfileForm();
    } else if (cmd.action === 'patch_profile') {
      userProfile = normalizeProfile({ ...userProfile, ...cmd.patch });
      await persistProfile();
      syncProfileForm();
    } else if (cmd.action === 'set_salience') {
      userProfile = setExplicitSalienceSlot(userProfile, cmd.skillId, cmd.slotLabel);
      await persistProfile();
      syncProfileForm();
    } else if (cmd.action === 'reset_learned') {
      userProfile = resetLearnedPreferences(userProfile);
      await persistProfile();
      syncProfileForm();
    } else if (cmd.action === 'add_note') {
      userProfile = addPersonalNote(userProfile, cmd.note, cmd.category);
      await persistProfile();
      syncProfileForm();
    } else if (cmd.action === 'remove_note') {
      const res = removePersonalNote(userProfile, cmd.keyword);
      userProfile = res.profile;
      await persistProfile();
      syncProfileForm();
      spoken = res.removed ? `已从个人习惯中删除：${res.removed.text}` : `没有找到关于“${cmd.keyword}”的个人记录`;
    }
    await hapticFeedback('MEDIUM');
    playTone(700, 0.07);
    setSurface('speaking', '偏好已更新', `在线偏好学习：${routed.rawText}`, spoken, '本地即时生效 · 零模型消耗');
    void tts.speakNow(spoken);
    return;
  }

  // 5. Watch stop / start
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

  // Implicit Online Learning: track repeated follow-up attributes to auto-promote salience slots
  if (routed.isFollowup) {
    const slotUpdate = recordFollowupSlotSignal(userProfile, lastAnsweredSkillId || routed.skill, routed.question);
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

  const skillTag = SKILL_LABELS[routed.skill] || '视觉问答';
  setSurface('thinking', '正在思考…', `${skillTag}：${routed.question}`, '', '');
  startThinkingCue();

  const t0 = performance.now();
  let frameFetchMs = 0;

  try {
    // Pure local recall fallback if no API key configured yet
    if (config.execMode === 'phone-direct' && !config.vlmApiKey && routed.skill === 'memory_recall') {
      stopThinkingCue();
      const localRecall = episodicMemory.formatDirectRecallSummary(routed.question);
      const msg = localRecall || '手机本地还没有关于这个物品的情景记忆，填入 API Key 后可实时识别并自动沉淀记忆';
      setSurface('speaking', '本地记忆回溯', `${skillTag}：${routed.question}`, msg, '离线本地检索');
      speechStartedAtMs = Date.now();
      await tts.speakNow(msg);
      return;
    }

    if (config.execMode === 'pc-proxy') {
      const res = await askViaPcProxy({
        bridgeUrl: config.bridgeUrl,
        token: config.bridgeToken,
        question: routed.question,
      });
      stopThinkingCue();
      lastAnsweredSkillId = routed.skill;
      workingMemory.recordTurn({
        skillId: routed.skill,
        question: routed.question,
        answer: res.answer,
        hadFreshFrames: true,
      });
      setSurface('speaking', '正在播报…', `${skillTag}：${routed.question}`, res.answer, `总耗时 ${res.totalMs}ms · 本地零延迟播报`);
      speechStartedAtMs = Date.now();
      await tts.speakNow(res.answer);
      return;
    }

    // Phone-direct fast streaming path with Graceful Offline Degradation + Persistent Episodic Memory!
    let frames = [];
    let missingDirections = [];
    let previousSnapshot = null;
    let liveCameraNotice = '';

    if (routed.needFreshFrames) {
      const tf0 = performance.now();
      setSurface('thinking', '正在获取画面…', `${skillTag}：${routed.question}`, '');
      const snap = await acquireFramesGracefully({ forcePhoneCamera: Boolean(routed.forcePhoneCamera) });
      frames = snap.frames;
      missingDirections = snap.missingDirections;
      liveCameraNotice = snap.liveCameraNotice;
      frameFetchMs = Math.round(performance.now() - tf0);

      // If no live frames arrived, gracefully attach latest short-term snapshot as historical context
      if (frames.length === 0) {
        const cached = workingMemory.getLatestSnapshot();
        if (cached) previousSnapshot = cached;
      }
    }

    if (routed.includePreviousSnapshot && !previousSnapshot) {
      previousSnapshot = workingMemory.getPreviousDistinctSnapshot(frames);
    }

    // Query-Time retrieval from phone-local persistent episodic visual memory (<5ms)
    const episodicHit =
      routed.useEpisodicMemory || frames.length === 0
        ? episodicMemory.retrieveForQuery(routed.question, { maxResults: 2 })
        : { contextText: '', refFrame: null, episodes: [], entityProfiles: [] };

    const historyMessages =
      routed.skill === 'describe_surroundings' ? [] : workingMemory.getRecentHistoryMessages();

    setSurface(
      'thinking',
      frames.length === 0 && liveCameraNotice ? '无实时图 · 记忆/对话推理中…' : '正在生成回答…',
      `${skillTag}：${routed.question}`,
      '',
    );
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
      episodicContextText: episodicHit.contextText,
      episodicRefFrame: episodicHit.refFrame,
      liveCameraNotice,
      userProfile,
      signal: currentAbort.signal,
      onDelta: (partial) => {
        setSurface(firstSpoken ? 'speaking' : 'thinking', firstSpoken ? '正在播报…' : '正在回答…', undefined, partial);
      },
      onSentence: (sentence) => {
        if (!firstSpoken) {
          firstSpoken = true;
          speechStartedAtMs = Date.now();
          stopThinkingCue();
          const firstAudioMs = Math.round(performance.now() - t0);
          const camTag = frames.length > 0 ? `拉图 ${frameFetchMs}ms` : '无电脑图(降级运行)';
          const memTag = episodicHit.episodes.length || episodicHit.entityProfiles.length ? ' · 命中本地记忆' : '';
          setSurface(
            'speaking',
            '正在播报…',
            undefined,
            undefined,
            `${skillTag} · ${camTag} · 首句 ${firstAudioMs}ms${memTag}`,
          );
        }
        tts.enqueue(sentence);
      },
    });

    stopThinkingCue();
    lastAnsweredSkillId = routed.skill;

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
      // Silently persist visual episode + entity-scene stats to phone IndexedDB (zero latency impact!)
      if (frames.length > 0) {
        void episodicMemory
          .recordEpisode({
            question: routed.question,
            summary: res.answer,
            frames,
            source: routed.skill,
          })
          .then(() => applyProfileToUi());
      }
    }

    const memStats = workingMemory.summaryCount();
    const epStats = episodicMemory.getStats();
    const totalMs = Math.round(performance.now() - t0);
    const camTag = frames.length > 0 ? `拉图 ${frameFetchMs}ms` : '无电脑图降级';
    setSurface(
      tts.speaking ? 'speaking' : '',
      tts.speaking ? '正在播报…' : '轻触屏幕说话',
      `${skillTag}：${routed.question}`,
      res.answer || '已完成',
      `${skillTag} · ${camTag} · 总计 ${totalMs}ms · 情景记忆 ${epStats.episodeCount} · 对话 ${memStats.turns}轮`,
    );
  } catch (err) {
    stopThinkingCue();
    if (err?.name === 'AbortError') return;
    await hapticFeedback('HEAVY');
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
  await hapticFeedback('MEDIUM');
  playQuickScanCue();
  await executeQuestion('一键环视周围环境', {
    skill: 'describe_surroundings',
    question: '请用两到三句简短口语说明我正前方、左侧和右侧的环境布局和重要物体。',
    needFreshFrames: true,
    includePreviousSnapshot: false,
    useEpisodicMemory: true,
    forcePhoneCamera: false,
    isFollowup: false,
    rawText: '一键环视周围环境',
  });
}

async function handleVoiceTrigger() {
  // Barge-in: tapping while speaking stops TTS immediately and records early-interruption signal!
  if (tts.speaking) {
    const spokenElapsed = Date.now() - speechStartedAtMs;
    await tts.stop();
    if (speechStartedAtMs > 0 && spokenElapsed > 250 && spokenElapsed < 2800) {
      userProfile = recordEarlyBargeInSignal(userProfile, lastAnsweredSkillId);
      void persistProfile();
    }
  }
  if (speechIn.active) {
    await speechIn.stop();
    setSurface('', '轻触屏幕说话');
    return;
  }
  await hapticFeedback('LIGHT');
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

function bindGuardedTopButton(btnEl, onOpen) {
  let holdTimer = null;
  let opened = false;

  btnEl.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    opened = false;
    if (!config.guardSettings) return;
    holdTimer = setTimeout(() => {
      opened = true;
      void hapticFeedback('MEDIUM');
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

function renderMemoryModal() {
  const stats = episodicMemory.getStats();
  const beliefs = getLearnedBeliefsList(userProfile);

  const subEl = $('mem-stats-sub');
  if (subEl) {
    subEl.textContent = `本地持久化：${stats.episodeCount} 条情景（${stats.pinnedCount} 钉选）· ${stats.entityCount} 个物品档案 · ${beliefs.length} 条习得偏好`;
  }

  // 1. Online-learned preference beliefs
  const beliefsEl = $('learned-beliefs-list');
  if (beliefsEl) {
    if (!beliefs.length) {
      beliefsEl.innerHTML =
        '<div class="field-hint">系统会在日常使用中自动学习（如提前打断学极简、连续追问学优先播报、口语说“以后看药先念有效期”）。</div>';
    } else {
      beliefsEl.innerHTML = beliefs
        .map(
          (b) => `
          <div class="note-item">
            <div class="note-item-left">
              <span class="note-cat">${b.kind === 'explicit' ? '口语纠偏' : '行为习得'}</span>
              <span><strong>${escapeHtml(b.label)}</strong> · ${escapeHtml(b.detail)}</span>
            </div>
          </div>`,
        )
        .join('');
    }
  }

  // 2. Personal Entity Profiles
  const entEl = $('entity-profiles-list');
  if (entEl) {
    if (!stats.topEntities.length) {
      entEl.innerHTML = '<div class="field-hint">尚无物品档案。正常问答或语音说“记住我把钥匙放在书桌”后自动沉淀。</div>';
    } else {
      entEl.innerHTML = stats.topEntities
        .map((p) => {
          const topSc = Object.entries(p.sceneCounts || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 2)
            .map(([sc, cnt]) => `${sc}(${cnt}次)`)
            .join('、');
          const thumbHtml = p.refThumbBase64
            ? `<img class="ep-thumb" src="data:image/jpeg;base64,${p.refThumbBase64}" alt="${escapeHtml(p.displayName)}" />`
            : '';
          return `
            <div class="entity-card">
              ${thumbHtml}
              <div class="ep-body">
                <div class="ep-meta"><span>${escapeHtml(p.displayName)}</span><span>${formatRelativeAge(p.lastSeenAt)}</span></div>
                <div>${p.lastSeenScene ? `上次位置：${escapeHtml(p.lastSeenScene)}` : '已建档'}${topSc ? ` · 常见：${escapeHtml(topSc)}` : ''}</div>
              </div>
            </div>`;
        })
        .join('');
    }
  }

  // 3. Persistent Visual Episodic Records
  const listEl = $('mem-list');
  if (listEl) {
    if (!stats.recentEpisodes.length) {
      listEl.innerHTML =
        '<div class="mem-item">暂无持久化情景记录。进行一次视觉提问或语音说“记住这是我的书桌”后会自动存入手机本地。</div>';
    } else {
      listEl.innerHTML = stats.recentEpisodes
        .map((ep) => {
          const thumbHtml = ep.thumbBase64
            ? `<img class="ep-thumb" src="data:image/jpeg;base64,${ep.thumbBase64}" alt="情景快照" />`
            : '';
          const pinBadge = ep.pinned ? '📌 ' : '';
          const sceneTxt = ep.sceneTag ? `[${escapeHtml(ep.sceneTag)}] ` : '';
          const entsTxt = ep.entities?.length ? ` · ${escapeHtml(ep.entities.join('/'))}` : '';
          return `
            <div class="ep-card">
              ${thumbHtml}
              <div class="ep-body">
                <div class="ep-meta">
                  <span>${pinBadge}${formatRelativeAge(ep.timestamp)} (${escapeHtml(ep.timeSlot)})</span>
                  <span>${sceneTxt}${entsTxt}</span>
                </div>
                <div>${escapeHtml(ep.summary)}</div>
              </div>
              <button type="button" class="note-del" data-del-ep="${escapeHtml(ep.id)}">删</button>
            </div>`;
        })
        .join('');
    }
  }
}

async function refreshSpatialStatus() {
  const box = $('spatial-status-box');
  if (!box || !config.bridgeUrl) return;
  try {
    const base = config.bridgeUrl.replace(/\/+$/, '');
    const r = await fetch(`${base}/api/spatial/status?token=${encodeURIComponent(config.bridgeToken || 'hjl')}`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return;
    const s = await r.json();
    box.textContent =
      s.mode === 'rgbd_live'
        ? `下一代深度接口在线：${s.sensorName}（已收 ${s.packetsReceived} 帧）`
        : `下一代深度接口已预留（当前纯视觉情景记忆模式，深度包 ${s.packetsReceived || 0}）`;
  } catch {
    box.textContent = '下一代深度接口已预留（当前手机独立运行，本地情景记忆照常可用）';
  }
}

async function init() {
  config = await loadSettingJson(CONFIG_KEY, DEFAULT_CONFIG);
  userProfile = normalizeProfile(await loadSettingJson(PROFILE_STORAGE_KEY, DEFAULT_PROFILE));
  await episodicMemory.init();
  syncSettingsForm();
  syncProfileForm();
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
    void triggerQuickPanoramicScan();
  });

  // Soft offline banner quick "用手机看" button
  $('btn-banner-phone-cam')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void executeQuestion('用手机拍一下看看正前方有什么');
  });

  // Quick skill buttons
  $('btn-skill-scan')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void triggerQuickPanoramicScan();
  });
  $('btn-skill-ocr')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void executeQuestion('请帮我读一下正前方看到的文字或药盒标签');
  });
  $('btn-skill-repeat')?.addEventListener('click', (e) => {
    e.stopPropagation();
    void triggerRepeatLast(true);
  });

  // Personalization Modal bindings
  const openProfile = () => {
    syncProfileForm();
    $('modal-profile').hidden = false;
    void tts.speakNow('已打开个性化偏好设置');
  };
  bindGuardedTopButton($('btn-profile'), openProfile);
  $('profile-strip')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!config.guardSettings) openProfile();
  });
  $('btn-close-profile')?.addEventListener('click', () => {
    $('modal-profile').hidden = true;
    void tts.speakNow('已返回主界面');
  });

  document.querySelectorAll('[data-preset-btn]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const presetId = btn.getAttribute('data-preset-btn');
      const applied = applyVisionPreset(userProfile, presetId);
      userProfile = applied.profile;
      if (applied.appPatch) {
        config = { ...config, ...applied.appPatch };
        await saveSettingJson(CONFIG_KEY, config);
        syncSettingsForm();
      }
      await persistProfile();
      syncProfileForm();
      await hapticFeedback('LIGHT');
    });
  });

  $('profile-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    userProfile = normalizeProfile({
      ...userProfile,
      theme: $('prof-theme').value,
      textScale: $('prof-text-scale').value,
      directionStyle: $('prof-direction').value,
      verbosity: $('prof-verbosity').value,
      userName: $('prof-name').value.trim(),
      hapticStrength: $('prof-haptic').value,
      safetyPriority: $('prof-safety').checked,
    });
    await persistProfile();
    syncProfileForm();
    $('modal-profile').hidden = true;
    void tts.speakNow('个性化偏好已保存，已返回主界面');
  });

  $('prof-note-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('prof-note-input').value.trim();
    if (!val) return;
    const category = /(?:过敏|药|忌口|高血压|糖尿病)/.test(val)
      ? 'health'
      : /(?:水杯|钥匙|眼镜|拐杖|盲杖|手机|钱包|药盒|包|伞)/.test(val)
        ? 'item'
        : 'habit';
    userProfile = addPersonalNote(userProfile, val, category);
    $('prof-note-input').value = '';
    await persistProfile();
    syncProfileForm();
  });

  $('prof-notes-list')?.addEventListener('click', async (e) => {
    const delId = e.target?.getAttribute?.('data-del-note');
    if (!delId) return;
    const res = removePersonalNote(userProfile, delId);
    userProfile = res.profile;
    await persistProfile();
    syncProfileForm();
  });

  // Settings Modal bindings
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
      execMode: $('cfg-exec-mode').value,
      cameraSource: $('cfg-camera-source').value,
      bridgeUrl: $('cfg-bridge-url').value.trim(),
      bridgeToken: $('cfg-bridge-token').value.trim() || 'hjl',
      vlmBaseUrl: $('cfg-vlm-url').value.trim(),
      vlmApiKey: $('cfg-vlm-key').value.trim(),
      vlmModel: $('cfg-vlm-model').value.trim() || 'qwen3.8-flash',
      ttsRate: Number($('cfg-tts-rate').value) || 1.15,
      guardSettings: $('cfg-guard-settings').checked,
      autoPhoneCameraFallback: Boolean($('cfg-auto-phone-fallback')?.checked),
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
    void executeQuestion(val);
  });

  // Persistent Episodic Memory & Learned Preferences Modal bindings
  bindGuardedTopButton($('btn-memory'), () => {
    renderMemoryModal();
    void refreshSpatialStatus();
    $('modal-memory').hidden = false;
    void tts.speakNow('已打开本地情景记忆与偏好学习');
  });

  $('btn-close-memory').addEventListener('click', () => {
    $('modal-memory').hidden = true;
    void tts.speakNow('已返回主界面');
  });

  $('memory-observe-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ent = $('mem-entity').value.trim();
    const place = $('mem-place').value.trim();
    if (!ent && !place) return;
    const latestFrames = workingMemory.getLatestSnapshot()?.frames || [];
    await episodicMemory.pinMemory({
      entityName: ent,
      sceneTag: place,
      frames: latestFrames,
    });
    $('mem-entity').value = '';
    $('mem-place').value = '';
    renderMemoryModal();
    applyProfileToUi();
  });

  $('memory-query-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('mem-query-entity').value.trim();
    if (!q) return;
    const text = episodicMemory.formatDirectRecallSummary(q) || `手机本地记忆中暂未找到关于“${q}”的记录`;
    const box = $('mem-query-result');
    box.textContent = text;
    box.hidden = false;
    void tts.speakNow(text);
  });

  $('mem-list')?.addEventListener('click', async (e) => {
    const id = e.target?.getAttribute?.('data-del-ep');
    if (!id) return;
    await episodicMemory.deleteEpisode(id);
    renderMemoryModal();
    applyProfileToUi();
  });

  $('btn-reset-learned')?.addEventListener('click', async () => {
    userProfile = resetLearnedPreferences(userProfile);
    await persistProfile();
    renderMemoryModal();
    void tts.speakNow('已重置自动学习到的交互偏好');
  });

  $('btn-clear-memory').addEventListener('click', async () => {
    await episodicMemory.clearAll();
    $('mem-query-result').hidden = true;
    renderMemoryModal();
    applyProfileToUi();
  });

  if (isNativeAndroid()) {
    $('bottom-hint').innerHTML =
      '<span>单击/音量- 说话</span><span class="sep">·</span><span>双击 慢读</span><span class="sep">·</span><span>长按/音量+ 环视</span>';
  }

  // Optional static preview states for documentation & presentation screenshots
  const demoState = new URLSearchParams(window.location.search).get('demo');
  if (demoState) {
    if (bridgeProbeTimer) {
      clearInterval(bridgeProbeTimer);
      bridgeProbeTimer = null;
    }
    userProfile = normalizeProfile({
      preset: 'low_vision_hc',
      theme: demoState === 'light' ? 'light_hc' : 'dark_hc',
      textScale: 'large',
      userName: '林叔',
      verbosity: 'balanced',
      directionStyle: 'clock',
      safetyPriority: true,
      hapticStrength: 'strong',
      personalNotes: [
        { id: 'd1', text: '常用蓝色保温杯', category: 'item', updatedAt: Date.now() },
        { id: 'd2', text: '青霉素过敏（辨药时重点核对）', category: 'health', updatedAt: Date.now() },
      ],
      learnedPrefs: {
        earlyBargeInBySkill: { describe_surroundings: 2 },
        slowRepeatCount: 0,
        salienceBySkill: {
          guided_ocr: {
            保质期与有效期: { count: 2, confidence: 0.79, explicit: false, updatedAt: Date.now() },
          },
        },
      },
    });
    syncProfileForm();
    setConnPill('', '电脑三摄在线 (3/3)');
    if (demoState === 'speaking') {
      setSurface(
        'speaking',
        '正在流式播报…',
        '全景环视：周围有什么，帮我找一下水杯',
        '12点正前方是一张浅色书桌，你的蓝色保温杯在2点右前方桌角；9点左侧半米有把椅子，注意脚下书包。',
        '全景环视 · 拉图 120ms · 首句 1.18s · 短期记忆 2轮',
      );
      $('blind-watch-tag').textContent = '持续关注中：蓝色保温杯';
      $('blind-watch-tag').hidden = false;
    } else if (demoState === 'profile') {
      $('modal-profile').hidden = false;
    } else if (demoState === 'light') {
      setSurface(
        'listening',
        '正在聆听…',
        '读字引导：帮我看看这盒药怎么吃，有没有我过敏的成分',
        '请保持药盒在正前方一拳半距离，正在识别中…',
        '读字引导 · 钟表方位 · 已加载 2 条个人备注',
      );
    }
  }
}

void init();
