/**
 * Partial, standalone Spatial Memory & Online Learning preview module on-device.
 * Intentionally decoupled from the main Q&A loop so core interaction remains ultra-fast.
 */

const STORAGE_KEY = 'fs_memory_preview_v1';

function getTimeSlot(atMs = Date.now()) {
  const h = new Date(atMs).getHours();
  if (h >= 5 && h < 11) return 'morning';
  if (h >= 11 && h < 14) return 'midday';
  if (h >= 14 && h < 18) return 'afternoon';
  return 'evening';
}

export class LocalMemoryPreview {
  constructor() {
    this.observations = this._load();
  }

  _load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  }

  _save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.observations.slice(-200)));
    } catch {}
  }

  addObservation({ entity, place, state }) {
    const e = String(entity || '').trim().toLowerCase();
    const p = String(place || '').trim();
    if (!e || !p) throw new Error('请填写物品和地点');
    const now = Date.now();
    const item = {
      id: `${now}-${Math.random().toString(36).slice(2, 7)}`,
      entity: e,
      place: p,
      state,
      timeSlot: getTimeSlot(now),
      atMs: now,
    };
    this.observations.push(item);
    this._save();
    return item;
  }

  queryBelief(rawEntity) {
    const entity = String(rawEntity || '').trim().toLowerCase();
    const slot = getTimeSlot();
    const rel = this.observations.filter((o) => o.entity === entity);
    if (!rel.length) {
      return { entity, candidates: [], summaryText: `暂无关于「${entity}」的本地空间记录。` };
    }

    const places = Array.from(new Set(rel.map((o) => o.place)));
    const scored = places.map((place) => {
      const list = rel.filter((o) => o.place === place).sort((a, b) => a.atMs - b.atMs);
      let pos = 0;
      let neg = 0;
      let trailingAbs = 0;
      for (const it of list) {
        const w = it.timeSlot === slot ? 1.0 : 0.4;
        if (it.state === 'PRESENT') {
          pos += w;
          trailingAbs = 0;
        } else if (it.state === 'ABSENT_VERIFIED') {
          neg += w;
          trailingAbs += 1;
        }
      }
      const drift = pos > 0 && trailingAbs >= 2;
      const rate = ((0.75 + pos) / (1.5 + pos + 1.15 * neg)) * (drift ? 0.35 : 1.0);
      return { place, raw: rate * rate, drift, pos, neg };
    });

    const total = scored.reduce((a, b) => a + b.raw, 0) || 1;
    const candidates = scored
      .map((s) => ({ ...s, probability: Math.round((s.raw / total) * 100) }))
      .sort((a, b) => b.probability - a.probability);

    const top = candidates[0];
    const summaryText = top.drift
      ? `「${entity}」历史常在 ${top.place}，但近期已连续确认不在，疑似位置漂移。`
      : `在线学习估计：「${entity}」最可能在 ${top.place}（约 ${top.probability}%）` +
        (candidates[1] ? `，其次 ${candidates[1].place}（约 ${candidates[1].probability}%）。` : '。');

    return { entity, candidates, summaryText };
  }

  recent(limit = 12) {
    return this.observations.slice(-limit).reverse();
  }

  clear() {
    this.observations = [];
    this._save();
  }
}
