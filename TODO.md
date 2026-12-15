# 当前工作与状态

## 已完成（2026-12-15）

- **安卓可下载应用工程落地（`android-app/`）**：
  - 基于 Capacitor 构建原生 Android 工程，集成原生 `TextToSpeech`、`SpeechRecognition`、`Camera`、`Haptics`、`Preferences`，并在 `MainActivity.java` 注入屏幕常亮与**音量下键盲操触发说话**；
  - 实现**手机优先低延迟交互**：手机直接 SSE 流式调用 Qwen API，每生成一句立刻进入本机原生 TTS 队列开口播报，彻底解决此前“文字出现后等近 10 秒才出声”的问题；
  - 支持双模式切换：**电脑三摄桥接模式**（电脑仅做极简拉图）与 **手机自带摄像头单机模式**（脱离电脑也能用）；
  - 配置 GitHub Actions 自动编译工作流（`.github/workflows/build-android-apk.yml`），推送后自动产出可下载 `app-debug.apk`。
- **电脑端极简桥接 + 深度/记忆接口预留（`src/`）**：
  - 新增 CORS 跨域支持与 `GET /api/bridge/frames`（零落盘 + `ETag 304`），并给网页兜底 `/api/tts` 增加 LRU 缓存与 `1.8s` 前端防卡死回退；
  - 新增 `src/spatial/`（预留 `DepthFrame` / `Pose6DoF` / `ImuSample` 接收契约 `POST /api/spatial/ingest`）；
  - 新增 `src/memory/` 与 App 内「记忆」实验预览抽屉（三态观测与漂移降权基础实现，暂不介入主问答链）。
- **仓库整理与清理**：
  - 原历史科研归档与旧实验脚本已保留在本地备份分支 `archive/pre-android-cleanup-2026-12-15`，`main` 分支已移除 590+ 过时文件并同步更新全部活跃文档。

## 待推进

- [ ] 在真实安卓机安装 GitHub Actions 产出的 `app-debug.apk`，实测原生中文语音识别、流式首句开口延迟与音量下键盲操体验；
- [ ] 在无谷歌语音服务的国产安卓机上评估可选直连云端流式 ASR 方案；
- [ ] 待深度相机（RealSense D435i / 奥比中光等）到位后，接入 `POST /api/spatial/ingest` 并逐步将在线学习空间记忆模块正式接入主链路。
