/**
 * Unified Android Capacitor native bridge with graceful browser fallback.
 * Guarantees ZERO PC round-trips for TTS, Haptics, Speech Recognition, and Phone Camera.
 */

function getCapPlugin(name) {
  return window.Capacitor?.Plugins?.[name] || null;
}

export function isNativeAndroid() {
  return Boolean(window.Capacitor?.isNativePlatform?.() && window.Capacitor?.getPlatform?.() === 'android');
}

// Gentle WebAudio feedback tones for eyes-free speaker use
let audioCtx = null;
export function playTone(freq = 660, duration = 0.08, volume = 0.09) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(volume, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + duration);
  } catch {}
}

export function playListenStartCue() {
  playTone(620, 0.06, 0.09);
  setTimeout(() => playTone(840, 0.07, 0.09), 65);
}

export function playListenEndCue() {
  playTone(760, 0.06, 0.09);
  setTimeout(() => playTone(520, 0.08, 0.09), 65);
}

export function playQuickScanCue() {
  playTone(540, 0.06, 0.09);
  setTimeout(() => playTone(720, 0.06, 0.09), 70);
  setTimeout(() => playTone(920, 0.08, 0.09), 140);
}

export function playThinkingTick() {
  playTone(460, 0.045, 0.035);
}

export function playErrorCue() {
  playTone(340, 0.1, 0.1);
  setTimeout(() => playTone(260, 0.12, 0.1), 120);
}

export function playAlertCue() {
  playTone(880, 0.09, 0.11);
  setTimeout(() => playTone(1040, 0.12, 0.11), 110);
}

export async function hapticTap(style = 'LIGHT') {
  const Haptics = getCapPlugin('Haptics');
  if (Haptics?.impact) {
    try {
      await Haptics.impact({ style });
      return;
    } catch {}
  }
  try {
    if (navigator.vibrate) navigator.vibrate(style === 'HEAVY' ? [60, 40, 60] : 35);
  } catch {}
}

export async function hapticDoubleShort() {
  await hapticTap('LIGHT');
  await new Promise((r) => setTimeout(r, 95));
  await hapticTap('LIGHT');
}

export async function hapticLongDisconnect() {
  const Haptics = getCapPlugin('Haptics');
  if (Haptics?.vibrate) {
    try {
      await Haptics.vibrate({ duration: 360 });
      return;
    } catch {}
  }
  try {
    if (navigator.vibrate) {
      navigator.vibrate(360);
      return;
    }
  } catch {}
  await hapticTap('HEAVY');
}

/**
 * Persistent settings storage (Capacitor Preferences -> localStorage fallback)
 */
export async function loadSettingJson(key, fallback) {
  const Preferences = getCapPlugin('Preferences');
  if (Preferences?.get) {
    try {
      const { value } = await Preferences.get({ key });
      if (value) return { ...fallback, ...JSON.parse(value) };
    } catch {}
  }
  try {
    const raw = localStorage.getItem(key);
    if (raw) return { ...fallback, ...JSON.parse(raw) };
  } catch {}
  return { ...fallback };
}

export async function saveSettingJson(key, obj) {
  const serialized = JSON.stringify(obj);
  const Preferences = getCapPlugin('Preferences');
  if (Preferences?.set) {
    try {
      await Preferences.set({ key, value: serialized });
    } catch {}
  }
  try {
    localStorage.setItem(key, serialized);
  } catch {}
}

/**
 * Zero-latency Streaming Sentence Queue TTS.
 * Uses Android native TextToSpeech directly on-device (<100ms latency, never blocked by autoplay).
 */
export class StreamingLocalTts {
  constructor() {
    this.queue = [];
    this.speaking = false;
    this.epoch = 0;
    this.rate = 1.15;
    this.onStateChange = null;
  }

  setRate(rate) {
    this.rate = Math.min(1.6, Math.max(0.8, Number(rate) || 1.15));
  }

  async stop() {
    this.epoch += 1;
    this.queue = [];
    this.speaking = false;
    this.onStateChange?.(false);
    const TTS = getCapPlugin('TextToSpeech');
    if (TTS?.stop) {
      try { await TTS.stop(); } catch {}
    }
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
  }

  enqueue(sentence, overrideRate = null) {
    const clean = String(sentence || '')
      .replace(/[*_`#>]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return;
    this.queue.push({ text: clean, rate: overrideRate });
    if (!this.speaking) {
      void this._drain(this.epoch);
    }
  }

  async speakNow(text, overrideRate = null) {
    await this.stop();
    const parts = String(text || '')
      .split(/(?<=[。！？!?；;])/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    for (const p of parts) this.enqueue(p, overrideRate);
  }

  async _drain(runEpoch) {
    this.speaking = true;
    this.onStateChange?.(true);
    while (this.queue.length > 0 && runEpoch === this.epoch) {
      const next = this.queue.shift();
      if (!next) continue;
      await this._speakOne(next.text, runEpoch, next.rate);
    }
    if (runEpoch === this.epoch) {
      this.speaking = false;
      this.onStateChange?.(false);
    }
  }

  async _speakOne(text, runEpoch, overrideRate = null) {
    if (runEpoch !== this.epoch) return;
    const useRate = overrideRate ? Math.min(1.6, Math.max(0.7, overrideRate)) : this.rate;
    const TTS = getCapPlugin('TextToSpeech');
    if (TTS?.speak) {
      try {
        await TTS.speak({
          text,
          lang: 'zh-CN',
          rate: useRate,
          pitch: 1.0,
          volume: 1.0,
          category: 'ambient',
        });
        return;
      } catch {
        // Fall through to Web Speech API
      }
    }
    if (!('speechSynthesis' in window)) return;
    await new Promise((resolve) => {
      try {
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'zh-CN';
        u.rate = useRate;
        const voices = window.speechSynthesis.getVoices() || [];
        const zh = voices.find((v) => /^zh[-_]CN/i.test(v.lang)) || voices.find((v) => /^zh/i.test(v.lang));
        if (zh) u.voice = zh;
        const safety = setTimeout(resolve, Math.max(4000, text.length * 320));
        u.onend = () => { clearTimeout(safety); resolve(); };
        u.onerror = () => { clearTimeout(safety); resolve(); };
        window.speechSynthesis.speak(u);
      } catch {
        resolve();
      }
    });
  }
}

/**
 * Native Android SpeechRecognizer (streaming partial text on-device, zero upload to PC!).
 * Falls back cleanly to Web SpeechRecognition when tested in desktop/mobile browser.
 */
export class LocalSpeechInput {
  constructor() {
    this.active = false;
    this._webRec = null;
    this._partialListener = null;
  }

  async start({ onPartial, onFinal, onError }) {
    if (this.active) {
      await this.stop();
      return;
    }
    const SR = getCapPlugin('SpeechRecognition');
    if (SR?.available) {
      try {
        const avail = await SR.available();
        if (avail?.available) {
          const perm = await SR.checkPermissions();
          if (perm?.speechRecognition !== 'granted') {
            const req = await SR.requestPermissions();
            if (req?.speechRecognition !== 'granted') {
              onError?.('请授予麦克风与语音识别权限');
              return;
            }
          }
          this.active = true;
          let latestPartial = '';
          if (SR.addListener) {
            this._partialListener = await SR.addListener('partialResults', (data) => {
              const t = Array.isArray(data?.matches) && data.matches[0] ? String(data.matches[0]).trim() : '';
              if (t) {
                latestPartial = t;
                onPartial?.(t);
              }
            });
          }
          const result = await SR.start({
            language: 'zh-CN',
            maxResults: 1,
            prompt: '请说出你的问题',
            partialResults: true,
            popup: false,
          });
          this.active = false;
          await this._cleanupNativeListeners();
          const finalText =
            (Array.isArray(result?.matches) && result.matches[0] ? String(result.matches[0]).trim() : '') ||
            latestPartial;
          if (finalText) onFinal?.(finalText);
          else onError?.('没听清，请轻触屏幕重试');
          return;
        }
      } catch (err) {
        this.active = false;
        await this._cleanupNativeListeners();
        onError?.(err?.message || '系统语音识别不可用，可在设置中使用文字输入');
        return;
      }
    }

    // Browser fallback (Chrome / Android WebView)
    const WebSR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!WebSR) {
      onError?.('当前环境不支持本地语音识别，请点击右上角“设置”使用文字提问');
      return;
    }
    this.active = true;
    const rec = new WebSR();
    this._webRec = rec;
    rec.lang = 'zh-CN';
    rec.interimResults = true;
    rec.continuous = false;
    let finalBuf = '';
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const piece = e.results[i][0]?.transcript || '';
        if (e.results[i].isFinal) finalBuf += piece;
        else interim += piece;
      }
      const shown = (finalBuf || interim).trim();
      if (shown) onPartial?.(shown);
    };
    rec.onerror = (e) => {
      this.active = false;
      this._webRec = null;
      onError?.(e?.error === 'no-speech' ? '没听到说话，请轻触重试' : `语音识别异常 (${e?.error || 'unknown'})`);
    };
    rec.onend = () => {
      this.active = false;
      this._webRec = null;
      const text = finalBuf.trim();
      if (text) onFinal?.(text);
    };
    try {
      rec.start();
    } catch {
      this.active = false;
      this._webRec = null;
      onError?.('无法启动麦克风，请检查权限');
    }
  }

  async stop() {
    this.active = false;
    const SR = getCapPlugin('SpeechRecognition');
    if (SR?.stop) {
      try { await SR.stop(); } catch {}
    }
    await this._cleanupNativeListeners();
    if (this._webRec) {
      try { this._webRec.stop(); } catch {}
      this._webRec = null;
    }
  }

  async _cleanupNativeListeners() {
    if (this._partialListener?.remove) {
      try { await this._partialListener.remove(); } catch {}
    }
    this._partialListener = null;
  }
}

/**
 * Capture a single compressed JPEG frame directly from the phone's own camera
 * (allows standalone use without PC or ESP32 hat).
 */
export async function capturePhoneCameraFrame() {
  const Camera = getCapPlugin('Camera');
  if (Camera?.getPhoto) {
    const photo = await Camera.getPhoto({
      quality: 68,
      width: 640,
      resultType: 'base64',
      source: 'CAMERA',
      correctOrientation: true,
    });
    if (!photo?.base64String) throw new Error('未能获取手机相机画面');
    return {
      direction: 'front',
      id: `phone-${Date.now()}`,
      atMs: Date.now(),
      ageMs: 0,
      jpegBase64: photo.base64String,
      source: 'phone-camera',
    };
  }

  // Browser getUserMedia quick snapshot fallback
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前设备不支持调用手机摄像头');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: 'environment', width: { ideal: 640 }, height: { ideal: 480 } },
    audio: false,
  });
  try {
    const video = document.createElement('video');
    video.srcObject = stream;
    video.playsInline = true;
    await video.play();
    await new Promise((r) => setTimeout(r, 160));
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(640, video.videoWidth || 640);
    canvas.height = Math.round((canvas.width / (video.videoWidth || 640)) * (video.videoHeight || 480));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    return {
      direction: 'front',
      id: `phone-${Date.now()}`,
      atMs: Date.now(),
      ageMs: 0,
      jpegBase64: dataUrl.replace(/^data:image\/jpeg;base64,/i, ''),
      source: 'phone-camera',
    };
  } finally {
    stream.getTracks().forEach((t) => t.stop());
  }
}
