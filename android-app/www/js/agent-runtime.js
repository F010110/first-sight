/**
 * First-Sight Streaming Tool-Calling Agent Runtime (Browser/WebView-native).
 *
 * Implements a clean pi-agent-core style persistent session loop:
 * 1. Loads persistent multi-turn history from PersistentSessionStore (IndexedDB).
 * 2. Sends OpenAI-compatible SSE requests with strict SKILL_TOOL_SCHEMAS (tool_choice='auto').
 * 3. When the VLM autonomously calls 1+ skills (camera, OCR, watch, recall_memory, save_memory, etc.),
 *    executes them locally, feeds structured tool results + multimodal visual frames back to the VLM,
 *    and streams the final spoken reply sentence-by-sentence directly to Android native TTS.
 * 4. Persists the completed turn and captured visual episodes back into IndexedDB across restarts.
 */
import { fsError, fsLog, sanitizeVlmBaseUrl } from './debug-log.js';
import { buildPersonalizedSystemPrompt } from './personalization.js';
import { BASE_SYSTEM_PROMPT, SKILL_DISPLAY_NAMES, SKILL_TOOL_SCHEMAS } from './skills.js';
import { cleanSpokenText } from './vlm-client.js';

function normalizeBaseUrl(url) {
  return sanitizeVlmBaseUrl(url);
}

const DIRECTION_LABELS = {
  front: '正前方摄像头（画面中央为正前方，偏左为左前方，偏右为右前方）',
  left: '左侧偏后摄像头（画面靠前为左侧，靠后为左后方）',
  right: '右侧偏后摄像头（画面靠前为右侧，靠后为右后方）',
};

/**
 * Single SSE turn call to OpenAI-compatible /chat/completions supporting BOTH
 * streamed text deltas and streamed tool_calls accumulation.
 */
async function callChatStreamOnce({
  vlmBaseUrl,
  apiKey,
  model,
  messages,
  tools,
  signal,
  onDelta,
  onSentence,
  fetchImpl = fetch,
}) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey) {
    throw new Error('请先在“设置”中填写大模型 API 地址与 API Key，或切换为电脑代理模式');
  }

  const bodyObj = {
    model: model || 'qwen3.8-flash',
    stream: true,
    enable_thinking: true,
    temperature: 0.2,
    max_tokens: 1500,
    messages,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    bodyObj.tools = tools;
    bodyObj.tool_choice = 'auto';
  }

  const startedAt = performance.now();
  const reqUrl = `${base}/chat/completions`;
  fsLog('VLM', { action: 'request', url: reqUrl, model: bodyObj.model, msgs: messages.length, tools: bodyObj.tools?.length || 0 });
  const res = await fetchImpl(reqUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(bodyObj),
    signal,
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    fsError('VLM', { status: res.status, url: reqUrl, ms: Math.round(performance.now() - startedAt), body: raw.slice(0, 160) });
    const err = new Error(`大模型请求失败 (HTTP ${res.status}): ${raw.slice(0, 160)}`);
    err.httpStatus = res.status;
    err.rawBody = raw;
    throw err;
  }

  // Non-streaming fallback if gateway returns plain JSON
  if (!res.body || typeof res.body.getReader !== 'function') {
    const json = await res.json();
    const msg = json?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const content = cleanSpokenText(msg.content || '');
    if (content && toolCalls.length === 0) {
      onDelta?.(content);
      onSentence?.(content);
    }
    const ms = Math.round(performance.now() - startedAt);
    return { content, toolCalls, firstTokenMs: ms, totalMs: ms };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuf = '';
  let fullRaw = '';
  let sentenceBuf = '';
  let firstTokenMs = null;
  const toolMap = new Map(); // index -> { id, type, function: { name, arguments } }

  const flushSentences = (forceAll = false) => {
    if (toolMap.size > 0) return; // Don't speak partial text if model is issuing tool calls
    // Only split mid-stream when an unusually long reply exceeds 160 chars at a major full stop,
    // so normal 40-150 char replies synthesize in ONE smooth single-shot TTS call with zero 429s!
    while (!forceAll && sentenceBuf.length >= 160) {
      const m = sentenceBuf.match(/^([\s\S]{80,200}?[。！？!?\n])/);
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
        const delta = evt?.choices?.[0]?.delta;
        if (!delta) continue;

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const cur = toolMap.get(idx) || {
              id: tc.id || `call_${Date.now()}_${idx}`,
              type: 'function',
              function: { name: '', arguments: '' },
            };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.function.name += tc.function.name;
            if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
            toolMap.set(idx, cur);
          }
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - startedAt);
          fullRaw += delta.content;
          sentenceBuf += delta.content;
          if (toolMap.size === 0) {
            onDelta?.(cleanSpokenText(fullRaw));
            flushSentences(false);
          }
        }
      } catch {}
    }
  }

  const toolCalls = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, v]) => v)
    .filter((tc) => tc.function?.name);

  if (toolCalls.length === 0) {
    flushSentences(true);
  }

  return {
    content: cleanSpokenText(fullRaw),
    toolCalls,
    firstTokenMs: firstTokenMs ?? Math.round(performance.now() - startedAt),
    totalMs: Math.round(performance.now() - startedAt),
  };
}

function buildMultimodalSkillFollowup(imageAttachments) {
  const parts = [
    {
      type: 'text',
      text: '【技能返回的视觉画面】请严格结合下方画面与刚执行的技能规程，用简洁自然的中文口语直接回答用户。严禁编造缺失或看不清的细节。',
    },
  ];
  for (const att of imageAttachments) {
    if (att.note) {
      parts.push({ type: 'text', text: att.note });
    }
    for (const f of att.frames || []) {
      if (!f?.jpegBase64) continue;
      const dirLabel = DIRECTION_LABELS[f.direction] || f.label || f.direction || '参考视角';
      parts.push({ type: 'text', text: `[${dirLabel}]` });
      parts.push({
        type: 'image_url',
        image_url: { url: `data:image/jpeg;base64,${f.jpegBase64}` },
      });
    }
  }
  return { role: 'user', content: parts };
}

/**
 * Full persistent-session Agent turn with autonomous VLM skill selection.
 */
export async function runAgentTurn({
  userText,
  vlmBaseUrl,
  apiKey,
  model,
  userProfile,
  sessionStore,
  bridgeStatusSummary = '',
  autoMemoryContext = '',
  skillExecutor,
  onSkillStart,
  onDelta,
  onSentence,
  signal,
  maxSteps = 4,
  fetchImpl = fetch,
}) {
  const activeSkillHint = sessionStore.getLastSkillUsed() || 'followup_qa';
  const systemBase = buildPersonalizedSystemPrompt(BASE_SYSTEM_PROMPT, userProfile, activeSkillHint);
  const systemParts = [systemBase];
  if (bridgeStatusSummary) systemParts.push(`【当前设备连接状态】${bridgeStatusSummary}`);
  if (autoMemoryContext) systemParts.push(autoMemoryContext);
  const systemPrompt = systemParts.join('\n\n');

  const historyMsgs = sessionStore.buildHistoryMessages();
  const messages = [
    { role: 'system', content: systemPrompt },
    ...historyMsgs,
    { role: 'user', content: userText },
  ];

  const skillsUsed = [];
  const capturedLiveFrames = [];
  let finalAnswer = '';
  let directHandled = false;
  let toolsEnabled = true;

  for (let step = 0; step < maxSteps; step++) {
    let stepRes;
    try {
      stepRes = await callChatStreamOnce({
        vlmBaseUrl,
        apiKey,
        model,
        messages,
        tools: toolsEnabled ? SKILL_TOOL_SCHEMAS : null,
        signal,
        onDelta,
        onSentence,
        fetchImpl,
      });
    } catch (err) {
      // Graceful fallback if an incompatible gateway rejects `tools` with HTTP 400
      if (toolsEnabled && err?.httpStatus === 400 && step === 0) {
        toolsEnabled = false;
        stepRes = await callChatStreamOnce({
          vlmBaseUrl,
          apiKey,
          model,
          messages,
          tools: null,
          signal,
          onDelta,
          onSentence,
          fetchImpl,
        });
      } else {
        throw err;
      }
    }

    if (!stepRes.toolCalls || stepRes.toolCalls.length === 0) {
      finalAnswer = stepRes.content;
      break;
    }

    // Record assistant tool_calls turn in working messages
    messages.push({
      role: 'assistant',
      content: stepRes.content || null,
      tool_calls: stepRes.toolCalls,
    });

    const pendingImages = [];

    for (const tc of stepRes.toolCalls) {
      const name = tc.function.name;
      skillsUsed.push(name);
      onSkillStart?.(name, SKILL_DISPLAY_NAMES[name] || name);

      let args = {};
      try {
        args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        args = {};
      }
      fsLog('SKILL', { name, args });

      const execRes = await skillExecutor(name, args, { capturedLiveFrames });
      if (execRes?.liveFrames?.length) {
        capturedLiveFrames.push(...execRes.liveFrames);
      }
      if (execRes?.imageAttachment) {
        pendingImages.push(execRes.imageAttachment);
      }

      // If a playback/control skill directly handled speech (e.g. repeat_last / slow_reread / new_session)
      if (execRes?.stopAgentLoop && execRes?.directSpokenText) {
        finalAnswer = execRes.directSpokenText;
        directHandled = true;
      }

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(execRes?.toolOutput ?? { ok: true }),
      });
    }

    if (directHandled) {
      break;
    }

    if (pendingImages.length > 0) {
      messages.push(buildMultimodalSkillFollowup(pendingImages));
    }
  }

  // Persist completed turn into durable local IndexedDB session (unless session was just reset)
  if (!skillsUsed.includes('control_playback') || !directHandled) {
    await sessionStore.appendEntry({
      kind: 'user',
      text: userText,
    });
    if (finalAnswer) {
      await sessionStore.appendEntry({
        kind: 'assistant',
        text: finalAnswer,
        skillsUsed: [...new Set(skillsUsed)],
      });
    }
  }

  return {
    answer: finalAnswer,
    skillsUsed: [...new Set(skillsUsed)],
    capturedLiveFrames,
    directHandled,
  };
}

const COMPACTION_SYSTEM_PROMPT = [
  '你是随身视障视觉助手“First-Sight”的后台记忆压缩器。',
  '任务：将【已有历史摘要】与【新增溢出对话】合并压缩成一段紧凑、准确的中文长期记忆摘要（不超过 280 字，纯文本，严禁 Markdown）。',
  '保留重点：',
  '1. 提及过的重要物品、出现位置、熟悉场景名称及最新状态变化（新事实覆盖旧事实）；',
  '2. 用户的个人习惯、偏好、称呼、健康/用药注意事项；',
  '3. 尚未结束的待办或持续关注需求。',
  '丢弃寒暄、重复确认、报错提示和无关废话。',
].join('\n');

/**
 * Asynchronous background LLM semantic session compaction.
 * Runs off the critical voice path (0ms added to TTS latency); fails silently if offline.
 */
export async function runBackgroundSessionCompaction({
  sessionStore,
  vlmBaseUrl,
  apiKey,
  model,
  minOverflowEntries = 8,
  fetchImpl = fetch,
}) {
  const base = normalizeBaseUrl(vlmBaseUrl);
  if (!base || !apiKey || !sessionStore) return { compacted: false, reason: 'missing_config' };

  const batch = sessionStore.getCompactionBatch({ minOverflowEntries });
  if (!batch) return { compacted: false, reason: 'below_threshold' };

  const transcript = batch.entries
    .map((e) => `${e.kind === 'user' ? '用户' : '助手'}：${e.text}`)
    .join('\n');

  const userPrompt = [
    batch.prevSummary ? `【已有历史摘要】\n${batch.prevSummary}` : '【已有历史摘要】\n（无）',
    '',
    `【新增待压缩对话（共 ${batch.entries.length} 条）】\n${transcript}`,
    '',
    '请直接输出合并后的最新压缩摘要（≤280字纯中文）：',
  ].join('\n');

  try {
    const res = await fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'qwen3.8-flash',
        stream: false,
        enable_thinking: false,
        temperature: 0.1,
        max_tokens: 340,
        messages: [
          { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { compacted: false, reason: `http_${res.status}` };
    const data = await res.json();
    const summary = cleanSpokenText(data?.choices?.[0]?.message?.content || '');
    if (!summary) return { compacted: false, reason: 'empty_summary' };

    await sessionStore.applySemanticCompaction({
      summary,
      targetSeq: batch.targetSeq,
    });
    return { compacted: true, summary, targetSeq: batch.targetSeq, mergedCount: batch.entries.length };
  } catch {
    return { compacted: false, reason: 'network_error' };
  }
}
