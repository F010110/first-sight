/**
 * Phone-first VLM & Camera Bridge Client.
 * - PC is ONLY contacted to fetch latest camera frames via GET /api/bridge/frames (with ETag).
 * - Cleanly distinguishes PC-offline vs PC-connected-but-no-camera-image so the app keeps running smoothly.
 * - Supports Skill-specific prompts, Persistent Local Episodic Visual Memory, Online Preference Learning,
 *   and direct Qwen SSE streaming so Android native TTS starts speaking sentence 1 immediately.
 */
import { buildPersonalizedSystemPrompt } from './personalization.js';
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
 * Distinguishes pcReachable=true with empty/stale frames vs pcReachable=false!
 */
export async function fetchPcBridgeFrames(bridgeUrl, token, lastEtag = '', staleFrameMs = 25_000) {
  const base = normalizeBaseUrl(bridgeUrl);
  if (!base) {
    return {
      pcReachable: false,
      unchanged: false,
      etag: '',
      frames: [],
      freshCount: 0,
      missingDirections: ['front', 'left', 'right'],
      errorReason: '尚未填写电脑三摄桥接地址',
    };
  }
  const url = `${base}/api/bridge/frames?token=${encodeURIComponent(token || 'hjl')}`;
  const headers = {};
  if (lastEtag) headers['If-None-Match'] = lastEtag;

  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(4500) });
    if (res.status === 304) {
      return { pcReachable: true, unchanged: true, etag: lastEtag, frames: [], freshCount: 1 };
    }
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      return {
        pcReachable: false,
        unchanged: false,
        etag: '',
        frames: [],
        freshCount: 0,
        missingDirections: ['front', 'left', 'right'],
        errorReason: errBody.error || `连接电脑桥接失败 (HTTP ${res.status})`,
      };
    }
    const data = await res.json().catch(() => ({}));
    const rawFrames = Array.isArray(data.frames) ? data.frames : [];
    const freshFrames = rawFrames.filter((f) => typeof f.ageMs !== 'number' || f.ageMs <= staleFrameMs);
    return {
      pcReachable: true,
      unchanged: false,
      etag: res.headers.get('etag') || '',
      frames: freshFrames,
      allFramesCount: rawFrames.length,
      freshCount: freshFrames.length,
      missingDirections: Array.isArray(data.missingDirections) ? data.missingDirections : [],
      spatial: data.spatial || null,
      errorReason: freshFrames.length === 0 ? '已连接电脑，但电脑暂未收到最新摄像头画面' : '',
    };
  } catch (err) {
    return {
      pcReachable: false,
      unchanged: false,
      etag: '',
      frames: [],
      freshCount: 0,
      missingDirections: ['front', 'left', 'right'],
      errorReason: err?.message || '无法连接电脑桥接服务',
    };
  }
}

/**
 * Direct Streaming VLM request from phone -> Qwen OpenAI-compatible API.
 * Supports:
 * - Online-learned user preferences injected via buildPersonalizedSystemPrompt()
 * - Persistent on-device episodic memory text + optional reference thumbnail
 * - Graceful no-live-camera mode (never crashes when PC has no images!)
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
  episodicContextText = '',
  episodicRefFrame = null,
  liveCameraNotice = '',
  userProfile = null,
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

  if (episodicContextText) {
    userContent.push({ type: 'text', text: episodicContextText });
  }

  if (episodicRefFrame && episodicRefFrame.jpegBase64) {
    userContent.push({
      type: 'text',
      text: `[${episodicRefFrame.label || '手机本地历史参考图，仅用于对比或认物，非当前实时画面'}]`,
    });
    userContent.push({
      type: 'image_url',
      image_url: { url: `data:image/jpeg;base64,${episodicRefFrame.jpegBase64}` },
    });
  }

  if (previousSnapshot && previousSnapshot.frames?.length) {
    const secAgo = Math.max(1, Math.round((Date.now() - previousSnapshot.atMs) / 1000));
    userContent.push({
      type: 'text',
      text: `【短期历史参考画面：拍摄于约 ${secAgo} 秒前，仅供连续追问或对比参考，不能冒充当前状态】`,
    });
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
  } else if (liveCameraNotice) {
    userContent.push({
      type: 'text',
      text: `${skillGuide}\n【当前无实时画面提示】${liveCameraNotice}。严禁假装看到了当前实时画面；请优先结合对话上下文和本地持久化情景记忆如实回答，并在合适时简短告知用户当前未收到电脑图片，如需看眼前可以说“用手机看”。\n用户说：“${question}”`,
    });
  } else {
    userContent.push({ type: 'text', text: `${skillGuide}\n用户说：“${question}”` });
  }

  const systemPrompt = userProfile
    ? buildPersonalizedSystemPrompt(BASE_SYSTEM_PROMPT, userProfile, skillId)
    : BASE_SYSTEM_PROMPT;

  const messages = [
    { role: 'system', content: systemPrompt },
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
export async function checkWatchDirect({
  vlmBaseUrl,
  apiKey,
  model,
  target,
  frames,
  directionStyle = 'relative',
}) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey || !frames?.length) return { found: false };
  const dirSchema =
    directionStyle === 'clock'
      ? '"12点正前方"|"2点右前方"|"10点左前方"|"3点右侧"|"9点左侧"|"未知"'
      : '"正前方"|"左侧"|"右侧"|"未知"';
  const content = [
    {
      type: 'text',
      text: `监测目标：${target}。只有目标在画面中清晰可见时才返回 found=true。严格输出 JSON：{"found":boolean,"direction":${dirSchema},"summary":"不超过30字中文口语，说明具体相对方位"}`,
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
