import { randomUUID } from 'node:crypto';
import type {
  DepthFrameMeta,
  ImuSample,
  Pose6DoF,
  SpatialObservationPacket,
  SpatialStatusSnapshot,
} from './types.js';

function isFiniteTuple3(v: unknown): v is [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

function isFiniteTuple4(v: unknown): v is [number, number, number, number] {
  return Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/**
 * Reserved hardware ingress hub for future RGB-D + IMU + 6DoF SLAM/VIO streams.
 * Keeps the depth/pose contract live and testable without coupling to main VLM Q&A yet.
 */
export class SpatialHub {
  private latestPacket: SpatialObservationPacket | null = null;
  private packetsReceived = 0;
  private readonly freshnessMs: number;

  constructor(freshnessMs = 15_000) {
    this.freshnessMs = freshnessMs;
  }

  ingest(raw: Record<string, unknown>, nowMs = Date.now()): SpatialObservationPacket {
    const sensorName =
      typeof raw.sensorName === 'string' && raw.sensorName.trim()
        ? raw.sensorName.trim().slice(0, 80)
        : 'unknown-depth-sensor';

    let depth: DepthFrameMeta | undefined;
    if (raw.depth && typeof raw.depth === 'object' && !Array.isArray(raw.depth)) {
      const d = raw.depth as Record<string, unknown>;
      const width = Number(d.width);
      const height = Number(d.height);
      const encoding = d.encoding === 'float32_m' ? 'float32_m' : 'uint16_mm';
      if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
        throw new Error('depth.width 和 depth.height 必须是正整数');
      }
      depth = {
        width,
        height,
        encoding,
        depthScale: typeof d.depthScale === 'number' && d.depthScale > 0 ? d.depthScale : 0.001,
        atMs: typeof d.atMs === 'number' && Number.isFinite(d.atMs) ? d.atMs : nowMs,
        ...(typeof d.sha256 === 'string' ? { sha256: d.sha256.slice(0, 128) } : {}),
      };
    }

    let pose: Pose6DoF | undefined;
    if (raw.pose && typeof raw.pose === 'object' && !Array.isArray(raw.pose)) {
      const p = raw.pose as Record<string, unknown>;
      if (!isFiniteTuple3(p.xyz) || !isFiniteTuple4(p.quatWxyz)) {
        throw new Error('pose 需要长度为 3 的 xyz 与长度为 4 的 quatWxyz 数值数组');
      }
      const validSources = ['slam', 'vio', 'visual_reloc', 'manual_place'] as const;
      const source = validSources.includes(p.source as (typeof validSources)[number])
        ? (p.source as Pose6DoF['source'])
        : 'vio';
      pose = {
        xyz: p.xyz,
        quatWxyz: p.quatWxyz,
        source,
        confidence:
          typeof p.confidence === 'number' && Number.isFinite(p.confidence)
            ? Math.min(1, Math.max(0, p.confidence))
            : 0.5,
        atMs: typeof p.atMs === 'number' && Number.isFinite(p.atMs) ? p.atMs : nowMs,
      };
    }

    let imu: ImuSample | undefined;
    if (raw.imu && typeof raw.imu === 'object' && !Array.isArray(raw.imu)) {
      const m = raw.imu as Record<string, unknown>;
      if (!isFiniteTuple3(m.accelMps2) || !isFiniteTuple3(m.gyroRadps)) {
        throw new Error('imu 需要长度为 3 的 accelMps2 与 gyroRadps 数值数组');
      }
      imu = {
        accelMps2: m.accelMps2,
        gyroRadps: m.gyroRadps,
        ...(isFiniteTuple3(m.gravityVec) ? { gravityVec: m.gravityVec } : {}),
        atMs: typeof m.atMs === 'number' && Number.isFinite(m.atMs) ? m.atMs : nowMs,
      };
    }

    const packet: SpatialObservationPacket = {
      packetId: typeof raw.packetId === 'string' && raw.packetId.trim() ? raw.packetId.trim() : randomUUID(),
      atMs: typeof raw.atMs === 'number' && Number.isFinite(raw.atMs) ? raw.atMs : nowMs,
      sensorName,
      ...(depth ? { depth } : {}),
      ...(pose ? { pose } : {}),
      ...(imu ? { imu } : {}),
      ...(typeof raw.placeHint === 'string' && raw.placeHint.trim()
        ? { placeHint: raw.placeHint.trim().slice(0, 80) }
        : {}),
    };

    this.latestPacket = packet;
    this.packetsReceived += 1;
    return structuredClone(packet);
  }

  status(nowMs = Date.now()): SpatialStatusSnapshot {
    const p = this.latestPacket;
    const live = Boolean(p && nowMs - p.atMs <= this.freshnessMs);
    return {
      connected: live,
      mode: live && p?.depth ? 'rgbd_live' : 'rgb_only_placeholder',
      packetsReceived: this.packetsReceived,
      lastPacketAtMs: p?.atMs ?? null,
      sensorName: p?.sensorName ?? null,
      hasDepth: Boolean(p?.depth),
      hasPose: Boolean(p?.pose),
      hasImu: Boolean(p?.imu),
      latestPose: p?.pose ? structuredClone(p.pose) : null,
      latestPlaceHint: p?.placeHint ?? null,
    };
  }
}
