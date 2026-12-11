# AGENTS.md — CPELog 协作规范

- 唯一版本号来源：`VERSION`。
- 默认端口：`8081`（与 `CPETracker` 错开）。
- 数据目录统一走 `src/app/paths.py`（开发 `data_dev/`、便携 exe 旁、安装 `%LOCALAPPDATA%\CPE-Log` 或 `~/.cpe-log`），禁止提交 `data/`、`data_dev/`、`logs/`、`.env`、`dist/`、`build/`、`release/`。
- Python 代码需兼容 **3.9+**（`from __future__ import annotations`），满足 Debian 11 chroot 构建要求。
- 前端保持原生 JS + Canvas，不使用外部 CDN 或构建工具。
- 单人仓库允许直接提交并推送 `main`（Conventional Commits，不写 AI 署名）。
- **每次发版必须双端齐发**：同时构建并上传 Linux `.deb`、Windows `Setup.exe`、Windows `portable.zip` 及各自 `.sha256`（共 6 个资产）到同一个 GitHub Release。
