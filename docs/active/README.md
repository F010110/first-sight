# 活跃架构设计（First-Sight）

本目录记录当前 **手机优先低延迟交互 + 安卓 App + 电脑三摄桥接** 架构与设计边界。

## 有效文件

1. [系统架构](01-course-architecture.md)：安卓原生低延迟流式语音链路、电脑极简三摄桥接（`/api/bridge/frames`）、深度接口预留（`/api/spatial/ingest`）与部分实现的独立记忆模块（`/api/memory/*`）。
2. [设计理由与边界](02-design-rationale.md)：为何将 ASR/VLM/TTS 下沉到手机端、为何暂不将空间记忆强行接入主问答、隐私安全与无障碍边界。

## 配套文档

- **项目总览**：[README.md](../../README.md)
- **安卓客户端指南**：[android-app/README.md](../../android-app/README.md)
- **当前状态与待办**：[TODO.md](../../TODO.md)
- **三摄排查手册**：[course-demo-quickstart.md](../course-demo-quickstart.md)
