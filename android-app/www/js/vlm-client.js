/**
 * Phone-first VLM & Camera Bridge Client.
 * - PC is ONLY contacted to fetch latest camera frames via GET /api/bridge/frames (with ETag).
 * - Non-visual chitchat skips camera fetching entirely for instant response.
 * - Qwen API is called directly from the phone with SSE streaming (`stream: true`)
 *   so sentence 1 starts speaking on local Android TTS within ~1-2 seconds!
 */

const DIRECTION_LABELS = {
  front: '正前方 (front)',
  left: '左侧 (left)',
  right: '右侧 (right)',
};

const SYSTEM_PROMPT = [
  '你是佩戴在用户身边的“First-Sight”随身视觉助手，服务于视障与低视力用户。',
  '除正常对话外，你拥有两项特殊技能：①「观察周围」（借助佩戴在头部的正前方、左侧、右侧视角或手机视角查看环境、物品与文字）；②「持续关注」（用户说出“持续关注某目标”时由系统持续监测并主动提醒）。',
  '回答约束：',
  '1. 默认自然友好地回复，不要在用户没问环境时强行描述画面；当用户需要观察周围、找东西、读文字或询问眼前内容时，结合画面准确作答。',
  '2. 结合图像回答时，使用以用户身体为中心的相对方位（如正前方、左侧、右侧），仅描述确实看到的内容，看不清或缺失方向如实说明，不得编造。',
  '3. 不做“可以安全走过去/安全过马路”之类的通行安全保证。',
  '4. 输出直接用于手机语音朗读：请用简洁自然的中文口语短句（2到4句），不要使用 Markdown 符号。',
].join('\n');

const PURE_CHAT_RE =
  /^(?:你好|您好|哈喽|嗨|在吗|你是谁|你叫什么|介绍一下你自己|谢谢|感谢|再见|拜拜|几点了|现在几点|今天几号|星期几|天气怎么样)[？?！!。.]*$/;

export function needsVisualContext(question) {
  const q = String(question || '').trim();
  if (!q) return false;
  if (PURE_CHAT_RE.test(q)) return false;
  return true;
}

export function cleanSpokenText(raw) {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/[*_`#>]/g, '')
    .replace(/^\s*[-•\d.]+\s+/gm, '')
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function parseVoiceCommand(rawText) {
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
 * Calls `onSentence(sentence)` the instant each sentence finishes so local Android TTS speaks immediately!
 */
export async function askVlmStreaming({
  vlmBaseUrl,
  apiKey,
  model,
  question,
  frames,
  missingDirections,
  onDelta,
  onSentence,
  signal,
}) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey) {
    throw new Error('请先在“设置”中填写大模型 API 地址与 API Key，或切换为电脑代理模式');
  }

  const userContent = [];
  if (frames && frames.length > 0) {
    const attached = frames.map(
      (f) => `${DIRECTION_LABELS[f.direction] || f.direction}（${((f.ageMs || 0) / 1000).toFixed(1)}秒前）`,
    );
    const missingLine =
      missingDirections && missingDirections.length > 0
        ? `当前缺失以下视角：${missingDirections.map((d) => DIRECTION_LABELS[d] || d).join('、')}，严禁编造缺失方向。`
        : '当前视角已就绪。';
    userContent.push({
      type: 'text',
      text: `已附上视角：${attached.join('；')}。\n${missingLine}\n用户说：“${question}”`,
    });
    for (const f of frames) {
      userContent.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${f.jpegBase64}` },
      });
    }
  } else {
    userContent.push({ type: 'text', text: question });
  }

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
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
    }),
    signal,
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw new Error(`大模型请求失败 (HTTP ${res.status}): ${raw.slice(0, 160)}`);
  }

  if (!res.body) {
    // Fallback if non-streaming response body
    const json = await res.json();
    const full = cleanSpokenText(json?.choices?.[0]?.message?.content || '');
    onDelta?.(full);
    if (full) onSentence?.(full);
    return { answer: full, firstTokenMs: Math.round(performance.now() - startedAt), totalMs: Math.round(performance.now() - startedAt) };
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
  return {
    answer: cleanSpokenText(data.spokenText || data.answer || ''),
    firstTokenMs: Math.round(performance.now() - startedAt),
    totalMs: Math.round(performance.now() - startedAt),
  };
}

/**
 * Direct phone-side Watch target check (uses ETag to skip unchanged frames).
 */
export async function checkWatchDirect({ vlmBaseUrl, apiKey, model, target, frames }) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey || !frames?.length) return { found: false };
  const content = [
    {
      type: 'text',
      text: `监测目标：${target}。只有目标在画面中清晰可见时才返回 found=true。严格输出 JSON：{"found":boolean,"direction":"正前方"|"左侧"|"右侧"|"未知","summary":"不超过30字中文口语"}`,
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
