/**
 * First-Sight User Personalization & Lightweight Online Preference Learning Engine.
 *
 * Separates:
 * 1. Accessible Display Ergonomics (WCAG AAA dark/light contrast, text scale, haptic strength)
 * 2. Online Preference Learning (lightweight stepping-stone to full Online Learning):
 *    - Implicit behavioral feedback: early TTS barge-in -> concise bias per skill;
 *      repeated slow re-reads -> clearer phrasing & gentler pace;
 *      repeated follow-ups on the same attribute -> promotes proactive salience slots!
 *    - Explicit conversational corrections: "太啰嗦了" / "以后看药先念有效期" / "改用钟表方向"
 *      immediately update structured preference beliefs with confidence=1.0 (handling preference drift).
 *    - Fully transparent & revocable by the user.
 */

export const PROFILE_STORAGE_KEY = 'first_sight_user_profile_v1';

export const VISION_PRESETS = {
  blind_minimal: {
    id: 'blind_minimal',
    label: '全盲无眼',
    description: '极简光环 · 自然八方位 · 极简快报 · 强震动与防误触锁',
    patch: {
      preset: 'blind_minimal',
      theme: 'dark_hc',
      textScale: 'large',
      verbosity: 'concise',
      directionStyle: 'relative',
      safetyPriority: true,
      hapticStrength: 'strong',
    },
    appPatch: {
      ttsRate: 1.25,
      guardSettings: true,
    },
  },
  low_vision_hc: {
    id: 'low_vision_hc',
    label: '低视力高对比',
    description: '深黑高对比大字（WCAG AAA）· 标准描述 · 快捷技能栏',
    patch: {
      preset: 'low_vision_hc',
      theme: 'dark_hc',
      textScale: 'large',
      verbosity: 'balanced',
      directionStyle: 'relative',
      safetyPriority: true,
      hapticStrength: 'normal',
    },
    appPatch: {
      ttsRate: 1.15,
      guardSettings: false,
    },
  },
  demo_assist: {
    id: 'demo_assist',
    label: '亲友/演示模式',
    description: '高对比清晰信息层 · 展示技能徽章、延迟与记忆计数',
    patch: {
      preset: 'demo_assist',
      theme: 'dark_hc',
      textScale: 'normal',
      verbosity: 'balanced',
      directionStyle: 'relative',
      safetyPriority: true,
      hapticStrength: 'normal',
    },
    appPatch: {
      ttsRate: 1.15,
      guardSettings: false,
    },
  },
};

export const DEFAULT_LEARNED_PREFS = {
  earlyBargeInBySkill: {}, // { skillId: count }
  slowRepeatCount: 0,
  salienceBySkill: {}, // { skillId: { [slotName]: { count, confidence, explicit, updatedAt } } }
};

export const DEFAULT_PROFILE = {
  preset: 'low_vision_hc',
  theme: 'dark_hc',
  textScale: 'large',
  userName: '',
  verbosity: 'balanced',
  directionStyle: 'relative',
  directionStyleExplicit: false,
  safetyPriority: true,
  hapticStrength: 'normal',
  personalNotes: [],
  learnedPrefs: { ...DEFAULT_LEARNED_PREFS },
};

export const VERBOSITY_LABELS = {
  concise: '极简快报',
  balanced: '标准均衡',
  detailed: '细致描述',
};

export const DIRECTION_STYLE_LABELS = {
  relative: '自然八方位',
  clock: '钟表方位',
};

const SKILL_NAME_MAP = {
  describe_surroundings: '全景环视',
  guided_ocr: '读字辨药',
  daily_check: '状态核查',
  followup_qa: '视觉问答',
};

const FOLLOWUP_SLOT_PATTERNS = [
  { slot: '保质期与有效期', re: /(?:保质期|有效期|过期|生产日期)/ },
  { slot: '用法用量与禁忌', re: /(?:怎么吃|用法|用量|剂量|禁忌|过敏|注意事项)/ },
  { slot: '颜色与外观特征', re: /(?:什么颜色|颜色|长什么样|什么材质|什么牌子)/ },
  { slot: '出入口与空座位', re: /(?:门在哪|出口|空座|空位|椅子|沙发)/ },
  { slot: '障碍物与脚下安全', re: /(?:障碍|台阶|脚下|路好走|撞到|热不热)/ },
  { slot: '价格与关键数字', re: /(?:多少钱|价格|金额|单号|取件码)/ },
];

export function normalizeProfile(raw) {
  const base = { ...DEFAULT_PROFILE, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (!VISION_PRESETS[base.preset]) base.preset = DEFAULT_PROFILE.preset;
  if (!['dark_hc', 'light_hc'].includes(base.theme)) base.theme = 'dark_hc';
  if (!['normal', 'large', 'xlarge'].includes(base.textScale)) base.textScale = 'large';
  if (!VERBOSITY_LABELS[base.verbosity]) base.verbosity = 'balanced';
  base.directionStyleExplicit = Boolean(base.directionStyleExplicit);
  if (!DIRECTION_STYLE_LABELS[base.directionStyle] || (!base.directionStyleExplicit && base.directionStyle === 'clock')) {
    base.directionStyle = 'relative';
  }
  if (!['strong', 'normal', 'off'].includes(base.hapticStrength)) base.hapticStrength = 'normal';
  base.userName = String(base.userName || '').trim().slice(0, 16);
  base.safetyPriority = Boolean(base.safetyPriority);
  base.personalNotes = Array.isArray(base.personalNotes)
    ? base.personalNotes
        .filter((n) => n && typeof n.text === 'string' && n.text.trim())
        .slice(0, 12)
        .map((n) => ({
          id: String(n.id || `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
          text: n.text.trim().slice(0, 60),
          category: n.category || 'habit',
          updatedAt: Number(n.updatedAt) || Date.now(),
        }))
    : [];

  const lp = base.learnedPrefs && typeof base.learnedPrefs === 'object' ? base.learnedPrefs : {};
  base.learnedPrefs = {
    earlyBargeInBySkill:
      lp.earlyBargeInBySkill && typeof lp.earlyBargeInBySkill === 'object'
        ? { ...lp.earlyBargeInBySkill }
        : {},
    slowRepeatCount: Number(lp.slowRepeatCount) || 0,
    salienceBySkill:
      lp.salienceBySkill && typeof lp.salienceBySkill === 'object'
        ? JSON.parse(JSON.stringify(lp.salienceBySkill))
        : {},
  };
  return base;
}

export function applyVisionPreset(profile, presetId) {
  const preset = VISION_PRESETS[presetId];
  if (!preset) return { profile: normalizeProfile(profile), appPatch: null };
  return {
    profile: normalizeProfile({
      ...profile,
      ...preset.patch,
    }),
    appPatch: preset.appPatch,
  };
}

export function addPersonalNote(profile, rawText, category = 'habit') {
  const text = String(rawText || '').trim().slice(0, 60);
  if (!text) return normalizeProfile(profile);
  const next = normalizeProfile(profile);
  const deduped = next.personalNotes.filter((n) => n.text !== text);
  deduped.unshift({
    id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text,
    category,
    updatedAt: Date.now(),
  });
  next.personalNotes = deduped.slice(0, 12);
  return next;
}

export function removePersonalNote(profile, idOrKeyword) {
  const key = String(idOrKeyword || '').trim();
  const next = normalizeProfile(profile);
  if (!key) return { profile: next, removed: null };
  const idx = next.personalNotes.findIndex((n) => n.id === key || n.text.includes(key));
  if (idx < 0) return { profile: next, removed: null };
  const [removed] = next.personalNotes.splice(idx, 1);
  return { profile: next, removed };
}

/**
 * Implicit Online Learning Signal 1:
 * Early barge-in (user interrupts TTS within 2.8s of speaking) -> learn concise bias for that skill.
 */
export function recordEarlyBargeInSignal(profile, skillId) {
  const next = normalizeProfile(profile);
  const key = skillId || 'followup_qa';
  const cur = Number(next.learnedPrefs.earlyBargeInBySkill[key]) || 0;
  next.learnedPrefs.earlyBargeInBySkill[key] = Math.min(10, cur + 1);
  return next;
}

/**
 * Implicit Online Learning Signal 2:
 * Repeated slow re-read -> track slow pacing need & suggest gentler TTS rate.
 */
export function recordSlowRepeatSignal(profile, currentTtsRate = 1.15) {
  const next = normalizeProfile(profile);
  next.learnedPrefs.slowRepeatCount = Math.min(10, (next.learnedPrefs.slowRepeatCount || 0) + 1);
  let suggestedRate = null;
  if (next.learnedPrefs.slowRepeatCount >= 2 && currentTtsRate > 0.9) {
    suggestedRate = Math.max(0.85, Number((currentTtsRate - 0.05).toFixed(2)));
  }
  return { profile: next, suggestedRate };
}

/**
 * Implicit Online Learning Signal 3:
 * Repeated follow-up question on the same attribute -> promotes proactive salience slot for that skill.
 */
export function recordFollowupSlotSignal(profile, skillId, questionText, nowMs = Date.now()) {
  const q = String(questionText || '');
  const matched = FOLLOWUP_SLOT_PATTERNS.find((p) => p.re.test(q));
  if (!matched) return { profile: normalizeProfile(profile), promotedSlot: null };

  const next = normalizeProfile(profile);
  const scope = skillId || 'followup_qa';
  if (!next.learnedPrefs.salienceBySkill[scope]) {
    next.learnedPrefs.salienceBySkill[scope] = {};
  }
  const prev = next.learnedPrefs.salienceBySkill[scope][matched.slot] || {
    count: 0,
    confidence: 0,
    explicit: false,
    updatedAt: nowMs,
  };
  const count = prev.count + 1;
  const confidence = prev.explicit ? 1.0 : Math.min(0.95, 0.35 + count * 0.22);
  next.learnedPrefs.salienceBySkill[scope][matched.slot] = {
    count,
    confidence,
    explicit: prev.explicit,
    updatedAt: nowMs,
  };
  return {
    profile: next,
    promotedSlot: count >= 2 ? matched.slot : null,
  };
}

/**
 * Explicit conversational preference update (handles preference drift immediately).
 */
export function setExplicitSalienceSlot(profile, skillId, slotLabel, nowMs = Date.now()) {
  const next = normalizeProfile(profile);
  const scope = skillId || 'followup_qa';
  if (!next.learnedPrefs.salienceBySkill[scope]) {
    next.learnedPrefs.salienceBySkill[scope] = {};
  }
  next.learnedPrefs.salienceBySkill[scope][slotLabel] = {
    count: 3,
    confidence: 1.0,
    explicit: true,
    updatedAt: nowMs,
  };
  return next;
}

export function resetLearnedPreferences(profile) {
  const next = normalizeProfile(profile);
  next.learnedPrefs = {
    earlyBargeInBySkill: {},
    slowRepeatCount: 0,
    salienceBySkill: {},
  };
  return next;
}

/**
 * Transparent summary of all online-learned preference beliefs for user inspection/control.
 */
export function getLearnedBeliefsList(rawProfile) {
  const p = normalizeProfile(rawProfile);
  const out = [];
  for (const [skillId, cnt] of Object.entries(p.learnedPrefs.earlyBargeInBySkill || {})) {
    if (cnt >= 2) {
      out.push({
        kind: 'implicit',
        label: `${SKILL_NAME_MAP[skillId] || skillId} · 偏爱极简直答`,
        detail: `检测到 ${cnt} 次提前打断播报，已自动收紧该场景句长`,
      });
    }
  }
  if ((p.learnedPrefs.slowRepeatCount || 0) >= 2) {
    out.push({
      kind: 'implicit',
      label: '偏爱清晰慢节奏播报',
      detail: `累计 ${p.learnedPrefs.slowRepeatCount} 次慢速重读，已强化短句清晰表达`,
    });
  }
  for (const [skillId, slots] of Object.entries(p.learnedPrefs.salienceBySkill || {})) {
    for (const [slotName, info] of Object.entries(slots || {})) {
      if ((info.confidence || 0) >= 0.7) {
        out.push({
          kind: info.explicit ? 'explicit' : 'implicit',
          label: `${SKILL_NAME_MAP[skillId] || skillId} · 优先播报「${slotName}」`,
          detail: info.explicit
            ? '来自你的口语纠偏（置信度 100%）'
            : `连续追问 ${info.count} 次自动习得（置信度 ${Math.round(info.confidence * 100)}%）`,
        });
      }
    }
  }
  return out;
}

/**
 * Parse natural spoken personalization & online-correction commands (<5ms local).
 */
export function parsePersonalizationCommand(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  // 1. Switch vision presets
  if (/^(?:请|帮我)?(?:切换|开启|进入)(?:到)?全盲模式[。！？!?]*$/.test(text)) {
    return { action: 'set_preset', preset: 'blind_minimal', spoken: '已切换到全盲无眼模式，使用钟表方位、极简快报并开启防误触' };
  }
  if (/^(?:请|帮我)?(?:切换|开启|进入)(?:到)?低视力模式[。！？!?]*$/.test(text)) {
    return { action: 'set_preset', preset: 'low_vision_hc', spoken: '已切换到低视力高对比大字模式' };
  }
  if (/^(?:请|帮我)?(?:切换|开启|进入)(?:到)?(?:演示|亲友)模式[。！？!?]*$/.test(text)) {
    return { action: 'set_preset', preset: 'demo_assist', spoken: '已切换到演示与亲友协助模式' };
  }

  // 2. Theme switching
  if (/^(?:请|帮我)?(?:切换|改)(?:到|成)?(?:深色|暗黑|夜间|护眼黑)模式[。！？!?]*$/.test(text)) {
    return { action: 'patch_profile', patch: { theme: 'dark_hc' }, spoken: '已切换为高对比深色界面' };
  }
  if (/^(?:请|帮我)?(?:切换|改)(?:到|成)?(?:浅色|白天|亮色)模式[。！？!?]*$/.test(text)) {
    return { action: 'patch_profile', patch: { theme: 'light_hc' }, spoken: '已切换为高对比浅色界面' };
  }

  // 3. Direction coordinate preference
  if (/(?:改用|换成|使用|切换(?:到|成)?)?(?:钟表|几点钟|时钟)(?:方向|方位)/.test(text)) {
    return { action: 'patch_profile', patch: { directionStyle: 'clock' }, spoken: '好的，以后我会用钟表方向为你播报位置，比如12点是正前方，3点是右侧' };
  }
  if (/(?:改用|换成|使用|切换(?:到|成)?)?(?:左右|前后左右)(?:方向|方位)/.test(text)) {
    return { action: 'patch_profile', patch: { directionStyle: 'relative' }, spoken: '好的，以后我会用正前方、左侧和右侧来播报位置' };
  }

  // 4. Explicit conversational verbosity / pace correction
  if (/^(?:请|帮我)?(?:以后)?(?:太啰嗦了|太长了|别说这么长|说简短一点|简洁一点|简短一点|极简模式|少说废话)[。！？!?]*$/.test(text)) {
    return { action: 'patch_profile', patch: { verbosity: 'concise' }, spoken: '好的，已记住你偏爱极简快报，以后尽量一到两句说完' };
  }
  if (/^(?:请|帮我)?(?:以后)?(?:说详细一点|详细一点|细致一点|详细模式|多说点细节)[。！？!?]*$/.test(text)) {
    return { action: 'patch_profile', patch: { verbosity: 'detailed' }, spoken: '好的，已设为细致描述模式，以后会多交代颜色、细节和布局' };
  }
  if (/^(?:请|帮我)?(?:以后)?(?:恢复标准描述|标准模式|正常详略)[。！？!?]*$/.test(text)) {
    return { action: 'patch_profile', patch: { verbosity: 'balanced' }, spoken: '已恢复标准详略描述' };
  }

  // 5. Explicit salience slot correction ("以后看药先念保质期", "以后环视先说空位")
  const slotMatch = text.match(/^(?:请|帮我)?以后(?:在)?(?:(看药|读字|环视|找东西|平时))?(?:先说|先念|优先报|优先说|重点关注)(.+)$/);
  if (slotMatch && slotMatch[2]) {
    const rawScope = slotMatch[1] || '';
    const slotText = slotMatch[2].replace(/[。！？!?]+$/, '').trim().slice(0, 20);
    const skillId =
      rawScope === '看药' || rawScope === '读字'
        ? 'guided_ocr'
        : rawScope === '环视'
          ? 'describe_surroundings'
          : 'followup_qa';
    if (slotText) {
      return {
        action: 'set_salience',
        skillId,
        slotLabel: slotText,
        spoken: `好的，我已经记住，以后${rawScope || ''}会优先为你播报${slotText}`,
      };
    }
  }

  // 6. Preferred name
  const nameMatch = text.match(/^(?:请|帮我)?(?:记住)?(?:以后)?(?:叫我|称呼我|我叫)[：:，,\s]*([^\s，。！？!?]{1,12})[。！？!?]*$/);
  if (nameMatch && nameMatch[1]) {
    const userName = nameMatch[1].trim();
    return { action: 'patch_profile', patch: { userName }, spoken: `好的，${userName}，我已经记住了` };
  }

  // 7. Reset learned preferences
  if (/^(?:请|帮我)?(?:重置|清空)(?:学习到的|自动学习的)?偏好[。！？!?]*$/.test(text)) {
    return { action: 'reset_learned', spoken: '已重置自动学习到的交互偏好' };
  }

  // 8. Save personal habit / health note (non-scene/spatial notes)
  const rememberMatch = text.match(/^(?:请|帮我)?(?:记住|记一下|添加偏好|保存习惯)[：:，,\s]*(.+)$/);
  if (rememberMatch && rememberMatch[1]) {
    const note = rememberMatch[1].replace(/[。！？!?]+$/, '').trim();
    // Skip scene/object spatial pinning phrases (handled by episodic memory skill!)
    if (/(?:这是我的|这里叫|这里是|放这|放在这|放这里)/.test(note)) {
      return null;
    }
    if (note.length >= 2) {
      const category = /(?:过敏|药|忌口|高血压|糖尿病|心脏)/.test(note)
        ? 'health'
        : /(?:水杯|钥匙|眼镜|拐杖|盲杖|手机|钱包|药盒|包|伞)/.test(note)
          ? 'item'
          : 'habit';
      return {
        action: 'add_note',
        note,
        category,
        spoken: `好的，我已经记进你的个人习惯：${note}`,
      };
    }
  }

  // 9. Forget personal note
  const forgetMatch = text.match(/^(?:请|帮我)?(?:忘掉|忘记|删除)(?:我的|个人)?(?:偏好|习惯|备注|关于)?[：:，,\s]*(.+)$/);
  if (forgetMatch && forgetMatch[1] && !/刚才/.test(forgetMatch[1])) {
    const keyword = forgetMatch[1].replace(/[。！？!?]+$/, '').trim();
    if (keyword.length >= 2) {
      return { action: 'remove_note', keyword };
    }
  }

  return null;
}

/**
 * Dynamically augments BASE_SYSTEM_PROMPT with both explicit user profile AND
 * high-confidence online-learned preference beliefs for the active skill.
 */
export function buildPersonalizedSystemPrompt(basePrompt, rawProfile, activeSkillId = 'followup_qa') {
  const p = normalizeProfile(rawProfile);
  const lines = [String(basePrompt || '').trim(), '', '【用户个性化与在线习得偏好（严格遵守）】'];

  if (p.userName) {
    lines.push(`- 用户称呼：问候或安抚时可自然称呼“${p.userName}”，日常报事不必每句重复。`);
  }

  const earlyInterrupts = Number(p.learnedPrefs.earlyBargeInBySkill?.[activeSkillId]) || 0;
  const effectiveConcise = p.verbosity === 'concise' || earlyInterrupts >= 2;

  if (effectiveConcise) {
    lines.push(
      earlyInterrupts >= 2 && p.verbosity !== 'concise'
        ? '- 详略自适应（在线习得）：用户在此场景曾多次提前打断长播报，请直接给1到2句核心结论，尽量35字以内。'
        : '- 详略偏好（极简快报）：优先1到2句核心结论，尽量控制在35字以内，去掉修饰语。',
    );
  } else if (p.verbosity === 'detailed') {
    lines.push('- 详略偏好（细致描述）：先给核心结论，再补充关键物体的颜色、材质、文字和相对位置，控制在90字以内。');
  } else {
    lines.push('- 详略偏好（标准均衡）：先给结论再补1到2句关键布局或细节，控制在55字左右。');
  }

  if ((p.learnedPrefs.slowRepeatCount || 0) >= 2) {
    lines.push('- 表达清晰度自适应（在线习得）：用户多次使用慢速重读，请尽量使用简短平实的单句，避免长定语和专业词。');
  }

  if (p.directionStyle === 'clock' && p.directionStyleExplicit) {
    lines.push('- 方位表达习惯（用户显式指定钟表方向）：使用以用户面朝为12点的钟表方向播报方位。');
  } else {
    lines.push('- 方位表达习惯（自然八方位，严禁使用“几点钟”）：统一使用正前方、左前方、右前方、左侧、右侧、左后方、右后方描述位置（结合三摄朝向：正前摄对应正前/左前/右前，左偏后摄对应左侧/左后方，右偏后摄对应右侧/右后方）。');
  }

  // Inject promoted online-learned salience slots for this skill (plus global followup_qa slots)
  const slotSet = new Set();
  for (const sc of [activeSkillId, 'followup_qa']) {
    const map = p.learnedPrefs.salienceBySkill?.[sc] || {};
    for (const [slotName, info] of Object.entries(map)) {
      if ((info.confidence || 0) >= 0.7) slotSet.add(slotName);
    }
  }
  if (slotSet.size > 0) {
    lines.push(`- 用户高关注信息槽位（在线习得）：在此类问题中，只要画面可见，请主动优先播报【${Array.from(slotSet).join('、')}】，无需等用户二次追问。`);
  }

  if (p.safetyPriority) {
    lines.push('- 风险优先提醒：若画面出现台阶、低矮障碍、热饮、锋利物或地面杂物，优先提醒注意（仍不做绝对安全通行承诺）。');
  }

  if (p.personalNotes.length > 0) {
    const summary = p.personalNotes.map((n) => n.text).join('；');
    lines.push(`- 个人常找物品与用药/生活注意事项：${summary}。在寻物、读字或辨药时主动关联核对，未看到时不要硬扯。`);
  }

  return lines.join('\n');
}

export function getProfileSummaryTags(rawProfile, episodicStats = null) {
  const p = normalizeProfile(rawProfile);
  const presetLabel = VISION_PRESETS[p.preset]?.label || '低视力高对比';
  const dirLabel = DIRECTION_STYLE_LABELS[p.directionStyle] || '钟表方位';
  const learnedCount = getLearnedBeliefsList(p).length;
  const tags = [presetLabel, dirLabel];
  if (episodicStats && episodicStats.episodeCount > 0) {
    tags.push(`情景记忆 ${episodicStats.episodeCount}`);
  }
  if (learnedCount > 0) {
    tags.push(`已学偏好 ${learnedCount}`);
  } else if (p.personalNotes.length > 0) {
    tags.push(`个人备注 ${p.personalNotes.length}`);
  }
  return tags;
}
