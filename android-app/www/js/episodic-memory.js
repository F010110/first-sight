/**
 * First-Sight Persistent On-Device Episodic Visual Memory ("Lite Spatial Memory").
 *
 * Designed for pure-RGB + interaction personalization WITHOUT requiring 3D SLAM or depth cameras:
 * 1. Persists compact visual episodes (320px JPEG thumbnail + scene tag + entities + summary + timestamp)
 *    locally on the phone via IndexedDB (survives app restarts; in-memory fallback for Node tests).
 * 2. Maintains Personal Entity Profiles (appearance reference thumbnail + last-seen scene +
 *    scene occurrence frequency map) so the assistant recognizes "your" belongings and learns
 *    where they usually appear over time.
 * 3. Supports Query-Time retrieval (<5ms on-device) for recall ("我水杯刚才放哪了"),
 *    before/after comparison, and offline fallback when PC camera frames are unavailable.
 */

const DB_NAME = 'first_sight_episodic_memory_v1';
const DB_VERSION = 1;
const STORE_EPISODES = 'episodes';
const STORE_ENTITIES = 'entities';

const KNOWN_SCENES = [
  '书桌', '客厅', '卧室', '厨房', '卫生间', '洗手间', '玄关', '门口', '鞋柜',
  '床头', '床边', '茶几', '餐桌', '阳台', '教室', '办公室', '工位', '走廊', '沙发', '柜子', '冰箱',
];

const KNOWN_ENTITIES = [
  '保温杯', '水杯', '杯子', '钥匙', '眼镜', '墨镜', '手机', '钱包', '降压药', '感冒药',
  '布洛芬', '阿莫西林', '药盒', '药瓶', '盲杖', '拐杖', '遥控器', '充电器', '充电宝',
  '耳机', '雨伞', '书包', '背包', '帽子', '电脑', '笔记本', '外套', '衣服', '身份证', '门禁卡',
];

export function getTimeSlotLabel(tsMs = Date.now()) {
  const h = new Date(tsMs).getHours();
  if (h >= 5 && h < 9) return '早晨';
  if (h >= 9 && h < 12) return '上午';
  if (h >= 12 && h < 14) return '中午';
  if (h >= 14 && h < 18) return '下午';
  if (h >= 18 && h < 23) return '晚上';
  return '深夜';
}

export function formatRelativeAge(tsMs, nowMs = Date.now()) {
  const diffSec = Math.max(1, Math.round((nowMs - tsMs) / 1000));
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}天前`;
}

export function splitEntityTerms(raw) {
  return String(raw || '')
    .split(/[、，,;/\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

const MATCH_STOPWORDS = /(?:请问|帮我|帮忙|麻烦|看看|看一下|看下|告诉我|说一下|一下|现在|这里|那里|这个|那个|这些|那些|我的|你的|有没有|是什么|有什么|在哪儿|在哪里|在哪|哪儿|哪些|什么|怎么样|是不是|可以|吗|呢|啊|吧|呀|的|了|着|过)/g;

function normalizeTextForMatch(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[\s，。！？、；：""''（）()【】\[\],.!?;:'"\-_]/g, '')
    .replace(MATCH_STOPWORDS, '');
}

function extractBigrams(normText) {
  const set = new Set();
  if (!normText) return set;
  if (normText.length === 1) {
    set.add(normText);
    return set;
  }
  for (let i = 0; i < normText.length - 1; i++) {
    set.add(normText.slice(i, i + 2));
  }
  return set;
}

/**
 * Compute deterministic [0..1] text similarity between a user utterance and one stored memory.
 * Combines atomic entity hits, scene tag hits, and stopword-stripped Chinese bigram recall.
 */
export function computeTextMemorySimilarity(query, episode) {
  const rawQ = String(query || '').trim().toLowerCase();
  const normQ = normalizeTextForMatch(rawQ);
  if (!normQ || normQ.length < 2) return { score: 0, reasons: [] };

  let bestScore = 0;
  const reasons = [];

  // 1. Atomic entity exact/substring hit (highest precision signal)
  const atomicEntities = [];
  for (const ent of episode.entities || []) {
    for (const part of splitEntityTerms(ent)) {
      atomicEntities.push(part.toLowerCase());
    }
  }
  for (const ent of new Set(atomicEntities)) {
    if (ent.length < 2) continue;
    if (rawQ.includes(ent) || normQ.includes(ent)) {
      const s = ent.length >= 3 ? 0.92 : 0.82;
      if (s > bestScore) bestScore = s;
      reasons.push(`entity:${ent}`);
    } else if (ent.length >= 3) {
      // Partial overlap on compound entity (e.g. query "小风扇" vs entity "白色小风扇")
      const entBigrams = extractBigrams(ent);
      const qBigrams = extractBigrams(normQ);
      let hits = 0;
      for (const bg of entBigrams) if (qBigrams.has(bg)) hits += 1;
      const ratio = entBigrams.size > 0 ? hits / Math.min(entBigrams.size, Math.max(1, qBigrams.size)) : 0;
      if (hits >= 2 && ratio >= 0.5) {
        const s = Math.min(0.88, 0.65 + ratio * 0.25);
        if (s > bestScore) bestScore = s;
        reasons.push(`entity_part:${ent}`);
      }
    }
  }

  // 2. Scene tag hit (e.g. "宿舍书桌旁" / "书桌")
  const scene = String(episode.sceneTag || '').trim().toLowerCase();
  if (scene.length >= 2) {
    if (rawQ.includes(scene) || normQ.includes(scene)) {
      bestScore = Math.max(bestScore, 0.85);
      reasons.push(`scene:${scene}`);
    } else {
      const scBigrams = extractBigrams(scene);
      const qBigrams = extractBigrams(normQ);
      let scHits = 0;
      for (const bg of scBigrams) if (qBigrams.has(bg)) scHits += 1;
      const scRatio = scBigrams.size > 0 ? scHits / scBigrams.size : 0;
      if (scHits >= 1 && scRatio >= 0.45 && normQ.length >= 3) {
        bestScore = Math.max(bestScore, Math.min(0.78, 0.55 + scRatio * 0.3));
        reasons.push(`scene_part:${scene}`);
      }
    }
  }

  // 3. Stopword-stripped bigram overlap against memory summary + scene
  const targetNorm = normalizeTextForMatch(`${episode.sceneTag || ''} ${(episode.entities || []).join(' ')} ${episode.summary || ''}`);
  const qBigrams = extractBigrams(normQ);
  const tBigrams = extractBigrams(targetNorm);
  if (qBigrams.size >= 2 && tBigrams.size >= 2) {
    let overlap = 0;
    for (const bg of qBigrams) {
      if (tBigrams.has(bg)) overlap += 1;
    }
    const queryCoverage = overlap / qBigrams.size;
    if (overlap >= 2 && queryCoverage >= 0.45) {
      const s = Math.min(0.84, 0.42 + queryCoverage * 0.45);
      if (s > bestScore) bestScore = s;
      reasons.push(`bigram:${overlap}/${qBigrams.size}`);
    }
  }

  return { score: Number(bestScore.toFixed(3)), reasons };
}

export function extractSceneAndEntities(text, customEntities = [], customScenes = []) {
  const src = String(text || '');
  const scenesPool = [...new Set([...customScenes, ...KNOWN_SCENES])].sort((a, b) => b.length - a.length);
  const entitiesPool = [...new Set([...customEntities, ...KNOWN_ENTITIES])].sort((a, b) => b.length - a.length);

  let sceneTag = '';
  for (const sc of scenesPool) {
    if (sc && src.includes(sc)) {
      sceneTag = sc;
      break;
    }
  }

  const foundEntities = [];
  for (const ent of entitiesPool) {
    if (!ent || !src.includes(ent)) continue;
    // Avoid adding shorter substring if longer compound already matched (e.g. 保温杯 vs 杯子)
    if (foundEntities.some((x) => x.includes(ent))) continue;
    foundEntities.push(ent);
    if (foundEntities.length >= 6) break;
  }

  return { sceneTag, entities: foundEntities };
}

/**
 * Downscale a base64 JPEG frame into a tiny ~20KB 320px JPEG thumbnail for persistent local storage.
 * Falls back cleanly in non-browser environments (Node tests).
 */
export async function compressFrameToThumbBase64(jpegBase64, maxWidth = 320, quality = 0.62) {
  if (!jpegBase64) return '';
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return jpegBase64;
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = img.width > maxWidth ? maxWidth / img.width : 1;
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        resolve(dataUrl.replace(/^data:image\/jpeg;base64,/, ''));
      } catch {
        resolve(jpegBase64);
      }
    };
    img.onerror = () => resolve(jpegBase64);
    img.src = `data:image/jpeg;base64,${jpegBase64}`;
  });
}

function openEpisodicDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (evt) => {
        const db = evt.target.result;
        if (!db.objectStoreNames.contains(STORE_EPISODES)) {
          db.createObjectStore(STORE_EPISODES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_ENTITIES)) {
          db.createObjectStore(STORE_ENTITIES, { keyPath: 'entityKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function idbPut(db, storeName, value) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function idbDelete(db, storeName, key) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function idbClear(db, storeName) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export class PersistentEpisodicMemory {
  constructor({ maxEpisodes = 120, dedupeWindowMs = 120_000 } = {}) {
    this.maxEpisodes = maxEpisodes;
    this.dedupeWindowMs = dedupeWindowMs;
    this.db = null;
    this.episodes = [];
    this.entities = new Map();
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    this.db = await openEpisodicDb();
    if (this.db) {
      const eps = await idbGetAll(this.db, STORE_EPISODES);
      const ents = await idbGetAll(this.db, STORE_ENTITIES);
      this.episodes = eps.sort((a, b) => b.timestamp - a.timestamp);
      this.entities = new Map(ents.map((e) => [e.entityKey, e]));
    }
    this.initialized = true;
  }

  customEntityNames() {
    return Array.from(this.entities.keys());
  }

  customSceneNames() {
    const set = new Set();
    for (const ep of this.episodes) {
      if (ep.sceneTag) set.add(ep.sceneTag);
    }
    return Array.from(set);
  }

  /**
   * Persist one visual-semantic episode & update entity-scene frequency profiles.
   */
  async recordEpisode({
    question = '',
    summary = '',
    frames = [],
    sceneTag = '',
    entities = [],
    pinned = false,
    source = 'ask',
    nowMs = Date.now(),
  }) {
    const combinedText = `${question} ${summary}`;
    const extracted = extractSceneAndEntities(
      combinedText,
      this.customEntityNames(),
      this.customSceneNames(),
    );

    const finalScene = String(sceneTag || extracted.sceneTag || '').trim();
    const finalEntities = [
      ...new Set([
        ...entities.map((e) => String(e || '').trim()).filter(Boolean),
        ...extracted.entities,
      ]),
    ].slice(0, 6);

    const primaryFrame =
      frames.find((f) => f.direction === 'front' && f.jpegBase64) ||
      frames.find((f) => f.jpegBase64) ||
      null;
    const fingerprint = frames.length
      ? frames.map((f) => `${f.direction}:${f.sha256 || f.id}`).join('|')
      : '';

    // Deduplicate identical recent unpinned snapshot
    const recentDup = !pinned && fingerprint
      ? this.episodes.find(
          (e) => !e.pinned && e.frameFingerprint === fingerprint && nowMs - e.timestamp <= this.dedupeWindowMs,
        )
      : null;

    const thumbBase64 = primaryFrame
      ? await compressFrameToThumbBase64(primaryFrame.jpegBase64)
      : '';

    let record;
    if (recentDup) {
      recentDup.timestamp = nowMs;
      recentDup.summary = summary || recentDup.summary;
      if (finalScene) recentDup.sceneTag = finalScene;
      recentDup.entities = [...new Set([...recentDup.entities, ...finalEntities])].slice(0, 6);
      if (thumbBase64) recentDup.thumbBase64 = thumbBase64;
      record = recentDup;
    } else {
      record = {
        id: `ep-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowMs,
        timeSlot: getTimeSlotLabel(nowMs),
        sceneTag: finalScene,
        entities: finalEntities,
        question: String(question || '').trim().slice(0, 100),
        summary: String(summary || '').trim().slice(0, 220),
        thumbBase64,
        direction: primaryFrame?.direction || 'front',
        frameFingerprint: fingerprint,
        pinned: Boolean(pinned),
        source,
      };
      this.episodes.unshift(record);
    }

    if (this.db) {
      await idbPut(this.db, STORE_EPISODES, record);
    }

    // Enforce bounded LRU capacity while protecting pinned items
    while (this.episodes.length > this.maxEpisodes) {
      let evictIdx = -1;
      for (let i = this.episodes.length - 1; i >= 0; i--) {
        if (!this.episodes[i].pinned) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx < 0) evictIdx = this.episodes.length - 1;
      const [evicted] = this.episodes.splice(evictIdx, 1);
      if (this.db && evicted) {
        await idbDelete(this.db, STORE_EPISODES, evicted.id);
      }
    }

    // Update Personal Entity Profiles (last-seen + scene frequency stats + visual reference)
    for (const ent of finalEntities) {
      const existing = this.entities.get(ent) || {
        entityKey: ent,
        displayName: ent,
        description: '',
        refThumbBase64: '',
        lastSeenScene: '',
        lastSeenSummary: '',
        lastSeenAt: 0,
        sceneCounts: {},
        totalSeen: 0,
      };
      existing.totalSeen += 1;
      existing.lastSeenAt = nowMs;
      if (finalScene) {
        existing.lastSeenScene = finalScene;
        existing.sceneCounts[finalScene] = (existing.sceneCounts[finalScene] || 0) + 1;
      }
      if (summary) existing.lastSeenSummary = summary.slice(0, 120);
      if (thumbBase64 && (pinned || !existing.refThumbBase64 || nowMs - existing.lastSeenAt > 3600_000)) {
        existing.refThumbBase64 = thumbBase64;
      }
      this.entities.set(ent, existing);
      if (this.db) {
        await idbPut(this.db, STORE_ENTITIES, existing);
      }
    }

    return record;
  }

  /**
   * Explicit user voice pin ("记住这是我的书桌", "记住我把钥匙放在玄关", "记住这是我的蓝色保温杯").
   */
  async pinMemory({ sceneTag = '', entityName = '', description = '', frames = [], nowMs = Date.now() }) {
    const cleanScene = String(sceneTag || '').trim().slice(0, 24);
    const cleanEntity = String(entityName || '').trim().slice(0, 48);
    const splitEntities = splitEntityTerms(cleanEntity);
    const summary =
      description ||
      (cleanEntity && cleanScene
        ? `用户标记：${cleanEntity}位于${cleanScene}`
        : cleanScene
          ? `用户标记熟悉场景：${cleanScene}`
          : `用户标记个人物品：${cleanEntity}`);

    const rec = await this.recordEpisode({
      question: summary,
      summary,
      frames,
      sceneTag: cleanScene,
      entities: splitEntities.length ? splitEntities : (cleanEntity ? [cleanEntity] : []),
      pinned: true,
      source: 'user_pin',
      nowMs,
    });

    if (cleanEntity && description && this.entities.has(cleanEntity)) {
      const prof = this.entities.get(cleanEntity);
      prof.description = description.slice(0, 80);
      if (rec.thumbBase64) prof.refThumbBase64 = rec.thumbBase64;
      this.entities.set(cleanEntity, prof);
      if (this.db) await idbPut(this.db, STORE_ENTITIES, prof);
    }

    return rec;
  }

  /**
   * Fast on-device Query-Time retrieval (<5ms).
   * Returns relevant episodes, matched entity profiles, compact prompt context,
   * and at most 1 reference thumbnail for VLM visual matching / change detection.
   */
  retrieveForQuery(query, { maxResults = 2, nowMs = Date.now() } = {}) {
    const q = String(query || '').trim();
    if (!q || (this.episodes.length === 0 && this.entities.size === 0)) {
      return { episodes: [], entityProfiles: [], contextText: '', refFrame: null };
    }

    const { sceneTag: qScene, entities: qEntities } = extractSceneAndEntities(
      q,
      this.customEntityNames(),
      this.customSceneNames(),
    );

    // Also match any custom entity name appearing directly in query
    const matchedProfiles = [];
    for (const prof of this.entities.values()) {
      if (q.includes(prof.entityKey) || qEntities.includes(prof.entityKey)) {
        matchedProfiles.push(prof);
      }
    }

    // Score episodes
    const scored = [];
    for (const ep of this.episodes) {
      let score = 0;
      for (const ent of ep.entities || []) {
        if (q.includes(ent) || qEntities.includes(ent)) score += 6;
      }
      if (qScene && ep.sceneTag === qScene) score += 4;
      if (ep.sceneTag && q.includes(ep.sceneTag)) score += 3;
      // Loose Chinese 2-char bigram match on summary/question
      if (score === 0 && q.length >= 2) {
        let overlap = 0;
        for (let i = 0; i < q.length - 1; i++) {
          const bg = q.slice(i, i + 2);
          if (/^[\u4e00-\u9fa5]{2}$/.test(bg) && (ep.summary.includes(bg) || ep.question.includes(bg))) {
            overlap += 1;
          }
        }
        if (overlap >= 2) score += Math.min(4, overlap);
      }
      // If user asks general temporal recall ("刚才/上次/少了什么"), allow most recent episodes
      if (score === 0 && /(?:刚才|刚刚|上次|之前|少了什么|多了什么|变化|放哪)/.test(q)) {
        score += 1.5;
      }
      if (score <= 0) continue;

      if (ep.pinned) score += 1.5;
      const ageHours = Math.max(0, (nowMs - ep.timestamp) / 3600_000);
      const recencyBoost = 2.0 / (1 + ageHours / 6);
      scored.push({ ep, score: score + recencyBoost });
    }

    scored.sort((a, b) => b.score - a.score);
    const topEpisodes = scored.slice(0, maxResults).map((s) => s.ep);

    const lines = [];
    for (const prof of matchedProfiles.slice(0, 2)) {
      const topScenes = Object.entries(prof.sceneCounts || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([sc, cnt]) => `${sc}(${cnt}次)`)
        .join('、');
      const lastAge = prof.lastSeenAt ? formatRelativeAge(prof.lastSeenAt, nowMs) : '未知时间';
      const freqPart = topScenes ? `；常见位置：${topScenes}` : '';
      const descPart = prof.description ? `（特征：${prof.description}）` : '';
      lines.push(
        `- 物品档案「${prof.displayName}」${descPart}：最后记录于${lastAge}${prof.lastSeenScene ? `在${prof.lastSeenScene}` : ''}（${prof.lastSeenSummary || '有视觉记录'}）${freqPart}`,
      );
    }

    for (const ep of topEpisodes) {
      const age = formatRelativeAge(ep.timestamp, nowMs);
      const sc = ep.sceneTag ? `[场景:${ep.sceneTag}] ` : '';
      const pin = ep.pinned ? '[已钉选] ' : '';
      lines.push(`- ${pin}${age}(${ep.timeSlot}) ${sc}${ep.summary}`);
    }

    // Choose at most 1 best reference thumbnail (entity appearance ref or top episode thumb)
    let refFrame = null;
    const profWithThumb = matchedProfiles.find((p) => p.refThumbBase64);
    if (profWithThumb) {
      refFrame = {
        label: `历史参考图（物品档案：${profWithThumb.displayName}，${formatRelativeAge(profWithThumb.lastSeenAt, nowMs)}）`,
        jpegBase64: profWithThumb.refThumbBase64,
      };
    } else {
      const epWithThumb = topEpisodes.find((e) => e.thumbBase64);
      if (epWithThumb) {
        refFrame = {
          label: `历史参考图（${formatRelativeAge(epWithThumb.timestamp, nowMs)}${epWithThumb.sceneTag ? ` · ${epWithThumb.sceneTag}` : ''}）`,
          jpegBase64: epWithThumb.thumbBase64,
        };
      }
    }

    return {
      episodes: topEpisodes,
      entityProfiles: matchedProfiles,
      contextText: lines.length ? `【手机本地持久化情景记忆（历史记录，非当前实时画面）】\n${lines.join('\n')}` : '',
      refFrame,
    };
  }

  /**
   * High-threshold pure-text automatic memory matching (<1ms on-device, zero extra API cost).
   * Automatically surfaces relevant explicitly-saved (pinned) memories even when the VLM
   * doesn't think to call `recall_memory`, while staying completely silent on unrelated chat.
   */
  matchAutoMemoryByText(query, { threshold = 0.62, maxResults = 2, onlyPinned = true, nowMs = Date.now() } = {}) {
    const q = String(query || '').trim();
    if (!q || this.episodes.length === 0) {
      return { matched: false, topScore: 0, episodes: [], contextText: '' };
    }

    const pool = onlyPinned ? this.episodes.filter((e) => e.pinned) : this.episodes;
    if (pool.length === 0) {
      return { matched: false, topScore: 0, episodes: [], contextText: '' };
    }

    const hits = [];
    for (const ep of pool) {
      const { score, reasons } = computeTextMemorySimilarity(q, ep);
      if (score >= threshold) {
        hits.push({ ep, score, reasons });
      }
    }

    if (hits.length === 0) {
      return { matched: false, topScore: 0, episodes: [], contextText: '' };
    }

    hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.ep.timestamp - a.ep.timestamp));
    const top = hits.slice(0, maxResults);
    const topScore = top[0].score;
    const lines = top.map(({ ep, score }) => {
      const age = formatRelativeAge(ep.timestamp, nowMs);
      const sc = ep.sceneTag ? `场景:${ep.sceneTag} | ` : '';
      return `- [${sc}${age} | 文本相似度 ${Math.round(score * 100)}%] ${ep.summary}`;
    });

    return {
      matched: true,
      topScore,
      episodes: top.map(({ ep, score, reasons }) => ({
        id: ep.id,
        sceneTag: ep.sceneTag,
        summary: ep.summary,
        score,
        reasons,
      })),
      contextText: [
        '【本地持久化记忆自动高相似度命中（历史记录，非当前实时画面）】',
        ...lines,
        '（提示：若此记忆与用户问题直接相关请自然利用并说明所属场景；如涉及当前实时状态或方位，请仍按需调用相机以实时画面核对，切勿把过期方位当作当前实时方位。）',
      ].join('\n'),
    };
  }

  /**
   * Direct offline spoken recall when PC/cloud is unavailable or user asks pure memory query.
   */
  formatDirectRecallSummary(query, nowMs = Date.now()) {
    const res = this.retrieveForQuery(query, { maxResults: 2, nowMs });
    if (res.entityProfiles.length > 0) {
      const p = res.entityProfiles[0];
      const age = formatRelativeAge(p.lastSeenAt, nowMs);
      const topScenes = Object.entries(p.sceneCounts || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([sc, cnt]) => `${sc}${cnt}次`)
        .join('、');
      return `按手机本地记忆，${p.displayName}最后一次记录在${age}${p.lastSeenScene ? `的${p.lastSeenScene}` : ''}，当时记录是：${p.lastSeenSummary || '有看到'}。${topScenes ? `平时最常出现在${topScenes}。` : ''}`;
    }
    if (res.episodes.length > 0) {
      const ep = res.episodes[0];
      const age = formatRelativeAge(ep.timestamp, nowMs);
      return `按手机本地记忆，${age}${ep.sceneTag ? `在${ep.sceneTag}` : ''}记录过：${ep.summary}`;
    }
    return '';
  }

  async deleteEpisode(id) {
    this.episodes = this.episodes.filter((e) => e.id !== id);
    if (this.db) await idbDelete(this.db, STORE_EPISODES, id);
  }

  async clearAll() {
    this.episodes = [];
    this.entities.clear();
    if (this.db) {
      await idbClear(this.db, STORE_EPISODES);
      await idbClear(this.db, STORE_ENTITIES);
    }
  }

  getStats() {
    return {
      episodeCount: this.episodes.length,
      pinnedCount: this.episodes.filter((e) => e.pinned).length,
      entityCount: this.entities.size,
      recentEpisodes: this.episodes.slice(0, 12),
      topEntities: Array.from(this.entities.values())
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
        .slice(0, 8),
    };
  }
}
