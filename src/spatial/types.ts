import type { CameraDirection } from '../types.js';

export type DepthEncoding = 'uint16_mm' | 'float32_m';

export interface CameraIntrinsics {
  fx: number;
  fy: number;
  cx: number;
  cy: number;
}

export interface DepthFrameMeta {
  width: number;
  height: number;
  encoding: DepthEncoding;
  depthScale: number;
  intrinsics?: CameraIntrinsics;
  atMs: number;
  sha256?: string;
  /** Optional base64 depth payload; omitted when only metadata is streamed. */
  payloadBase64?: string;
}

export type PoseSource = 'slam' | 'vio' | 'visual_reloc' | 'manual_place';

export interface Pose6DoF {
  xyz: [number, number, number];
  quatWxyz: [number, number, number, number];
  source: PoseSource;
  confidence: number;
  atMs: number;
}

export interface ImuSample {
  accelMps2: [number, number, number];
  gyroRadps: [number, number, number];
  gravityVec?: [number, number, number];
  atMs: number;
}

export interface SpatialObservationPacket {
  packetId: string;
  atMs: number;
  sensorName: string;
  frameIds?: Partial<Record<CameraDirection, string>>;
  depth?: DepthFrameMeta;
  pose?: Pose6DoF;
  imu?: ImuSample;
  placeHint?: string;
}

export interface SpatialStatusSnapshot {
  connected: boolean;
  mode: 'rgb_only_placeholder' | 'rgbd_live';
  packetsReceived: number;
  lastPacketAtMs: number | null;
  sensorName: string | null;
  hasDepth: boolean;
  hasPose: boolean;
  hasImu: boolean;
  latestPose: Pose6DoF | null;
  latestPlaceHint: string | null;
}
