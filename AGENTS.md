# Project Instructions (First-Sight)

## 文档与架构分工

1. 开始工作先读 `README.md`、`docs/active/01-course-architecture.md`、`docs/active/02-design-rationale.md` 与 `TODO.md`。
2. 安卓客户端开发说明见 `android-app/README.md`。
3. 历史早期科研文档已保留在本地 Git 备份分支 `archive/pre-android-cleanup-2026-12-15` 与 `archive/pre-course-cleanup-2026-11-23`，不再在 `main` 分支维护。

## 严格安全与保留边界

- **禁止修改独立科研仓库**：本仓库（`VLM` / `first-sight`）开发与整理不跨仓改动 `Map-Memory`。
- **禁止改写或提交私有/本地目录**：`cam/local/`、`datasets/`、`run/`、本地遗留 `research/` 保持不动且不提交至远端。
- **不擅自调用付费 API**：自动化测试必须使用本地模拟/桩实现，严禁自动调用真实付费接口。
- **禁止硬编码密钥**：`QWEN_API_KEY`、`QWEN_BASE_URL` 由本机环境变量或手机端本地设置提供，严禁写入源码。
- **空间记忆与在线学习边界**：`src/spatial/` 与 `src/memory/` 当前为接口预留与部分预览实现，未经明确要求不强制介入主问答链路以免引入延迟。
