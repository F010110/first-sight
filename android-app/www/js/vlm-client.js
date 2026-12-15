/**
 * Phone-first VLM & Camera Bridge Client.
 * - PC is ONLY contacted to fetch latest camera frames via GET /api/bridge/frames (with ETag).
 * - Supports Skill-specific prompts and Bounded Short-Term RGB Working Memory (multi-turn follow-up).
 * - Streams Qwen SSE directly from the phone so Android native TTS starts speaking sentence 1 immediately.
 */
import { BASE_SYSTEM_PROMPT, getSkillInstruction } from './skills.js';

const DIRECTION_LABELS = {
  front: '正前方 (front)',
  left: '左侧 (left)',
  right: '右侧 (right)',
};

export function cleanSpokenText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[*_`#>]/g, '')
    .replace(/^\s*[-•\d.]+\s+/gm, '')
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * Fetch ONLY latest compressed camera frames from PC bridge (zero VLM/TTS on PC).
 */
export async function fetchPcBridgeFrames(bridgeUrl, token, lastEtag = '') {
  const base = normalizeBaseUrl(bridgeUrl);
  if (!base) throw new Error('请先在设置中填写电脑三摄桥接地址');
  const url = `${base}/api/bridge/frames?token=${encodeURIComponent(token || 'hjl')}`;
  const headers = {};
  if (lastEtag) headers['If-None-Match'] = lastEtag;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (res.status === 304) {
    return { unchanged: true, etag: lastEtag };
  }
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `连接电脑相机桥接失败 (HTTP ${res.status})`);
  }
  const data = await res.json();
  return {
    unchanged: false,
    etag: res.headers.get('etag') || '',
    frames: Array.isArray(data.frames) ? data.frames : [],
    missingDirections: Array.isArray(data.missingDirections) ? data.missingDirections : [],
    spatial: data.spatial || null,
  };
}

/**
 * Direct Streaming VLM request from phone -> Qwen OpenAI-compatible API.
 * Supports multi-turn history messages + current frames + optional previous RGB snapshot for follow-ups.
 */
export async function askVlmStreaming({
  vlmBaseUrl,
  apiKey,
  model,
  skillId,
  question,
  frames,
  missingDirections,
  historyMessages = [],
  previousSnapshot = null,
  onDelta,
  onSentence,
  signal,
}) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey) {
    throw new Error('请先在“设置”中填写大模型 API 地址与 API Key，或切换为电脑代理模式');
  }

  const skillGuide = getSkillInstruction(skillId);
  const userContent = [];

  if (previousSnapshot && previousSnapshot.frames?.length) {
    const secAgo = Math.max(1, Math.round((Date.now() - previousSnapshot.atMs) / 1000));
    userContent.push({
      type: 'text',
      text: `【历史参考画面：拍摄于约 ${secAgo} 秒前，仅供连续追问或对比参考，不能冒充当前状态】`,
    });
    // Include front frame (or first available) of previous snapshot to keep prompt fast and compact
    const prevFrames = previousSnapshot.frames.slice(0, 2);
    for (const pf of prevFrames) {
      userContent.push({
        type: 'text',
        text: `[历史视角: ${DIRECTION_LABELS[pf.direction] || pf.direction}]`,
      });
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${pf.jpegBase64}` },
      });
    }
  }

  if (frames && frames.length > 0) {
    const attached = frames.map(
      (f) => `${DIRECTION_LABELS[f.direction] || f.direction}（${((f.ageMs || 0) / 1000).toFixed(1)}秒前）`,
    );
    const missingLine =
      missingDirections && missingDirections.length > 0
        ? `当前缺失以下视角：${missingDirections.map((d) => DIRECTION_LABELS[d] || d).join('、')}，严禁编造缺失方向。`
        : '当前所有在线视角已附上。';
    userContent.push({
      type: 'text',
      text: `${skillGuide}\n【当前实时画面】已附上视角：${attached.join('；')}。\n${missingLine}\n用户说：“${question}”`,
    });
    for (const f of frames) {
      userContent.push({
        type: 'text',
        text: `[当前视角: ${DIRECTION_LABELS[f.direction] || f.direction}]`,
      });
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${f.jpegBase64}` },
      });
    }
  } else {
    userContent.push({ type: 'text', text: `${skillGuide}\n用户说：“${question}”` });
  }

  const messages = [
    { role: 'system', content: BASE_SYSTEM_PROMPT },
    ...historyMessages,
    { role: 'user', content: userContent },
  ];

  const startedAt = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: model || 'qwen3.8-flash',
      stream: true,
      enable_thinking: false,
      temperature: 0.2,
      max_tokens: 380,
      messages,
    }),
    signal,
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw new Error(`大模型请求失败 (HTTP ${res.status}): ${raw.slice(0, 160)}`);
  }

  if (!res.body) {
    const json = await res.json();
    const full = cleanSpokenText(json?.choices?.[0]?.message?.content || '');
    onDelta?.(full);
    if (full) onSentence?.(full);
    const ms = Math.round(performance.now() - startedAt);
    return { answer: full, firstTokenMs: ms, totalMs: ms };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  let fullRaw = '';
  let sentenceBuf = '';
  let firstTokenMs = null;

  const flushSentences = (forceAll = false) => {
    while (true) {
      const m = sentenceBuf.match(/^([\s\S]*?[。！？!?；;\n])/);
      if (!m) break;
      const chunk = cleanSpokenText(m[1]);
      sentenceBuf = sentenceBuf.slice(m[1].length);
      if (chunk) onSentence?.(chunk);
    }
    if (forceAll) {
      const rest = cleanSpokenText(sentenceBuf);
      sentenceBuf = '';
      if (rest) onSentence?.(rest);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
    let nl = sseBuf.indexOf('\n');
    while (nl >= 0) {
      const line = sseBuf.slice(0, nl).trim();
      sseBuf = sseBuf.slice(nl + 1);
      nl = sseBuf.indexOf('\n');
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const evt = JSON.parse(payload);
        const delta = evt?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt);
          fullRaw += delta;
          sentenceBuf += delta;
          onDelta?.(cleanSpokenText(fullRaw));
          flushSentences(false);
        }
      } catch {}
    }
  }

  flushSentences(true);
  return {
    answer: cleanSpokenText(fullRaw),
    firstTokenMs: firstTokenMs ?? Math.round(performance.now() - startedAt),
    totalMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Legacy PC proxy mode (still plays audio via phone-local native TTS so zero 10s TTS lag!).
 */
export async function askViaPcProxy({ bridgeUrl, token, question }) {
  const base = normalizeBaseUrl(bridgeUrl);
  if (!base) throw new Error('请先在设置中填写电脑服务地址');
  const startedAt = performance.now();
  const res = await fetch(`${base}/api/ask?token=${encodeURIComponent(token || 'hjl')}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'custom', question, source: 'mobile' }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `电脑服务请求失败 (HTTP ${res.status})`);
  const ms = Math.round(performance.now() - startedAt);
  return {
    answer: cleanSpokenText(data.spokenText || data.answer || ''),
    firstTokenMs: ms,
    totalMs: ms,
  };
}

/**
 * Direct phone-side Watch target check with directional cue.
 */
export async function checkWatchDirect({ vlmBaseUrl, apiKey, model, target, frames }) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey || !frames?.length) return { found: false };
  const content = [
    {
      type: 'text',
      text: `监测目标：${target}。只有目标在画面中清晰可见时才返回 found=true。严格输出 JSON：{"found":boolean,"direction":"正前方"|"左侧"|"右侧"|"未知","summary":"不超过30字中文口语，说明具体相对方位"}`,
    },
    ...frames.map((f) => ({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${f.jpegBase64}` },
    })),
  ];
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: model || 'qwen3.8-flash',
      enable_thinking: false,
      temperature: 0.1,
      max_tokens: 140,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return { found: false };
  const parsed = await res.json();
  const txt = (parsed?.choices?.[0]?.message?.content || '')
    .replace(/^```json\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    const obj = JSON.parse(txt);
    return {
      found: obj.found === true,
      direction: obj.direction || '未知',
      summary: cleanSpokenText(obj.summary || `发现${target}`),
    };
  } catch {
    return { found: false };
  }
}
