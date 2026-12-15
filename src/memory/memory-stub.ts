import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type ObservationTriState = 'PRESENT' | 'ABSENT_VERIFIED' | 'NOT_OBSERVED';
export type TimeSlot = 'morning' | 'midday' | 'afternoon' | 'evening';

export interface PlaceNode {
  id: string;
  label: string;
  room: string;
  centerXyz?: [number, number, number];
  updatedAtMs: number;
}

export interface MemoryObservation {
  id: string;
  entity: string;
  placeId: string;
  state: ObservationTriState;
  visibilityScore: number;
  timeSlot: TimeSlot;
  isWeekend: boolean;
  note: string;
  source: 'manual' | 'vision' | 'voice_correction';
  atMs: number;
}

export interface EntityPlaceScore {
  placeId: string;
  placeLabel: string;
  probability: number;
  presentCount: number;
  absentCount: number;
  lastPresentAtMs: number | null;
  lastAbsentAtMs: number | null;
  driftSuspected: boolean;
}

export interface EntityBeliefResult {
  entity: string;
  timeSlot: TimeSlot;
  candidates: EntityPlaceScore[];
  userRulePlaceId: string | null;
  summaryText: string;
}

interface PersistedMemoryState {
  version: 1;
  /** Preview stub: decoupled from main VLM pipeline until explicitly enabled. */
  integratedIntoMainQa: false;
  places: PlaceNode[];
  observations: MemoryObservation[];
  userRules: Record<string, { placeId: string; note: string; updatedAtMs: number }>;
}

export function classifyTimeSlot(atMs = Date.now()): { timeSlot: TimeSlot; isWeekend: boolean } {
  const d = new Date(atMs);
  const h = d.getHours();
  const day = d.getDay();
  const timeSlot: TimeSlot =
    h >= 5 && h < 11 ? 'morning' : h >= 11 && h < 14 ? 'midday' : h >= 14 && h < 18 ? 'afternoon' : 'evening';
  return { timeSlot, isWeekend: day === 0 || day === 6 };
}

/**
 * Partial spatial memory & online-learning preview store.
 * Persists places, tri-state observations (PRESENT / ABSENT_VERIFIED / NOT_OBSERVED),
 * user verbal rules, and lightweight opportunity-calibrated belief scoring with absence decay.
 * Intentionally decoupled from the main VLM Q&A path for now.
 */
export class MemoryStubStore {
  private readonly filePath: string;
  private state: PersistedMemoryState = {
    version: 1,
    integratedIntoMainQa: false,
    places: [],
    observations: [],
    userRules: {},
  };

  constructor(dataRoot: string) {
    this.filePath = join(dataRoot, 'memory', 'memory-stub.json');
  }

  async init(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedMemoryState>;
      if (parsed && parsed.version === 1) {
        this.state = {
          version: 1,
          integratedIntoMainQa: false,
          places: Array.isArray(parsed.places) ? parsed.places : [],
          observations: Array.isArray(parsed.observations) ? parsed.observations : [],
          userRules: parsed.userRules && typeof parsed.userRules === 'object' ? parsed.userRules : {},
        };
      }
    } catch {
      await this.save();
    }
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  async upsertPlace(input: {
    id?: string;
    label: string;
    room?: string;
    centerXyz?: [number, number, number];
  }): Promise<PlaceNode> {
    const label = input.label.trim().slice(0, 60);
    if (!label) throw new Error('地点名称不能为空');
    const id =
      (input.id?.trim() || label.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/gi, '_')).slice(0, 60) ||
      randomUUID().slice(0, 8);
    const room = (input.room?.trim() || label).slice(0, 40);
    const node: PlaceNode = {
      id,
      label,
      room,
      ...(input.centerXyz ? { centerXyz: input.centerXyz } : {}),
      updatedAtMs: Date.now(),
    };
    const idx = this.state.places.findIndex((p) => p.id === id);
    if (idx >= 0) this.state.places[idx] = node;
    else this.state.places.push(node);
    await this.save();
    return structuredClone(node);
  }

  async recordObservation(input: {
    entity: string;
    placeId: string;
    state: ObservationTriState;
    visibilityScore?: number;
    note?: string;
    source?: MemoryObservation['source'];
    atMs?: number;
  }): Promise<MemoryObservation> {
    const entity = input.entity.trim().toLowerCase().slice(0, 60);
    const placeId = input.placeId.trim().slice(0, 60);
    if (!entity || !placeId) throw new Error('entity 与 placeId 不能为空');
    if (!['PRESENT', 'ABSENT_VERIFIED', 'NOT_OBSERVED'].includes(input.state)) {
      throw new Error('state 必须是 PRESENT / ABSENT_VERIFIED / NOT_OBSERVED');
    }

    if (!this.state.places.some((p) => p.id === placeId)) {
      await this.upsertPlace({ id: placeId, label: placeId });
    }

    const atMs = typeof input.atMs === 'number' && Number.isFinite(input.atMs) ? input.atMs : Date.now();
    const { timeSlot, isWeekend } = classifyTimeSlot(atMs);
    const obs: MemoryObservation = {
      id: randomUUID(),
      entity,
      placeId,
      state: input.state,
      visibilityScore:
        typeof input.visibilityScore === 'number' && Number.isFinite(input.visibilityScore)
          ? Math.min(1, Math.max(0, input.visibilityScore))
          : 0.9,
      timeSlot,
      isWeekend,
      note: (input.note ?? '').trim().slice(0, 120),
      source: input.source ?? 'manual',
      atMs,
    };

    this.state.observations.push(obs);
    if (this.state.observations.length > 500) {
      this.state.observations.splice(0, this.state.observations.length - 500);
    }
    if (obs.source === 'voice_correction' && obs.state === 'PRESENT') {
      this.state.userRules[entity] = { placeId, note: obs.note, updatedAtMs: atMs };
    }
    await this.save();
    return structuredClone(obs);
  }

  queryEntityBelief(rawEntity: string, nowMs = Date.now()): EntityBeliefResult {
    const entity = rawEntity.trim().toLowerCase();
    const { timeSlot } = classifyTimeSlot(nowMs);
    const relevant = this.state.observations.filter((o) => o.entity === entity);
    const rule = this.state.userRules[entity] ?? null;

    const placeLabels = new Map(this.state.places.map((p) => [p.id, p.label]));
    const placeIds = new Set<string>(relevant.map((o) => o.placeId));
    if (rule) placeIds.add(rule.placeId);

    const rawScores: Array<{
      placeId: string;
      score: number;
      presentCount: number;
      absentCount: number;
      lastPresentAtMs: number | null;
      lastAbsentAtMs: number | null;
      driftSuspected: boolean;
    }> = [];

    for (const placeId of placeIds) {
      const list = relevant.filter((o) => o.placeId === placeId).sort((a, b) => a.atMs - b.atMs);
      let posWeight = 0;
      let negWeight = 0;
      let presentCount = 0;
      let absentCount = 0;
      let lastPresentAtMs: number | null = null;
      let lastAbsentAtMs: number | null = null;
      let trailingAbsences = 0;

      for (const item of list) {
        const slotMult = item.timeSlot === timeSlot ? 1.0 : 0.35;
        const ageHours = Math.max(0, (nowMs - item.atMs) / 3_600_000);
        const recency = Math.exp(-ageHours / 96);
        if (item.state === 'PRESENT') {
          presentCount += 1;
          lastPresentAtMs = item.atMs;
          posWeight += slotMult * recency * Math.max(0.2, item.visibilityScore);
          trailingAbsences = 0;
        } else if (item.state === 'ABSENT_VERIFIED') {
          absentCount += 1;
          lastAbsentAtMs = item.atMs;
          negWeight += slotMult * recency * Math.max(0.2, item.visibilityScore);
          trailingAbsences += 1;
        }
      }

      const driftSuspected = presentCount > 0 && trailingAbsences >= 2;
      const driftDecay = driftSuspected ? 0.35 : 1.0;
      const ruleBoost = rule && rule.placeId === placeId ? 1.2 : 0;
      // Symmetric optimistic Beta(0.75, 0.75) opportunity-calibrated rate
      const rate = ((0.75 + posWeight + ruleBoost) / (1.5 + posWeight + ruleBoost + 1.15 * negWeight)) * driftDecay;
      rawScores.push({
        placeId,
        score: Math.pow(Math.max(0.01, rate), 2),
        presentCount,
        absentCount,
        lastPresentAtMs,
        lastAbsentAtMs,
        driftSuspected,
      });
    }

    const total = rawScores.reduce((acc, s) => acc + s.score, 0) || 1;
    const candidates: EntityPlaceScore[] = rawScores
      .map((s) => ({
        placeId: s.placeId,
        placeLabel: placeLabels.get(s.placeId) ?? s.placeId,
        probability: Number((s.score / total).toFixed(3)),
        presentCount: s.presentCount,
        absentCount: s.absentCount,
        lastPresentAtMs: s.lastPresentAtMs,
        lastAbsentAtMs: s.lastAbsentAtMs,
        driftSuspected: s.driftSuspected,
      }))
      .sort((a, b) => b.probability - a.probability);

    const top = candidates[0];
    const summaryText = !top
      ? `暂无关于「${entity}」的历史空间记录。`
      : top.driftSuspected
        ? `历史记录显示「${entity}」常在${top.placeLabel}，但近期已多次确认不在那里，建议重新查看。`
        : `根据已有记录，「${entity}」最可能在${top.placeLabel}（估计概率 ${Math.round(top.probability * 100)}%）。`;

    return {
      entity,
      timeSlot,
      candidates,
      userRulePlaceId: rule?.placeId ?? null,
      summaryText,
    };
  }

  getSummary() {
    const entities = Array.from(new Set(this.state.observations.map((o) => o.entity))).sort();
    return {
      integratedIntoMainQa: this.state.integratedIntoMainQa,
      placeCount: this.state.places.length,
      observationCount: this.state.observations.length,
      trackedEntities: entities,
      places: structuredClone(this.state.places),
      recentObservations: structuredClone(this.state.observations.slice(-15).reverse()),
      userRules: structuredClone(this.state.userRules),
    };
  }

  async clear(): Promise<void> {
    this.state.places = [];
    this.state.observations = [];
    this.state.userRules = {};
    await this.save();
  }
}
