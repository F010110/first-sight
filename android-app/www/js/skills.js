/**
 * First-Sight Skill Registry & Intent Router.
 * Cleanly separates blind-assistant capabilities into focused skills:
 * - repeat_last: zero-latency local repeat / slow re-read
 * - describe_surroundings: 3-cam panoramic briefing (front/left/right)
 * - guided_ocr: reading text / medicine / labels with framing guidance
 * - daily_check: quick yes/no state check (lights, door, clothing, tabletop)
 * - watch_start / watch_stop: background target watch with directional alert
 * - clear_context: reset short-term conversation memory
 * - followup_qa: multi-turn contextual Q&A using bounded RGB working memory
 */

export const BASE_SYSTEM_PROMPT = [
  '你是佩戴在用户身边的“First-Sight”随身视觉助手，服务于视障与低视力用户。',
  '回答核心规范：',
  '1. 输出直接用于手机语音外放朗读：使用简洁自然的中文口语短句，严禁使用 Markdown 符号、项目符号或编号列表。',
  '2. 默认先给核心结论（1到3句、尽量不超过55字），不要长篇大论；用户追问“详细说说”时再展开细节。',
  '3. 结合图像回答时必须使用以用户身体为中心的相对方位（正前方、左前方、左侧、右侧），严禁说像素坐标或文件名。',
  '4. 严格诚实：缺失方向、反光、遮挡或模糊看不清时如实说明，绝不编造；严格区分“刚刚看到的新画面”与“之前的历史画面”；不做“可以安全走过去/安全过马路”之类的通行安全承诺。',
].join('\n');

const PURE_CHAT_RE =
  /^(?:你好|您好|哈喽|嗨|在吗|你是谁|你叫什么|介绍一下你自己|谢谢|感谢|再见|拜拜|几点了|现在几点|今天几号|星期几)[？?！!。.]*$/;

const FOLLOWUP_RE =
  /(?:怎么吃|用法|用量|剂量|禁忌|保质期|过期|有效期|详细说说|再详细|具体点|还有什么|刚才|刚刚|上一个|那个|左边那个|右边那个|前面那个|多少钱|什么颜色|什么牌子|再仔细看看)/;

export function routeToSkill(rawText, { hasPreviousTurn = false } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  // 1. Zero-latency local repeat / slow re-read
  if (/^(?:请|帮我)?(?:再说一遍|重复一遍|再念一遍|没听清|重读|再听一遍)[。！？!?]*$/.test(text)) {
    return { skill: 'repeat_last', slow: false, rawText: text };
  }
  if (/^(?:请|帮我)?(?:慢点读|慢一点读|慢点说|慢速重读|念慢一点)[。！？!?]*$/.test(text)) {
    return { skill: 'repeat_last', slow: true, rawText: text };
  }

  // 2. Clear short-term conversation memory
  if (/^(?:请|帮我)?(?:重新开始|开启新话题|新话题|清空对话|忘了刚才的)[。！？!?]*$/.test(text)) {
    return { skill: 'clear_context', rawText: text };
  }

  // 3. Stop / start Watch skill
  if (/^(?:请|帮我)?(?:停止|取消|关闭|结束|别|不要|不用|找到了)(?:持续)?(?:关注|盯|看|找)?/.test(text) && /(?:关注|盯|找到了|别看了|不用看了|不用找了)/.test(text)) {
    return { skill: 'watch_stop', rawText: text };
  }
  const watchMatch = text.match(
    /^(?:请|帮我|给我)?(?:一直|持续|帮我)?(?:关注一下|关注|盯着|看着|留意一下|留意|找一下|找找)(?:一下)?[：:，,\s]*(.+)$/,
  );
  if (watchMatch && watchMatch[1]) {
    const target = watchMatch[1].replace(/[。！？!?]+$/, '').trim();
    if (target) return { skill: 'watch_start', target, rawText: text };
  }

  // 4. Panoramic 3-cam surroundings briefing
  if (/(?:周围有什么|环视|看看四周|我在哪|周围环境|周围是什么|左边和右边|前后左右)/.test(text)) {
    return {
      skill: 'describe_surroundings',
      question: text,
      needFreshFrames: true,
      includePreviousSnapshot: false,
      rawText: text,
    };
  }

  // 5. Guided OCR / medicine / label reading
  if (/(?:读一下|念一下|上面写的什么|写了什么|什么字|什么药|药名|说明书|标签|配料|快递|账单|菜单|保质期|有效期|怎么吃|用法用量)/.test(text)) {
    return {
      skill: 'guided_ocr',
      question: text,
      needFreshFrames: true,
      // If user asks follow-up detail ("怎么吃/保质期") after looking at a medicine box, also allow previous snapshot fallback
      includePreviousSnapshot: hasPreviousTurn && FOLLOWUP_RE.test(text),
      rawText: text,
    };
  }

  // 6. Daily quick check (lights, door, clothing, tabletop)
  if (/(?:灯关了吗|关灯了吗|门关了吗|关门了吗|穿反了吗|领子|衣服.*(?:脏|整齐|歪)|桌面干净吗|还有水吗|快满了吗)/.test(text)) {
    return {
      skill: 'daily_check',
      question: text,
      needFreshFrames: true,
      includePreviousSnapshot: false,
      rawText: text,
    };
  }

  // 7. Pure chitchat (skip camera fetch completely!)
  if (PURE_CHAT_RE.test(text)) {
    return {
      skill: 'chat_only',
      question: text,
      needFreshFrames: false,
      includePreviousSnapshot: false,
      rawText: text,
    };
  }

  // 8. Follow-up contextual Q&A (uses recent dialogue + previous RGB snapshot if relevant)
  const isFollowup = hasPreviousTurn && FOLLOWUP_RE.test(text);
  const compareChange = /(?:变化|少了什么|多了什么|不一样|刚才一样吗|和刚才比)/.test(text);
  return {
    skill: 'followup_qa',
    question: text,
    needFreshFrames: true,
    includePreviousSnapshot: isFollowup || compareChange,
    rawText: text,
  };
}

export function getSkillInstruction(skillId) {
  switch (skillId) {
    case 'describe_surroundings':
      return '【技能：三摄全景环视】请融合已提供的视角，用2到3句简洁口语依次交代正前方、左侧和右侧最关键的环境布局、门/桌椅和附近人物；缺失视角明确提醒，不要堆砌无关细节。';
    case 'guided_ocr':
      return '【技能：读字与辨物引导】请优先准确朗读清晰可见的核心文字、药品名称、用法用量、有效期或标识并说明方位。如果画面模糊、反光、太近、偏斜或被手指遮挡导致看不清，严禁猜字，必须直接用简短口语指挥用户如何调整位置（例如“字偏右且反光，请把物品往左移一点、稍微拿远半拳”）。';
    case 'daily_check':
      return '【技能：日常状态核查】请先用一句话给出明确结论（如已关闭、还开着、穿着整齐或发现污渍），再补充一句关键方位说明；如果目标不在画面中或太暗看不清，直接说明无法确认。';
    case 'chat_only':
      return '【技能：自然对话】用户正在日常对话，请自然简短回复，不要强行描述摄像头画面。';
    default:
      return '【技能：视觉问答与连续追问】结合当前画面与最近对话上下文直接回答用户问题；若附带了之前的历史参考画面，回答时必须区分“刚刚看到的”和“刚才历史画面里的”。';
  }
}
