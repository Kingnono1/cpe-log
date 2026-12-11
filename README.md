# CPELog — CPE Syslog 日志诊断工作台

从 `CPETracker` 拆离的独立 CPE 日志诊断工具，可与 `CPETracker`（默认 `8080`）同时运行。

- **GitHub 仓库**：<https://github.com/Kingnono1/cpe-log>
- **默认端口**：`8081`
- **唯一版本来源**：根目录 `VERSION`

## 1. 核心功能

- **离线日志包分析**：导入 `syslog.tar.gz` / `.tgz` / `.log` / `.txt`（支持多源格式解析与去重、大日志优先加载最新 5 万条）。
- **实时监听与设备直连**：内置 UDP/TCP syslog 服务器（默认端口 `5515`），支持「自动配置 CPE」登录设备写入远程日志地址，并可选 30 秒间隔 HTTP 补漏（`/goform/down`）。
- **高效排查流**：中栏顶部快捷搜索（支持 `-排除词`、正则开关）、`▲ 上条异常 / ▼ 下条异常` 循环跳转、查看上下文（前后各 50 条）、多色可点选高亮标签、收藏与备注、筛选结果/全量导出 TXT。
- **AT 与信号指标**：自动配对 `Write`/`Read`/`URC` AT 指令，常驻显示 RSRP/SINR/RSRQ/芯片温度/速率/注网状态，底部自适应信号曲线支持点击跳日志、框选/滚轮缩放、异常竖标与回放。
- **自动更新**：支持国内 GitHub 镜像竞速检查 + SHA256 严格校验，失败时可直接在浮层配置代理重试。

## 2. 技术栈

- **后端**：Python 3.9+（兼容 Debian 11 构建）、FastAPI、Uvicorn、Pydantic v2、SQLite（WAL）、httpx、loguru、pycryptodome、pywebview（桌面窗口）。
- **前端**：原生 Vanilla JS + HTML5 Canvas + CSS Variables（无构建、无框架、无 CDN）。
- **打包**：Windows 为 PyInstaller (one-folder) + Inno Setup 6；Linux 为 PyInstaller + WSL Debian 11 chroot `.deb`。

## 3. 运行与测试

```bat
run_dev.bat            # 开发模式（CPE_DEV=1，数据写 data_dev/，http://127.0.0.1:8081）
run_desktop.bat        # 桌面独立窗口模式
```

```powershell
$env:PYTHONPATH='src'
python -m pytest -q
```

## 4. 双端构建与发版规范（每次发版双端必出）

1. 更新 `VERSION` 并单独提交。
2. **Windows（`Setup.exe` + `portable.zip` + `.sha256`）**：
   ```bat
   build_installer.bat
   ```
   产物输出到 `../release/windows/`（含 `CPE-Log-<VER>-Setup.exe` 与带 `创建桌面快捷方式.bat` 的便携 `.zip`）。
3. **Linux `.deb`（在 WSL Debian 11 chroot 中构建与测试）**：
   ```bash
   wsl -d Ubuntu -u root bash -lc "cd /mnt/d/Project/Workbuddy_proj/Prj4_CPElog/cpe_log && bash packaging/build_deb_chroot.sh"
   ```
   校验：`dpkg-deb -I` / `dpkg-deb -c` / `objdump -T` 确认 `GLIBC <= 2.31`、`/opt/cpe-log/_internal/VERSION` 正确。
4. 打 `v<VER>` tag 并推送，创建 GitHub Release 并同时上传 6 个资产（`.deb`、`Setup.exe`、`portable.zip` 及各自 `.sha256`）。
