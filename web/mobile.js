import { apiJson } from '/shared.js';

function pickChineseVoice() {
  if (!('speechSynthesis' in window)) return null;
  const voices = window.speechSynthesis.getVoices() || [];
  return (
    voices.find((v) => /^zh[-_]CN/i.test(v.lang)) ||
    voices.find((v) => /^zh/i.test(v.lang)) ||
    null
  );
}

function splitSpeechChunks(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const parts = clean.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean);
  const chunks = [];
  for (const part of parts) {
    if (part.length <= 75) chunks.push(part);
    else for (let i = 0; i < part.length; i += 75) chunks.push(part.slice(i, i + 75));
  }
  return chunks.length ? chunks : [clean];
}

// Gentle Web Audio feedback tones for eyes-free use
let audioCtx = null;
function playTone(freq = 660, duration = 0.09) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.08, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch {}
}

function vibrate(pattern) {
  try { if (navigator.vibrate) navigator.vibrate(pattern); } catch {}
}

async function apiFetch(path, opts = {}) {
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  return apiJson(path, body);
}

// Natural Chinese voice intent parser: no buttons needed
function parseVoiceCommand(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  if (/^(?:请|帮我)?(?:停止|取消|关闭|结束|别|不要|不用)(?:持续)?(?:关注|盯|看)/.test(text)) {
    return { kind: 'watch-stop' };
  }

  const watchMatch = text.match(
    /^(?:请|帮我|给我)?(?:一直|持续|帮我)?(?:关注一下|关注|盯着|看着|留意一下|留意)(?:一下)?[：:，,\s]*(.+)$/,
  );
  if (watchMatch && watchMatch[1]) {
    const target = watchMatch[1].replace(/[。！？!?]+$/, '').trim();
    if (target) return { kind: 'watch-start', target };
  }

  return { kind: 'ask', question: text };
}

(() => {
  const $ = (id) => document.getElementById(id);
  const surface = $('blind-surface');

  const params = new URLSearchParams(window.location.search);
  let token = (params.get('token') || localStorage.getItem('fs_token') || 'hjl').trim();
  const spokenIds = new Set();
  let lastSpokenKey = '';
  let lastSpokenAt = 0;
  let initializedFromState = false;
  let es = null;
  let listening = false;
  let transcribing = false;
  let mediaRecorder = null;
  let mediaStream = null;
  let meterCtx = null;
  let vadTimer = null;
  let manualStop = false;
  let audioPrimed = false;

  const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
  const ttsAudio = new Audio();
  ttsAudio.playsInline = true;
  ttsAudio.preload = 'auto';

  $('token-input').value = token;

  if ('speechSynthesis' in window) {
    window.speechSynthesis.getVoices();
    window.speechSynthesis.onvoiceschanged = () => { window.speechSynthesis.getVoices(); };
  }

  function authedUrl(path) {
    const sep = path.includes('?') ? '&' : '?';
    return `${path}${sep}token=${encodeURIComponent(token)}`;
  }

  function setSurfaceState(mode, title, question = '', body = '') {
    surface.className = `blind-surface ${mode || ''}`;
    $('blind-state').textContent = title;
    const qEl = $('blind-question');
    if (question) {
      qEl.textContent = question;
      qEl.hidden = false;
    } else if (question === null) {
      qEl.hidden = true;
    }
    if (body !== undefined) {
      $('blind-text').textContent = body;
    }
  }

  function setConn(ok) {
    const el = $('blind-conn');
    el.innerHTML = `<span class="dot" style="background:${ok ? '#059669' : '#dc2626'}"></span>${ok ? '已连接' : '重连中'}`;
  }

  function primeMobileAudio() {
    if (audioPrimed) return;
    audioPrimed = true;
    try {
      // Load metadata without grabbing active playback AudioFocus during mic capture
      ttsAudio.src = SILENT_WAV;
      ttsAudio.load();
    } catch {}
  }

  function stopSpeaking() {
    try {
      ttsAudio.pause();
      ttsAudio.currentTime = 0;
    } catch {}
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
  }

  function fallbackBrowserSpeech(text) {
    if (!text || !('speechSynthesis' in window)) return;
    const synth = window.speechSynthesis;
    try {
      if (synth.speaking || synth.pending) synth.cancel();
      if (synth.paused) synth.resume();
    } catch {}
    const chunks = splitSpeechChunks(text);
    const voice = pickChineseVoice();
    chunks.forEach((chunk) => {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = voice?.lang || 'zh-CN';
      if (voice) u.voice = voice;
      u.rate = 1.05;
      u.volume = 1.0;
      try { synth.speak(u); } catch {}
    });
  }

  function speakReliable(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    stopSpeaking();
    let settled = false;
    const fallbackOnce = () => {
      if (settled) return;
      settled = true;
      try { ttsAudio.pause(); } catch {}
      fallbackBrowserSpeech(clean);
    };
    // Guard against multi-second PC edge-tts/tunnel stall: fall back to instant local speech after 1.8s
    const stallTimer = setTimeout(fallbackOnce, 1800);
    ttsAudio.onplaying = () => {
      settled = true;
      clearTimeout(stallTimer);
    };
    ttsAudio.onerror = () => {
      clearTimeout(stallTimer);
      fallbackOnce();
    };
    try {
      const url = authedUrl(`/api/tts?text=${encodeURIComponent(clean.slice(0, 400))}&ts=${Date.now()}`);
      ttsAudio.src = url;
      const playPromise = ttsAudio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          clearTimeout(stallTimer);
          fallbackOnce();
        });
      }
    } catch {
      clearTimeout(stallTimer);
      fallbackOnce();
    }
  }

  function renderWatch(watch) {
    const tag = $('blind-watch-tag');
    if (watch && watch.status === 'active') {
      tag.hidden = false;
      tag.textContent = `持续关注中：${watch.target}`;
    } else {
      tag.hidden = true;
    }
  }

  function handleIncomingSpeak(text, question = '', isAlert = false, speakId = '') {
    const clean = String(text || '').trim();
    if (!clean) return;

    if (speakId) {
      if (spokenIds.has(speakId)) {
        if (question && $('blind-question').hidden) {
          $('blind-question').textContent = question;
          $('blind-question').hidden = false;
        }
        return;
      }
      spokenIds.add(speakId);
    } else {
      const now = Date.now();
      if (clean === lastSpokenKey && now - lastSpokenAt < 2500) return;
    }

    lastSpokenKey = clean;
    lastSpokenAt = Date.now();

    setSurfaceState(isAlert ? 'alert' : '', '轻触屏幕说话', question || null, clean);
    if (isAlert) {
      vibrate([80, 60, 80]);
      playTone(880, 0.12);
    }
    speakReliable(clean);
  }

  async function executeVoiceText(rawText) {
    const cmd = parseVoiceCommand(rawText);
    if (!cmd) {
      setSurfaceState('', '轻触屏幕说话');
      return;
    }

    playTone(520, 0.07);
    if (cmd.kind === 'watch-stop') {
      setSurfaceState('thinking', '正在停止关注…', `你说：${rawText}`, '');
      try {
        await apiFetch(authedUrl('/api/watch/cancel'), { method: 'POST', body: '{}' });
        renderWatch(null);
        handleIncomingSpeak('已停止持续关注', `你说：${rawText}`);
      } catch (err) {
        handleIncomingSpeak(err.message || '停止失败');
      }
      return;
    }

    if (cmd.kind === 'watch-start') {
      setSurfaceState('thinking', '正在开启持续关注…', `你说：${rawText}`, '');
      try {
        const res = await apiFetch(authedUrl('/api/watch/start'), {
          method: 'POST',
          body: JSON.stringify({ target: cmd.target, ttlSeconds: 600 }),
        });
        renderWatch(res.watch || res);
        handleIncomingSpeak(`已开始持续关注${cmd.target}，发现后会立刻提醒你`, `持续关注：${cmd.target}`);
      } catch (err) {
        handleIncomingSpeak(err.message || '开启持续关注失败');
      }
      return;
    }

    setSurfaceState('thinking', '正在思考…', `你说：${cmd.question}`, '');
    try {
      const rec = await apiFetch(authedUrl('/api/ask'), {
        method: 'POST',
        body: JSON.stringify({ mode: 'custom', question: cmd.question, source: 'mobile' }),
      });
      if (rec && (rec.spokenText || rec.answer)) {
        initializedFromState = true;
        handleIncomingSpeak(rec.spokenText || rec.answer, `你说：${cmd.question}`, false, rec.speakId || '');
      }
    } catch (err) {
      handleIncomingSpeak(err.message || '暂时无法回答，请再试一次');
    }
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/mp4',
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
    ];
    for (const mime of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(mime)) return mime;
      } catch {}
    }
    return '';
  }

  function cleanupRecorderResources() {
    if (vadTimer) {
      clearInterval(vadTimer);
      vadTimer = null;
    }
    if (meterCtx) {
      try { meterCtx.close(); } catch {}
      meterCtx = null;
    }
    if (mediaStream) {
      try { mediaStream.getTracks().forEach((t) => t.stop()); } catch {}
      mediaStream = null;
    }
    mediaRecorder = null;
    listening = false;
  }

  function stopRecordingNow(isManual = false) {
    manualStop = isManual;
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      try { mediaRecorder.stop(); } catch { cleanupRecorderResources(); }
    } else {
      cleanupRecorderResources();
    }
  }

  async function transcribeAudioBlob(blob) {
    transcribing = true;
    setSurfaceState('thinking', '正在识别语音…', null, '');
    try {
      const res = await fetch(authedUrl('/api/asr'), {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/mp4' },
        body: blob,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `语音识别失败 (HTTP ${res.status})`);
      }
      const spoken = String(data.text || '').trim();
      transcribing = false;
      if (spoken) {
        executeVoiceText(spoken);
      } else {
        setSurfaceState('', '轻触屏幕说话', null, '没听清，请轻触屏幕重试');
      }
    } catch (err) {
      transcribing = false;
      setSurfaceState('alert', '轻触屏幕说话', null, err?.message || '语音识别失败，请重试');
    }
  }

  async function startListening() {
    if (transcribing) return;

    if (listening) {
      stopRecordingNow(true);
      return;
    }

    primeMobileAudio();
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
    if (navigator.wakeLock?.request) {
      navigator.wakeLock.request('screen').catch(() => {});
    }
    stopSpeaking();

    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      $('modal-settings').hidden = false;
      $('fallback-input').focus();
      return;
    }

    vibrate(40);
    listening = true;
    manualStop = false;
    setSurfaceState('listening', '正在聆听…', null, '请说话，说完自动发送（或再点结束）');

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      cleanupRecorderResources();
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        setSurfaceState('alert', '轻触屏幕说话', null, '请允许浏览器使用麦克风权限');
      } else {
        setSurfaceState('alert', '轻触屏幕说话', null, '无法打开麦克风，请重试');
      }
      return;
    }

    const mimeType = pickRecorderMimeType();
    const chunks = [];
    let heardSpeech = false;
    const startedAt = Date.now();
    let lastSpeechAt = startedAt;
    let noiseSamples = 0;
    let noiseFloor = 0.012;

    try {
      mediaRecorder = mimeType
        ? new MediaRecorder(mediaStream, { mimeType })
        : new MediaRecorder(mediaStream);
    } catch {
      cleanupRecorderResources();
      $('modal-settings').hidden = false;
      $('fallback-input').focus();
      return;
    }

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
      const finalMime = mediaRecorder?.mimeType || mimeType || 'audio/mp4';
      const didManualStop = manualStop;
      const didHearSpeech = heardSpeech;
      cleanupRecorderResources();

      const blob = new Blob(chunks, { type: finalMime });
      if (blob.size < 400 || (!didHearSpeech && !didManualStop)) {
        setSurfaceState('', '轻触屏幕说话', null, '没听到说话，轻触屏幕重试');
        return;
      }
      void transcribeAudioBlob(blob);
    };

    mediaRecorder.onerror = () => {
      cleanupRecorderResources();
      setSurfaceState('alert', '轻触屏幕说话', null, '录音异常，请轻触重试');
    };

    // Lightweight volume monitor for automatic end-of-speech detection
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        meterCtx = new Ctx();
        if (meterCtx.state === 'suspended') meterCtx.resume().catch(() => {});
        const src = meterCtx.createMediaStreamSource(mediaStream);
        const analyser = meterCtx.createAnalyser();
        analyser.fftSize = 1024;
        src.connect(analyser);
        const buf = new Float32Array(analyser.fftSize);

        vadTimer = setInterval(() => {
          if (!listening || !mediaRecorder || mediaRecorder.state !== 'recording') return;
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const rms = Math.sqrt(sum / buf.length);
          const now = Date.now();
          const elapsed = now - startedAt;

          if (elapsed < 320) {
            noiseSamples += 1;
            noiseFloor = ((noiseFloor * (noiseSamples - 1)) + rms) / noiseSamples;
            return;
          }

          const threshold = Math.max(0.022, noiseFloor * 2.2);
          if (rms > threshold) {
            if (!heardSpeech) {
              heardSpeech = true;
              $('blind-text').textContent = '正在收音… 说完停顿片刻或再点一下发送';
            }
            lastSpeechAt = now;
          } else if (heardSpeech && now - lastSpeechAt >= 1300) {
            stopRecordingNow(false);
            return;
          }

          if (!heardSpeech && elapsed >= 6500) {
            stopRecordingNow(false);
          } else if (elapsed >= 15000) {
            stopRecordingNow(true);
          }
        }, 80);
      }
    } catch {
      // If AnalyserNode unavailable, user can still tap again to stop (with 12s cap)
      vadTimer = setTimeout(() => stopRecordingNow(true), 12000);
    }

    try {
      mediaRecorder.start(250);
    } catch {
      cleanupRecorderResources();
      setSurfaceState('alert', '轻触屏幕说话', null, '无法启动录音，请重试');
    }
  }

  surface.addEventListener('click', () => startListening());

  $('btn-settings').addEventListener('click', (e) => {
    e.stopPropagation();
    $('modal-settings').hidden = false;
  });
  $('btn-close-settings').addEventListener('click', () => { $('modal-settings').hidden = true; });

  $('token-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('token-input').value.trim();
    if (!v) return;
    token = v;
    $('modal-settings').hidden = true;
    connect();
  });

  $('fallback-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('fallback-input').value.trim();
    if (!v) return;
    $('fallback-input').value = '';
    $('modal-settings').hidden = true;
    executeVoiceText(v);
  });

  function syncFromState(s) {
    if (!s) return;
    setConn(true);
    renderWatch(s.watch);

    const latestQa = s.history?.length ? s.history[s.history.length - 1] : null;
    const latestAlert = s.watch?.alert || null;
    let newest = null;
    let isAlert = false;
    if (latestQa && latestAlert) {
      if ((latestAlert.createdAtMs || 0) >= (latestQa.createdAtMs || 0)) {
        newest = latestAlert;
        isAlert = true;
      } else {
        newest = latestQa;
      }
    } else if (latestAlert) {
      newest = latestAlert;
      isAlert = true;
    } else {
      newest = latestQa;
    }

    if (!initializedFromState) {
      initializedFromState = true;
      for (const item of s.history || []) {
        if (item && item.speakId) spokenIds.add(item.speakId);
      }
      if (latestAlert && latestAlert.speakId) spokenIds.add(latestAlert.speakId);
      return;
    }

    if (newest && newest.speakId && !spokenIds.has(newest.speakId)) {
      const qLabel = isAlert ? `持续关注提醒：${newest.target}` : newest.question ? `你说：${newest.question}` : '';
      handleIncomingSpeak(newest.spokenText || newest.answer || '', qLabel, isAlert, newest.speakId);
    }
  }

  function connect() {
    if (es) { es.close(); es = null; }
    localStorage.setItem('fs_token', token);
    es = new EventSource(authedUrl('/api/events?client=mobile'));
    es.onopen = () => setConn(true);
    es.onerror = () => setConn(false);
    es.addEventListener('state', (e) => { try { syncFromState(JSON.parse(e.data)); } catch {} });
    es.addEventListener('speak', (e) => {
      try {
        const p = JSON.parse(e.data);
        handleIncomingSpeak(p.text, '', false, p.speakId || '');
      } catch {}
    });
  }

  connect();
  apiFetch(authedUrl('/api/state')).then(syncFromState).catch(() => {});
  setInterval(() => { apiFetch(authedUrl('/api/state')).then(syncFromState).catch(() => {}); }, 1500);
})();
