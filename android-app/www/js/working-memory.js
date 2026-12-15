/**
 * Bounded Short-Term RGB Working Memory (inspired by First-Sight historical short-term context).
 * Keeps the last N dialogue turns and at most 2 deduplicated RGB snapshot batches with
 * explicit age annotations so multi-turn follow-up questions ("怎么吃？", "左边那个呢？")
 * work smoothly without blowing up token count or confusing past frames with live frames.
 */

export class BoundedWorkingMemory {
  constructor({ maxTurns = 4, maxVisualSnapshots = 2, snapshotTtlMs = 5 * 60_000 } = {}) {
    this.maxTurns = maxTurns;
    this.maxVisualSnapshots = maxVisualSnapshots;
    this.snapshotTtlMs = snapshotTtlMs;
    this.turns = [];
    this.visualSnapshots = [];
    this.lastSpokenAnswer = '';
  }

  recordVisualSnapshot(frames, missingDirections = [], atMs = Date.now()) {
    if (!Array.isArray(frames) || frames.length === 0) return null;
    const fingerprint = frames.map((f) => `${f.direction}:${f.sha256 || f.id}`).join('|');
    const last = this.visualSnapshots[this.visualSnapshots.length - 1];
    if (last && last.fingerprint === fingerprint) {
      last.atMs = atMs;
      return last;
    }
    const snap = {
      id: `snap-${atMs}`,
      fingerprint,
      atMs,
      // Store compact frame refs (front/left/right)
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
    this.visualSnapshots.push(snap);
    if (this.visualSnapshots.length > this.maxVisualSnapshots) {
      this.visualSnapshots.splice(0, this.visualSnapshots.length - this.maxVisualSnapshots);
    }
    return snap;
  }

  recordTurn({ skillId, question, answer, hadFreshFrames = false, atMs = Date.now() }) {
    const q = String(question || '').trim();
    const a = String(answer || '').trim();
    if (!q || !a) return;
    this.lastSpokenAnswer = a;
    this.turns.push({ skillId, question: q, answer: a, hadFreshFrames, atMs });
    if (this.turns.length > this.maxTurns) {
      this.turns.splice(0, this.turns.length - this.maxTurns);
    }
  }

  getLatestSnapshot(nowMs = Date.now()) {
    this._pruneExpired(nowMs);
    return this.visualSnapshots.length ? this.visualSnapshots[this.visualSnapshots.length - 1] : null;
  }

  getRecentHistoryMessages(nowMs = Date.now()) {
    this._pruneExpired(nowMs);
    const msgs = [];
    for (const t of this.turns) {
      const secAgo = Math.max(1, Math.round((nowMs - t.atMs) / 1000));
      msgs.push({ role: 'user', content: `[${secAgo}秒前用户问] ${t.question}` });
      msgs.push({ role: 'assistant', content: t.answer });
    }
    return msgs;
  }

  /**
   * Returns previous RGB snapshot (distinct from current live frames) for comparison/follow-up.
   */
  getPreviousDistinctSnapshot(currentFrames, nowMs = Date.now()) {
    this._pruneExpired(nowMs);
    if (!this.visualSnapshots.length) return null;
    const curFp = Array.isArray(currentFrames)
      ? currentFrames.map((f) => `${f.direction}:${f.sha256 || f.id}`).join('|')
      : '';
    for (let i = this.visualSnapshots.length - 1; i >= 0; i--) {
      if (this.visualSnapshots[i].fingerprint !== curFp) {
        return this.visualSnapshots[i];
      }
    }
    return null;
  }

  _pruneExpired(nowMs) {
    this.visualSnapshots = this.visualSnapshots.filter((s) => nowMs - s.atMs <= this.snapshotTtlMs);
    this.turns = this.turns.filter((t) => nowMs - t.atMs <= this.snapshotTtlMs * 2);
  }

  summaryCount() {
    return {
      turns: this.turns.length,
      snapshots: this.visualSnapshots.length,
    };
  }

  clear() {
    this.turns = [];
    this.visualSnapshots = [];
    this.lastSpokenAnswer = '';
  }
}
