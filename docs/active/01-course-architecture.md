# First-Sight 系统架构（手机优先 + 三摄桥接版）

本版本针对此前“网页版经电脑与公网隧道多次往返、文字出现后需等待近 10 秒才出声”的痛点，将核心交互全面下沉至**安卓原生 App（`android-app/`）**，电脑仅承担**三摄硬件图片桥接**与演示台职责。

```text
① 硬件三摄采集（电脑侧）
   三台 ESP32-S3 / OV2640 (front / left / right) ─> cam/host/three_camera_demo.py (4 级 IP 定位 + SHA256)
          │
          ▼
② 电脑极简桥接服务 (src/server.ts)
   ├─ GET  /api/bridge/frames   ← 零落盘最新三摄帧 + ETag 304 + CORS（手机唯一依赖电脑的接口）
   ├─ POST /api/spatial/ingest  ← 预留 RGB-D 深度帧 / 6DoF 位姿 / IMU 接入契约
   ├─ /api/memory/*             ← 部分实现的独立记忆与在线学习预览桩件（暂不介入主问答）
   └─ 兼容原展示台 (web/index.html) 与零费回放 (web/replay.html)
          │
          ▼
③ 安卓 App 核心交互闭环 (android-app/，Capacitor 原生工程)
   ├─ 语音输入：原生 Android SpeechRecognition（实时上屏，零音频上传）
   ├─ 画面来源：电脑三摄桥接（按需拉图，纯聊天跳过） OR 手机自带摄像头（可脱离电脑独立运行）
   ├─ 大模型推理：手机直连云端 Qwen OpenAI 兼容接口（stream: true 流式吐字）
   ├─ 语音播报：原生 Android TextToSpeech 按句流式队列播报（<100ms 开口，支持轻触即时打断）
   └─ 盲操增强：纯白全屏轻触 + 实体音量下键触发 + 屏幕常亮 + 短震动反馈 + 独立记忆预览抽屉
```

## 接口契约摘要

1. **三摄桥接（`GET /api/bridge/frames`）**：
   - 携带 `token` 鉴权，支持 `If-None-Match` 返回 `304 Not Modified`；
   - 返回当前在线视角 `frames`（含 `direction / id / atMs / ageMs / jpegBase64 / source`）、`missingDirections` 与 `spatial` 占位状态。
2. **深度/位姿预留（`POST /api/spatial/ingest` & `GET /api/spatial/status`）**：
   - 支持标准 `DepthFrameMeta`（`uint16_mm` / `float32_m`）、`Pose6DoF`（`xyz` + `quatWxyz`）与 `ImuSample`；
   - 未接深度相机时返回 `mode: "rgb_only_placeholder"`，接入后切换为 `rgbd_live`。
3. **部分实现的记忆预览（`/api/memory/*` & `android-app/www/js/memory-preview.js`）**：
   - 维护三态观测（`PRESENT / ABSENT_VERIFIED / NOT_OBSERVED`）与简单时段/连续缺席漂移提示；
   - 显式声明 `integratedIntoMainQa: false`，与主问答链路解耦。
