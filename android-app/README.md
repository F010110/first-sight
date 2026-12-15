# First-Sight 安卓客户端（Capacitor Android App）

本目录是 First-Sight 随身视觉助手的可下载安卓软件工程，核心目标：

1. **彻底消除“看到文字十秒才出声”的延迟**：
   - 语音识别（ASR）优先在安卓本机执行（`SpeechRecognition` 实时上屏，不上传录音给电脑）；
   - 大模型问答由手机**直接 SSE 流式调用云端 Qwen API**，每吐出一句立刻送入**安卓原生 `TextToSpeech` 队列**播报（首句开口 ~1–2 秒，字声同步）；
   - 电脑端退居为极轻量的**三摄画面桥接服务**（`GET /api/bridge/frames`，支持 ETag 304 零冗余传输），仅在需要获取帽子三摄图时被调用；切换“手机自带摄像头”模式后可完全脱离电脑独立运行。
2. **面向视障的原生无眼交互与技能体系（Skills + 短期 RGB 工作记忆）**：
   - **手势与物理键**：轻触全屏 / **音量下键**说话与即时打断；**双击全屏**零延迟重读/慢读（0.85x）；**长按全屏 / 音量上键**免开口一键触发三摄全景环视；可选“盲操防误触锁”；思考超过 1.2s 自动发柔和思考心跳音；
   - **多轮连续追问**：内置有界短期工作记忆（最近 4 轮对话 + 最近 2 组去重 RGB 关键帧快照，标注相对时间差），支持“怎么吃？”“保质期到哪天？”“左边那个呢？”无缝追问；
   - **专项技能路由（`www/js/skills.js`）**：全景环视、带对准引导的读字与辨药、日常状态核查（灯/门/衣着/桌面）、带方位持续关注、零延迟复述/慢读与新话题清空。
3. **空间记忆 & 深度相机接口（实验预览 / 预留）**：
   - 电脑端已预留 `POST /api/spatial/ingest`（深度帧 + 6DoF 位姿 + IMU）与 `GET /api/spatial/status`；
   - App 内置「记忆」预览抽屉（本地三态观测记录与在线概率估计演示），**默认不接入主问答链**，确保核心交互零额外延迟。

## 获取可安装 APK

### 方式一：GitHub Actions 自动构建（推荐，无需本机装 Android Studio）
1. 将代码推送到 GitHub `main` 分支（或在仓库 Actions 页面手动点击 `Build First-Sight Android APK` → `Run workflow`）；
2. 构建完成后在 Artifact 中直接下载 `First-Sight-Android-APK`（内含 `app-debug.apk`），传到安卓手机安装即可。

### 方式二：本机命令行构建（需 JDK 17 + Android SDK）
```powershell
cd D:\Projects\Projects2026\VLM\android-app
npm.cmd install
npx.cmd cap sync android
cd android
.\gradlew.bat assembleDebug
```
生成的安装包路径：`android-app\android\app\build\outputs\apk\debug\app-debug.apk`。

## 首次打开 App 配置步骤

1. 点击右上角 **「设置」**；
2. 填写 **大模型 API Base URL**（如阿里云 DashScope `https://dashscope.aliyuncs.com/compatible-mode/v1`）与 **API Key**（仅保存在本机）；
3. 按需选择 **画面来源**：
   - **电脑三摄帽桥接**：填写电脑热点/局域网地址（如 `http://192.168.137.1:8890`）与配对码（默认 `hjl`），点「测连」确认在线；
   - **手机自带摄像头**：不连电脑也可直接独立体验拍照问答。
4. 点击「保存设置」，回到纯白主界面轻触屏幕或按音量下键即可开始使用。
