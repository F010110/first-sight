/**
 * First-Sight Persistent Local Agent Session Store (IndexedDB, pi-agent-core style).
 *
 * Replaces ephemeral in-memory dialogue with an append-only persistent session log on-device:
 * - Persists multi-turn user messages, assistant replies, skill/tool invocations,
 *   tool results, and compressed visual snapshots (320px JPEG) across app restarts.
 * - Keeps bounded active context window + rolling compaction summary so token usage stays
 *   fast and predictable even over days of continuous usage.
 * - Integrates seamlessly with PersistentEpisodicMemory (visual anchors & entity profiles)
 *   so recall/pinning and multi-turn conversation share one durable local persistence layer.
 */

const SESSION_DB_NAME = 'first_sight_persistent_session_v1';
const SESSION_DB_VERSION = 1;
const STORE_META = 'session_meta';
const STORE_ENTRIES = 'session_entries';
const ACTIVE_SESSION_ID = 'default-session';

function openSessionDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SESSION_DB_NAME, SESSION_DB_VERSION);
      req.onupgradeneeded = (evt) => {
        const db = evt.target.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          const store = db.createObjectStore(STORE_ENTRIES, { keyPath: 'id' });
          store.createIndex('by_session', 'sessionId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function idbGet(db, storeName, key) {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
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

export class PersistentSessionStore {
  constructor({ maxPersistedEntries = 160, activeWindowTurns = 8 } = {}) {
    this.maxPersistedEntries = maxPersistedEntries;
    this.activeWindowTurns = activeWindowTurns;
    this.db = null;
    this.meta = {
      id: ACTIVE_SESSION_ID,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      compactedSummary: '',
      compactedUpToSeq: 0,
      compactionCount: 0,
      totalTurns: 0,
      lastSpokenAnswer: '',
      lastSkillUsed: '',
    };
    this.entries = [];
    this.latestVisualSnapshot = null; // ephemeral full-res latest frame cache for fast reuse
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return;
    this.db = await openSessionDb();
    if (this.db) {
      const savedMeta = await idbGet(this.db, STORE_META, ACTIVE_SESSION_ID);
      if (savedMeta) {
        this.meta = { ...this.meta, ...savedMeta };
      } else {
        await idbPut(this.db, STORE_META, this.meta);
      }
      const all = await idbGetAll(this.db, STORE_ENTRIES);
      this.entries = all
        .filter((e) => e.sessionId === ACTIVE_SESSION_ID)
        .sort((a, b) => a.seq - b.seq);
    }
    this.initialized = true;
  }

  _nextSeq() {
    if (!this.entries.length) return 1;
    return (this.entries[this.entries.length - 1].seq || this.entries.length) + 1;
  }

  recordLiveSnapshot(frames, missingDirections = [], atMs = Date.now()) {
    if (!Array.isArray(frames) || !frames.length) return;
    this.latestVisualSnapshot = {
      atMs,
      frames: frames.map((f) => ({
        direction: f.direction,
        id: f.id,
        atMs: f.atMs || atMs,
        ageMs: f.ageMs || 0,
        sha256: f.sha256 || '',
        jpegBase64: f.jpegBase64,
        source: f.source || 'esp32',
      })),
      missingDirections: [...missingDirections],
    };
  }

  getLatestLiveSnapshot(maxAgeMs = 5 * 60_000, nowMs = Date.now()) {
    if (!this.latestVisualSnapshot) return null;
    if (nowMs - this.latestVisualSnapshot.atMs > maxAgeMs) return null;
    return this.latestVisualSnapshot;
  }

  /**
   * Append a structured entry to the persistent session ledger.
   * kind: 'user' | 'assistant' | 'skill_event'
   */
  async appendEntry({
    kind,
    text = '',
    skillsUsed = [],
    thumbBase64 = '',
    sceneTag = '',
    timestamp = Date.now(),
  }) {
    const entry = {
      id: `se-${timestamp}-${Math.random().toString(36).slice(2, 6)}`,
      sessionId: ACTIVE_SESSION_ID,
      seq: this._nextSeq(),
      kind,
      text: String(text || '').trim().slice(0, 600),
      skillsUsed: Array.isArray(skillsUsed) ? skillsUsed : [],
      thumbBase64: thumbBase64 || '',
      sceneTag: sceneTag || '',
      timestamp,
    };
    this.entries.push(entry);
    this.meta.updatedAt = timestamp;
    if (kind === 'user') {
      this.meta.totalTurns = (this.meta.totalTurns || 0) + 1;
    } else if (kind === 'assistant' && entry.text) {
      this.meta.lastSpokenAnswer = entry.text;
      if (entry.skillsUsed.length) {
        this.meta.lastSkillUsed = entry.skillsUsed[entry.skillsUsed.length - 1];
      }
    }

    if (this.db) {
      await idbPut(this.db, STORE_ENTRIES, entry);
      await idbPut(this.db, STORE_META, this.meta);
    }

    // Compact oldest entries into rolling summary when over limit
    if (this.entries.length > this.maxPersistedEntries) {
      await this._compactOldest(Math.floor(this.maxPersistedEntries * 0.25));
    }
    return entry;
  }

  async _compactOldest(count) {
    const removed = this.entries.splice(0, count);
    if (!removed.length) return;
    const snippets = [];
    for (const e of removed) {
      if (e.kind === 'user' || e.kind === 'assistant') {
        const prefix = e.kind === 'user' ? '用户' : '助手';
        snippets.push(`${prefix}:${e.text.slice(0, 40)}`);
      }
    }
    const merged = [this.meta.compactedSummary, snippets.slice(-8).join('；')]
      .filter(Boolean)
      .join(' | ');
    this.meta.compactedSummary = merged.slice(-600);
    const maxRemovedSeq = removed[removed.length - 1]?.seq || 0;
    if (maxRemovedSeq > (this.meta.compactedUpToSeq || 0)) {
      this.meta.compactedUpToSeq = maxRemovedSeq;
    }

    if (this.db) {
      for (const r of removed) {
        await idbDelete(this.db, STORE_ENTRIES, r.id);
      }
      await idbPut(this.db, STORE_META, this.meta);
    }
  }

  /**
   * Returns overflow dialogue entries (older than the active verbatim window and not yet compacted)
   * ready for asynchronous LLM semantic compaction.
   */
  getCompactionBatch({ minOverflowEntries = 8, maxBatchEntries = 16 } = {}) {
    const dialogue = this.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    const keepVerbatim = this.activeWindowTurns * 2;
    if (dialogue.length <= keepVerbatim) return null;

    const overflowAll = dialogue.slice(0, dialogue.length - keepVerbatim);
    const uncompacted = overflowAll.filter((e) => (e.seq || 0) > (this.meta.compactedUpToSeq || 0));
    if (uncompacted.length < minOverflowEntries) return null;

    const batch = uncompacted.slice(0, maxBatchEntries);
    return {
      prevSummary: this.meta.compactedSummary || '',
      entries: batch,
      targetSeq: batch[batch.length - 1].seq,
    };
  }

  /**
   * Commit LLM-distilled semantic summary into persistent IndexedDB metadata.
   */
  async applySemanticCompaction({ summary, targetSeq, nowMs = Date.now() }) {
    const clean = String(summary || '').trim().slice(0, 650);
    if (!clean) return false;
    this.meta.compactedSummary = clean;
    this.meta.compactedUpToSeq = Math.max(this.meta.compactedUpToSeq || 0, Number(targetSeq) || 0);
    this.meta.compactionCount = (this.meta.compactionCount || 0) + 1;
    this.meta.updatedAt = nowMs;
    if (this.db) {
      await idbPut(this.db, STORE_META, this.meta);
    }
    return true;
  }

  /**
   * Build persistent multi-turn OpenAI-compatible conversation history for the Agent loop.
   * Survives app restarts cleanly!
   */
  buildHistoryMessages(nowMs = Date.now()) {
    const msgs = [];
    if (this.meta.compactedSummary) {
      msgs.push({
        role: 'system',
        content: `【较早会话压缩摘要】${this.meta.compactedSummary}`,
      });
    }

    // Take the most recent N*2 dialogue entries (user + assistant pairs)
    const dialogue = this.entries.filter((e) => e.kind === 'user' || e.kind === 'assistant');
    const recent = dialogue.slice(-(this.activeWindowTurns * 2));
    for (const e of recent) {
      const diffSec = Math.max(1, Math.round((nowMs - e.timestamp) / 1000));
      const ageLabel =
        diffSec < 60
          ? `${diffSec}秒前`
          : diffSec < 3600
            ? `${Math.round(diffSec / 60)}分钟前`
            : `${Math.round(diffSec / 3600)}小时前`;
      if (e.kind === 'user') {
        msgs.push({ role: 'user', content: `[${ageLabel}] ${e.text}` });
      } else {
        const skillNote = e.skillsUsed?.length ? `[已用技能:${e.skillsUsed.join(',')}] ` : '';
        msgs.push({ role: 'assistant', content: `${skillNote}${e.text}` });
      }
    }
    return msgs;
  }

  getLastSpokenAnswer() {
    return this.meta.lastSpokenAnswer || '';
  }

  getLastSkillUsed() {
    return this.meta.lastSkillUsed || 'general';
  }

  getStats() {
    return {
      totalTurns: this.meta.totalTurns || 0,
      entryCount: this.entries.length,
      hasCompactedSummary: Boolean(this.meta.compactedSummary),
      compactedSummary: this.meta.compactedSummary || '',
      compactionCount: this.meta.compactionCount || 0,
      compactedUpToSeq: this.meta.compactedUpToSeq || 0,
      updatedAt: this.meta.updatedAt,
      recentEntries: this.entries.slice(-14).reverse(),
    };
  }

  async resetSession() {
    this.entries = [];
    this.latestVisualSnapshot = null;
    this.meta = {
      id: ACTIVE_SESSION_ID,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      compactedSummary: '',
      compactedUpToSeq: 0,
      compactionCount: 0,
      totalTurns: 0,
      lastSpokenAnswer: '',
      lastSkillUsed: '',
    };
    if (this.db) {
      await idbClear(this.db, STORE_ENTRIES);
      await idbPut(this.db, STORE_META, this.meta);
    }
  }
}
