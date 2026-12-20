/**
 * PC Bridge 3-State Anti-Flap Health Monitor.
 * Cleanly distinguishes:
 * - ONLINE_LIVE: PC reachable AND >=1 camera has fresh frames
 * - PC_CONNECTED_NO_IMAGE: PC reachable (HTTP 200), but cameras haven't delivered fresh frames
 * - PC_DISCONNECTED: Phone cannot reach PC bridge
 *
 * Uses asymmetric hysteresis (slow fault trigger, fast 1-hit recovery) + 90s voice alert cooldown
 * so momentary ESP32 packet drops or mDNS reconnects never spam false alarms.
 */

export const BRIDGE_STATES = {
  UNKNOWN: 'UNKNOWN',
  ONLINE_LIVE: 'ONLINE_LIVE',
  PC_CONNECTED_NO_IMAGE: 'PC_CONNECTED_NO_IMAGE',
  PC_DISCONNECTED: 'PC_DISCONNECTED',
};

export class BridgeHealthMonitor {
  constructor({
    noImageThreshold = 4, // ~24s at 6s interval before declaring PC connected but no image
    disconnectThreshold = 3, // ~18s at 6s interval before declaring PC disconnected
    staleFrameMs = 25_000, // frames older than 25s count as no-fresh-image
    voiceCooldownMs = 90_000, // never repeat same degraded voice notice within 90s
  } = {}) {
    this.noImageThreshold = noImageThreshold;
    this.disconnectThreshold = disconnectThreshold;
    this.staleFrameMs = staleFrameMs;
    this.voiceCooldownMs = voiceCooldownMs;

    this.state = BRIDGE_STATES.UNKNOWN;
    this.consecutiveNoImage = 0;
    this.consecutiveDisconnect = 0;
    this.onlineCameraCount = 0;
    this.totalCameraCount = 3;
    this.lastLiveFrameAt = 0;
    this.lastPcReachableAt = 0;
    this.lastVoiceAtByState = {};
  }

  reset() {
    this.state = BRIDGE_STATES.UNKNOWN;
    this.consecutiveNoImage = 0;
    this.consecutiveDisconnect = 0;
    this.onlineCameraCount = 0;
  }

  /**
   * Evaluate one probe result or frame-fetch outcome.
   * @param {object} sample
   * @param {boolean} sample.pcReachable - true if PC responded with HTTP 200/304
   * @param {number} [sample.freshCameraCount=0] - count of cameras with fresh frames (age <= staleFrameMs)
   * @param {number} [sample.totalCameras=3]
   * @param {number} [sample.nowMs=Date.now()]
   * @returns {{ state: string, changed: boolean, prevState: string, voiceNotice: string|null, statusPill: { level: string, label: string } }}
   */
  recordSample({ pcReachable, freshCameraCount = 0, totalCameras = 3, nowMs = Date.now() }) {
    const prevState = this.state;
    this.totalCameraCount = totalCameras || 3;

    if (pcReachable) {
      this.lastPcReachableAt = nowMs;
      this.consecutiveDisconnect = 0;
      if (freshCameraCount > 0) {
        // Fast recovery on a single fresh frame!
        this.consecutiveNoImage = 0;
        this.onlineCameraCount = freshCameraCount;
        this.lastLiveFrameAt = nowMs;
        this.state = BRIDGE_STATES.ONLINE_LIVE;
      } else {
        this.onlineCameraCount = 0;
        this.consecutiveNoImage += 1;
        if (this.consecutiveNoImage >= this.noImageThreshold) {
          this.state = BRIDGE_STATES.PC_CONNECTED_NO_IMAGE;
        } else if (this.state === BRIDGE_STATES.PC_DISCONNECTED) {
          // PC just came back online even though cameras are still warming up
          this.state = BRIDGE_STATES.PC_CONNECTED_NO_IMAGE;
        }
      }
    } else {
      this.onlineCameraCount = 0;
      this.consecutiveDisconnect += 1;
      if (this.consecutiveDisconnect >= this.disconnectThreshold) {
        this.state = BRIDGE_STATES.PC_DISCONNECTED;
      }
    }

    const changed = this.state !== prevState;
    let voiceNotice = null;

    if (changed && this.state !== BRIDGE_STATES.UNKNOWN) {
      const lastSpoken = this.lastVoiceAtByState[this.state];
      const canSpeak = lastSpoken === undefined || nowMs - lastSpoken >= this.voiceCooldownMs;
      if (this.state === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE && canSpeak) {
        voiceNotice = '已连接电脑，但暂未收到摄像头画面，仍可正常语音对话或查询记忆';
        this.lastVoiceAtByState[this.state] = nowMs;
      } else if (this.state === BRIDGE_STATES.PC_DISCONNECTED && canSpeak) {
        voiceNotice = '当前未连接到电脑，已切换为独立运行模式，仍可语音对话、查记忆或用手机拍照';
        this.lastVoiceAtByState[this.state] = nowMs;
      } else if (
        this.state === BRIDGE_STATES.ONLINE_LIVE &&
        (prevState === BRIDGE_STATES.PC_CONNECTED_NO_IMAGE || prevState === BRIDGE_STATES.PC_DISCONNECTED) &&
        canSpeak
      ) {
        voiceNotice = `电脑三摄画面已恢复，当前在线${this.onlineCameraCount}路`;
        this.lastVoiceAtByState[this.state] = nowMs;
      }
    }

    return {
      state: this.state,
      changed,
      prevState,
      voiceNotice,
      statusPill: this.getStatusPill(),
    };
  }

  getStatusPill() {
    switch (this.state) {
      case BRIDGE_STATES.ONLINE_LIVE:
        return { level: '', label: `电脑三摄在线 (${this.onlineCameraCount}/${this.totalCameraCount})` };
      case BRIDGE_STATES.PC_CONNECTED_NO_IMAGE:
        return { level: 'warn', label: '电脑已连 · 暂未收到画面' };
      case BRIDGE_STATES.PC_DISCONNECTED:
        return { level: 'err', label: '未连电脑 · 独立运行' };
      default:
        return { level: '', label: '连接电脑三摄中…' };
    }
  }
}

/**
 * Lightweight probe against PC /api/state (no base64 JPEGs transferred!).
 */
export async function probePcBridgeHealth(bridgeUrl, token, staleFrameMs = 25_000) {
  const base = String(bridgeUrl || '').trim().replace(/\/+$/, '');
  if (!base) {
    return { pcReachable: false, freshCameraCount: 0, totalCameras: 3 };
  }
  const url = `${base}/api/state?token=${encodeURIComponent(token || 'hjl')}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3500) });
    if (!res.ok) {
      return { pcReachable: false, freshCameraCount: 0, totalCameras: 3 };
    }
    const data = await res.json().catch(() => ({}));
    const cams = Array.isArray(data.cameras) ? data.cameras : [];
    const nowMs = Date.now();
    let fresh = 0;
    for (const c of cams) {
      const online = c.status === 'online' || c.online === true;
      const age =
        typeof c.lastFrameAgeMs === 'number'
          ? c.lastFrameAgeMs
          : typeof c.lastFrameAtMs === 'number'
            ? nowMs - c.lastFrameAtMs
            : Infinity;
      if (online || age <= staleFrameMs) {
        fresh += 1;
      }
    }
    return {
      pcReachable: true,
      freshCameraCount: fresh,
      totalCameras: cams.length || 3,
    };
  } catch {
    return { pcReachable: false, freshCameraCount: 0, totalCameras: 3 };
  }
}
