/**
 * Dedicated Cloud Speech Models for First-Sight Android Client:
 * 1. Dedicated High-Speed ASR (`qwen3-asr-flash`):
 *    - Captures 16kHz 16-bit mono WAV directly via Web Audio API + AnalyserNode
 *    - Streams live RMS audio amplitude (0..1) to drive the recording ring smoothly
 *    - Auto-VAD silence endpointing (or manual tap to finish immediately) — handles rapid/slurred speech!
 * 2. Natural Neural TTS (`qwen3-tts-flash`, Cherry / Serena / Ethan / Chelsie):
 *    - Sentence-queued prefetch synthesis so sentence N+1 synthesizes while sentence N plays
 *    - Instant barge-in cancellation + playback rate support + graceful native TTS fallback
 */

export const NEURAL_TTS_VOICES = [
  { id: 'Cherry', label: '芊悦（Cherry · 阳光亲切女声，类似豆包）' },
  { id: 'Serena', label: '苏瑶（Serena · 温柔知性女声）' },
  { id: 'Chelsie', label: '千雪（Chelsie · 清甜自然女声）' },
  { id: 'Ethan', label: '晨煦（Ethan · 温暖稳重男声）' },
];

export function deriveDashScopeOrigin(vlmBaseUrl) {
  const raw = String(vlmBaseUrl || '').trim();
  if (!raw) return 'https://dashscope.aliyuncs.com';
  const idx = raw.indexOf('/compatible-mode');
  if (idx > 0) return raw.slice(0, idx).replace(/\/+$/, '');
  try {
    return new URL(raw).origin;
  } catch {
    return 'https://dashscope.aliyuncs.com';
  }
}

/**
 * Downsample Float32 PCM chunks to 16kHz 16-bit mono WAV bytes (RIFF).
 * Pure JS, zero dependencies, ~32 KB per second of audio.
 */
export function encodePcmChunksToWav16k(chunks, inputSampleRate = 48000, targetSampleRate = 16000) {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0) return new Uint8Array(0);

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  let samples;
  if (inputSampleRate === targetSampleRate) {
    samples = merged;
  } else {
    const ratio = inputSampleRate / targetSampleRate;
    const outLen = Math.max(1, Math.round(merged.length / ratio));
    samples = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const srcIdx = i * ratio;
      const i0 = Math.floor(srcIdx);
      const i1 = Math.min(merged.length - 1, i0 + 1);
      const frac = srcIdx - i0;
      samples[i] = merged[i0] * (1 - frac) + merged[i1] * frac;
    }
  }

  const dataByteLen = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataByteLen);
  const view = new DataView(buf);
  const writeStr = (pos, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(pos + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeStr(36, 'data');
  view.setUint32(40, dataByteLen, true);

  let pos = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    pos += 2;
  }
  return new Uint8Array(buf);
}

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

/**
 * Call DashScope dedicated ASR model (`qwen3-asr-flash`) with 16kHz WAV base64 Data URI.
 */
export async function transcribeWithQwenAsr({
  vlmBaseUrl,
  apiKey,
  wavBytes,
  asrModel = 'qwen3-asr-flash',
  fetchImpl = fetch,
}) {
  const base = String(vlmBaseUrl || '').trim().replace(/\/+$/, '');
  if (!base || !apiKey) throw new Error('请先在设置中填写 API Key');
  if (!wavBytes || wavBytes.length <= 44) throw new Error('未采集到有效声音');

  const b64 = uint8ToBase64(wavBytes);
  const res = await fetchImpl(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: asrModel || 'qwen3-asr-flash',
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: { data: `data:audio/wav;base64,${b64}` },
            },
          ],
        },
      ],
      stream: false,
      asr_options: { enable_itn: true },
    }),
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw new Error(`语音识别模型请求失败 (HTTP ${res.status}): ${raw.slice(0, 120)}`);
  }
  const data = await res.json();
  return String(data?.choices?.[0]?.message?.content || '').trim();
}

/**
 * Web Audio WAV Recorder with real-time RMS amplitude callback + smart Auto-VAD silence stop.
 * Designed for fast / rapid-fire speech: waits for speech onset, stops after 1.35s quiet tail,
 * or stops immediately when user taps again.
 */
export class CloudWavSpeechRecorder {
  constructor({
    speechRmsThreshold = 0.018,
    silenceAfterSpeechMs = 1350,
    maxRecordMs = 16_000,
    noSpeechTimeoutMs = 6000,
  } = {}) {
    this.speechRmsThreshold = speechRmsThreshold;
    this.silenceAfterSpeechMs = silenceAfterSpeechMs;
    this.maxRecordMs = maxRecordMs;
    this.noSpeechTimeoutMs = noSpeechTimeoutMs;

    this.active = false;
    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.processor = null;
    this.chunks = [];
    this.sampleRate = 48000;
    this.startedAt = 0;
    this.hasHeardSpeech = false;
    this.lastSpeechAt = 0;
    this._onComplete = null;
    this._onError = null;
    this._onAmplitude = null;
    this._finishing = false;
  }

  async start({ onAmplitude, onComplete, onError }) {
    if (this.active) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      onError?.('当前环境不支持麦克风录音，请在设置中改用安卓本机语音识别');
      return;
    }

    this._onAmplitude = onAmplitude || null;
    this._onComplete = onComplete || null;
    this._onError = onError || null;
    this._finishing = false;
    this.chunks = [];
    this.hasHeardSpeech = false;
    this.startedAt = Date.now();
    this.lastSpeechAt = this.startedAt;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      if (this.ctx.state === 'suspended') await this.ctx.resume();
      this.sampleRate = this.ctx.sampleRate || 48000;

      this.source = this.ctx.createMediaStreamSource(this.stream);
      // ScriptProcessorNode works reliably across all Android WebViews without external AudioWorklet files
      this.processor = this.ctx.createScriptProcessor(2048, 1, 1);

      this.processor.onaudioprocess = (ev) => {
        if (!this.active || this._finishing) return;
        const input = ev.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(input));

        // Compute RMS amplitude (0..1)
        let sumSq = 0;
        for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
        const rms = Math.sqrt(sumSq / input.length);
        const normLevel = Math.min(1, rms * 6.5);
        this._onAmplitude?.(normLevel);

        const now = Date.now();
        if (rms >= this.speechRmsThreshold) {
          this.hasHeardSpeech = true;
          this.lastSpeechAt = now;
        }

        const elapsed = now - this.startedAt;
        if (elapsed >= this.maxRecordMs) {
          void this.stopAndEmit();
        } else if (this.hasHeardSpeech && now - this.lastSpeechAt >= this.silenceAfterSpeechMs) {
          void this.stopAndEmit();
        } else if (!this.hasHeardSpeech && elapsed >= this.noSpeechTimeoutMs) {
          void this.cancel('未检测到说话声音，轻触屏幕重试');
        }
      };

      // Connect through muted gain so no speaker echo occurs
      const silentGain = this.ctx.createGain();
      silentGain.gain.value = 0;
      this.source.connect(this.processor);
      this.processor.connect(silentGain);
      silentGain.connect(this.ctx.destination);

      this.active = true;
    } catch (err) {
      await this._cleanup();
      this._onError?.(`无法开启麦克风：${err?.message || '请授予录音权限'}`);
    }
  }

  async stopAndEmit() {
    if (!this.active || this._finishing) return;
    this._finishing = true;
    const chunks = this.chunks;
    const sr = this.sampleRate;
    const heard = this.hasHeardSpeech;
    const cb = this._onComplete;
    const errCb = this._onError;
    await this._cleanup();

    if (!chunks.length || (!heard && chunks.length < 4)) {
      errCb?.('没有听到清晰声音，请靠近一点再说');
      return;
    }
    const wavBytes = encodePcmChunksToWav16k(chunks, sr, 16000);
    cb?.(wavBytes);
  }

  async cancel(reasonMsg = '') {
    if (!this.active && !this.stream) return;
    const errCb = this._onError;
    await this._cleanup();
    if (reasonMsg) errCb?.(reasonMsg);
  }

  async _cleanup() {
    this.active = false;
    this._onAmplitude?.(0);
    try { this.processor?.disconnect(); } catch {}
    try { this.source?.disconnect(); } catch {}
    try { this.stream?.getTracks?.().forEach((t) => t.stop()); } catch {}
    try { await this.ctx?.close?.(); } catch {}
    this.processor = null;
    this.source = null;
    this.stream = null;
    this.ctx = null;
    this.chunks = [];
  }
}

/**
 * Call DashScope `qwen3-tts-flash` for natural Doubao-like Chinese neural speech.
 */
export async function synthesizeQwenTtsUrl({
  vlmBaseUrl,
  apiKey,
  text,
  voice = 'Cherry',
  model = 'qwen3-tts-flash',
  fetchImpl = fetch,
}) {
  const origin = deriveDashScopeOrigin(vlmBaseUrl);
  if (!apiKey || !text) throw new Error('missing_tts_params');

  const res = await fetchImpl(`${origin}/api/v1/services/aigc/multimodal-generation/generation`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: model || 'qwen3-tts-flash',
      input: {
        text,
        voice: voice || 'Cherry',
        language_type: 'Chinese',
      },
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!res.ok) {
    throw new Error(`TTS HTTP ${res.status}`);
  }
  const data = await res.json();
  const audio = data?.output?.audio;
  if (audio?.url) return audio.url;
  if (audio?.data) return `data:audio/wav;base64,${audio.data}`;
  throw new Error('TTS response missing audio');
}

/**
 * Hybrid Neural + Native Sentence-Queue TTS Player:
 * - When `mode === 'neural'` and API key is set: prefetches sentence N+1 via `qwen3-tts-flash`
 *   while playing sentence N via HTMLAudioElement (smooth, natural Doubao-like voice!).
 * - Supports instant barge-in `stop()` and playback rate (0.85x slow re-read).
 * - Automatically falls back to Android native TextToSpeech if offline or synthesis fails.
 */
export class HybridVoiceSpeaker {
  constructor(nativeTts) {
    this.nativeTts = nativeTts;
    this.mode = 'neural'; // 'neural' | 'native'
    this.voice = 'Cherry';
    this.model = 'qwen3-tts-flash';
    this.vlmBaseUrl = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    this.apiKey = '';
    this.rate = 1.1;

    this.speaking = false;
    this.epoch = 0;
    this.queue = []; // array of { text, rate, audioPromise }
    this.draining = false;
    this.currentAudio = null;
    this.onStateChange = null;

    this.nativeTts.onStateChange = (isSpeaking) => {
      if (this.mode === 'native' || !this.draining) {
        this._setSpeaking(isSpeaking);
      }
    };
  }

  configure({ mode, voice, model, vlmBaseUrl, apiKey, rate }) {
    if (mode) this.mode = mode;
    if (voice) this.voice = voice;
    if (model) this.model = model;
    if (vlmBaseUrl !== undefined) this.vlmBaseUrl = vlmBaseUrl;
    if (apiKey !== undefined) this.apiKey = apiKey;
    if (rate !== undefined) this.setRate(rate);
  }

  setRate(rate) {
    this.rate = Math.min(1.6, Math.max(0.8, Number(rate) || 1.1));
    this.nativeTts.setRate(this.rate);
  }

  _setSpeaking(val) {
    if (this.speaking !== val) {
      this.speaking = val;
      this.onStateChange?.(val);
    }
  }

  _useNeural() {
    return this.mode === 'neural' && Boolean(this.apiKey && this.vlmBaseUrl);
  }

  enqueue(sentence, overrideRate = null) {
    const clean = String(sentence || '').trim();
    if (!clean) return;
    if (!this._useNeural()) {
      this.nativeTts.enqueue(clean, overrideRate);
      return;
    }

    const audioPromise = synthesizeQwenTtsUrl({
      vlmBaseUrl: this.vlmBaseUrl,
      apiKey: this.apiKey,
      text: clean,
      voice: this.voice,
      model: this.model,
    }).catch(() => null);

    this.queue.push({ text: clean, rate: overrideRate || this.rate, audioPromise });
    if (!this.draining) void this._drain();
  }

  async speakNow(text, overrideRate = null) {
    await this.stop();
    const clean = String(text || '').trim();
    if (!clean) return;
    this.enqueue(clean, overrideRate);
  }

  async stop() {
    this.epoch += 1;
    this.queue = [];
    this.draining = false;
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.src = '';
      } catch {}
      this.currentAudio = null;
    }
    await this.nativeTts.stop();
    this._setSpeaking(false);
  }

  async _playAudioUrl(url, rate, myEpoch) {
    return new Promise((resolve, reject) => {
      if (myEpoch !== this.epoch) {
        resolve();
        return;
      }
      const audio = new Audio(url);
      audio.playbackRate = Math.min(1.6, Math.max(0.75, Number(rate) || 1.0));
      this.currentAudio = audio;
      const done = () => {
        if (this.currentAudio === audio) this.currentAudio = null;
        resolve();
      };
      audio.onended = done;
      audio.onerror = () => {
        if (this.currentAudio === audio) this.currentAudio = null;
        reject(new Error('audio_play_error'));
      };
      const p = audio.play();
      if (p && typeof p.catch === 'function') {
        p.catch((e) => {
          if (this.currentAudio === audio) this.currentAudio = null;
          reject(e);
        });
      }
    });
  }

  async _drain() {
    if (this.draining) return;
    this.draining = true;
    const myEpoch = this.epoch;
    this._setSpeaking(true);

    try {
      while (this.queue.length > 0 && myEpoch === this.epoch) {
        const item = this.queue.shift();
        const url = await item.audioPromise;
        if (myEpoch !== this.epoch) break;

        if (url) {
          try {
            await this._playAudioUrl(url, item.rate, myEpoch);
            continue;
          } catch {}
        }
        // Seamless fallback to Android native TTS if neural synthesis or audio playback fails
        if (myEpoch === this.epoch) {
          await this.nativeTts.speakNow(item.text, item.rate);
        }
      }
    } finally {
      if (myEpoch === this.epoch) {
        this.draining = false;
        this._setSpeaking(false);
      }
    }
  }
}
