# First-Sight（同视）· 面向视障辅助的随身视觉助手

面向视障与低视力人士的可穿戴视觉交互系统。当前仓库聚焦 **手机优先低延迟交互 + 可下载安卓 App（APK）+ 电脑极简三摄图床桥接**，并为后续**深度相机（RGB-D / IMU）与在线学习空间记忆**预留标准接口。

> 注：历史早期科研归档与旧版实验代码已完整保存在本地备份分支 `archive/pre-android-cleanup-2026-12-15` 与 `archive/pre-course-cleanup-2026-11-23` 中；`main` 分支仅保留清晰、活跃的当前软件工程。

## 核心架构（手机优先 · 消除 10 秒语音延迟）

```text
【安卓 App（android-app/，Capacitor 原生工程，可导出 APK）】
  ├─ 语音输入：安卓原生 SpeechRecognition（实时上屏，不上传音频到电脑）
  ├─ 语音播报：安卓原生 TextToSpeech 按句流式播报（<100ms 开口，彻底消除 10s 延迟）
  ├─ 推理直连：手机直接 SSE 流式请求云端 Qwen API（纯聊天跳过拉图）
  ├─ 盲操交互：纯白全屏轻触说话 / 播报中即时打断 / 实体音量下键触发 / 手机相机单机兜底
  └─ 记忆预览：独立“空间记忆与在线学习（实验预览）”抽屉（暂不介入主问答）
          │
          │ 仅在需要三摄帽子画面时拉图（GET /api/bridge/frames，ETag 304 零冗余）
          ▼
【电脑端极简三摄桥接与演示台（src/ + web/ + cam/）】
  ├─ 硬件采集：ESP32-S3 三摄广角（front / left / right）+ 4 级自动 IP 定位 + SHA256 校验
  ├─ 桥接服务：GET /api/bridge/frames（零落盘 + CORS）+ 兼容原有 /api/ask & /replay.html
  ├─ 深度预留：POST /api/spatial/ingest & GET /api/spatial/status（RGB-D / 6DoF / IMU 契约）
  └─ 记忆桩件：/api/memory/*（三态观测与漂移检测基础实现，默认不介入主问答）
```

## 目录结构

| 路径 | 职责 |
|---|---|
| `android-app/` | **安卓 App 工程**（Capacitor + 原生 TTS/ASR/Camera/Haptics/音量键盲操），详见 [android-app/README.md](android-app/README.md) |
| `.github/workflows/` | GitHub Actions 自动构建可下载 `First-Sight-Android-APK` |
| `src/` | TypeScript 后端服务（`server`、`camera-hub`、`vision/`、`recording/`、`spatial/` 深度接口预留、`memory/` 记忆预览桩件、`tests/`） |
| `web/` | 电脑主控演示台（`index.html`/`desktop.js`）、只读零费回放（`replay.html`）、网页端兜底（`mobile.html`/`mobile.js`） |
| `cam/` | ESP32-S3 固件源码（`cam/src/`）、三摄采集与 4 级 IP 定位脚本（`cam/host/`） |
| `docs/` | 活跃架构文档与操作手册（[docs/README.md](docs/README.md)） |
| `scripts/` | 自动化测试执行器、文档链接检查脚本与可选本地 ASR 脚本 |

## 快速开始

### 1. 启动电脑端三摄桥接与展示台
```powershell
npm.cmd run demo
```
电脑展示台：`http://127.0.0.1:8890/`；手机 App 填电脑热点/局域网地址（如 `http://192.168.137.1:8890`）与配对码（默认 `hjl`）即可直接拉取三摄画面。

### 2. 获取安卓可安装 APK
- **自动构建（推荐）**：推送至 GitHub `main` 后，在仓库 **Actions → Build First-Sight Android APK** 下载 `First-Sight-Android-APK`（内含 `app-debug.apk`）。
- **本地构建**：参见 [android-app/README.md](android-app/README.md)。

## 免费自动化校验（零模型费用）

```powershell
npm.cmd run typecheck
npm.cmd run build
npm.cmd test
npm.cmd run test:cam
npm.cmd run test:docs
```
