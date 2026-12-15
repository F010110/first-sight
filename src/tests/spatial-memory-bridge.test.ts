import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDemoServer } from '../server.js';

const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

test('bridge/frames serves zero-disk camera frames with ETag 304 and CORS for Android app', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-bridge-test-'));
  const server = await createDemoServer({
    port: 0,
    host: '127.0.0.1',
    token: 'bridge-tok',
    qwenConfigured: false,
    hubOptions: { dataRoot: root, startCameraProcess: false },
  });
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.port}`;

  // CORS preflight succeeds without auth
  const preflight = await fetch(`${base}/api/bridge/frames`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

  // Inject one frame
  await fetch(`${base}/api/cameras/inject?token=bridge-tok`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ direction: 'front', jpegBase64: FAKE_JPEG.toString('base64') }),
  });

  const r1 = await fetch(`${base}/api/bridge/frames?token=bridge-tok`, {
    headers: { 'x-forwarded-for': '192.168.137.42' },
  });
  assert.equal(r1.status, 200);
  const etag = r1.headers.get('etag');
  assert.ok(etag);
  const body = (await r1.json()) as any;
  assert.equal(body.frames.length, 1);
  assert.equal(body.frames[0].direction, 'front');
  assert.deepEqual(body.missingDirections, ['left', 'right']);
  assert.equal(body.spatial.mode, 'rgb_only_placeholder');

  // Repeat with If-None-Match gets 304
  const r2 = await fetch(`${base}/api/bridge/frames?token=bridge-tok`, {
    headers: { 'x-forwarded-for': '192.168.137.42', 'if-none-match': etag! },
  });
  assert.equal(r2.status, 304);
});

test('reserved spatial depth/pose endpoint and partial memory stub work independently of main Q&A', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'fs-spatial-mem-test-'));
  const server = await createDemoServer({
    port: 0,
    host: '127.0.0.1',
    token: 'mem-tok',
    qwenConfigured: false,
    hubOptions: { dataRoot: root, startCameraProcess: false },
  });
  t.after(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.port}`;

  // 1. Spatial depth + pose ingest contract
  const spRes = await fetch(`${base}/api/spatial/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sensorName: 'realsense-d435i-sim',
      depth: { width: 640, height: 480, encoding: 'uint16_mm', depthScale: 0.001 },
      pose: { xyz: [1.2, 1.45, -0.8], quatWxyz: [1, 0, 0, 0], source: 'vio', confidence: 0.92 },
      placeHint: '客厅茶几',
    }),
  });
  assert.equal(spRes.status, 200);
  const spData = (await spRes.json()) as any;
  assert.equal(spData.status.mode, 'rgbd_live');
  assert.equal(spData.status.hasDepth, true);
  assert.equal(spData.status.latestPlaceHint, '客厅茶几');

  // 2. Partial memory stub: record present observations then repeated absences -> drift detection
  const now = Date.now();
  await fetch(`${base}/api/memory/place`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'living_table', label: '客厅茶几', room: '客厅', centerXyz: [1.2, 0.5, -0.8] }),
  });
  await fetch(`${base}/api/memory/place`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'study_desk', label: '书房书桌', room: '书房' }),
  });

  await fetch(`${base}/api/memory/observe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity: '水杯', placeId: 'living_table', state: 'PRESENT', atMs: now - 3000 }),
  });
  await fetch(`${base}/api/memory/observe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity: '水杯', placeId: 'living_table', state: 'ABSENT_VERIFIED', atMs: now - 2000 }),
  });
  await fetch(`${base}/api/memory/observe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity: '水杯', placeId: 'living_table', state: 'ABSENT_VERIFIED', atMs: now - 1000 }),
  });
  await fetch(`${base}/api/memory/observe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity: '水杯', placeId: 'study_desk', state: 'PRESENT', atMs: now }),
  });

  const qRes = await fetch(`${base}/api/memory/query?entity=${encodeURIComponent('水杯')}`);
  assert.equal(qRes.status, 200);
  const belief = (await qRes.json()) as any;
  assert.equal(belief.candidates[0].placeId, 'study_desk');
  const living = belief.candidates.find((c: any) => c.placeId === 'living_table');
  assert.equal(living.driftSuspected, true);

  const summRes = await fetch(`${base}/api/memory/summary`);
  const summ = (await summRes.json()) as any;
  assert.equal(summ.integratedIntoMainQa, false);
  assert.equal(summ.placeCount, 2);
});
