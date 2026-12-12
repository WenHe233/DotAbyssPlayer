# DotAbyssPlayer v2 架构、数据流与跨平台构建工作流

本文档说明 DotAbyssPlayer v2 在 **Windows (x64) / macOS (arm64) / Linux (x64)** 三端下的开发、数据同步、按需提取与 CI/CD 打包流程。

---

## 1. 模块与数据目录布局

### 代码模块
- `src/DotAbyssClient`：.NET 8 跨平台协议客户端，负责 `maintenance` 解密、Addressables Catalog 解析与 `masterdata.msgpack` 同步（`sync-meta` / `download`），所有请求均显式锁定 TLS 1.2。
- `backend`：Python 3.11+ FastAPI 后端，包含 SQLite FTS5 主库构建（`backend/db/`）、三级多源 Bundle 访问器与短哈希 CAS 缓存（`backend/pipeline/source_provider.py`, `bundle_accessor.py`）、Unity 6 2D/CharaStand/Live2D/3D DotStage/Spine 4.1 与 CRI 音频提取管线，以及 P0 前台抢占 / P1 后台批量双优先级调度器。
- `frontend`：Vite + TypeScript + Preact 前端（六大分类图鉴大厅、283 全集 ADV 虚拟机、PixiJS + Live2D Cubism 4 + Three.js + Spine 4.1 混合渲染舞台）。
- `desktop/src-tauri`：Tauri v2 桌面壳，管理本地随机端口后端生命周期（Windows Job Object / Unix `setsid()` 独立进程组零孤儿清理）与系统托盘。
- `build`：统一跨平台构建脚本 `build/build.py`（Windows 入口 `build/build.ps1`，macOS/Linux 入口 `build/build.sh`）及 PyInstaller 冻结清单 `build/backend.spec`。

### 运行时数据目录（不提交 Git）
数据目录优先级：`DOTABYSS_DATA_DIR` 环境变量 > 便携模式（程序同目录存在 `portable.txt` 时为 `./data-store`）> 系统默认数据目录：
- **Windows**：`%LOCALAPPDATA%\DotAbyssPlayer\data`
- **macOS**：`~/Library/Application Support/DotAbyssPlayer/data`
- **Linux**：`$XDG_DATA_HOME/DotAbyssPlayer/data`（默认 `~/.local/share/DotAbyssPlayer/data`）

数据目录内部结构：
- `meta/`：`maintenance.json`、`catalog_index.json`、`masterdata.msgpack`
- `cas/<hash[:2]>/<hash>.bin`：42 字符短哈希内容寻址 Bundle 缓存（彻底消除 Windows 260 字符长路径限制）
- `library.db`：SQLite 996 话全分类图鉴与 FTS5 全文搜索索引
- `translations/`：自动同步的汉化包（默认 `ztztfdsf/dotabyss-x-mod`，支持 `s88037zz/dotabyss-translation` 与自定义源；`ai_novels/` 持久化用户 AI 补翻）
- `shared/` & `episodes/`：按需提取的图鉴贴图、背景、差分 CG、立绘、Live2D、3D 像素舞台、Spine 与解码后的 OGG 音频

---

## 2. 资源同步与三级多源数据流

1. **元数据同步（`DotAbyssClient sync-meta`）**：
   ```bash
   dotnet run --project src/DotAbyssClient -- sync-meta --profile windows-dmm-r18 --out data/meta
   ```
   - Windows 上若本地 `%USERPROFILE%\AppData\LocalLow\EXNOA LLC_\ドットアビスX` 已有与线上 `catalog_1.hash` / `masterVersion` 一致的缓存，将直接本地秒级复用；
   - macOS / Linux 或传入 `--no-local-client` 时自动走 TLS 1.2 从 CDN 在线拉取，零本地客户端依赖。
2. **三级多源 Bundle 读取**：
   - **L1（本地客户端零流量复用）**：Windows 默认探测 `~/dotabyss_x_cl`（可在设置页自定义或关闭；macOS/Linux 默认关闭纯在线，也可指定 Wine/CrossOver/Proton 目录），命中 `<client_dir>/ドットアビスX_Data/Caches/<bundleName>/<hash>/__data` 直接零拷贝读入内存；
   - **L2（短路径 CAS）**：`<data_dir>/cas/<hash[:2]>/<hash>.bin`；
   - **L3（TLS 1.2 CDN）**：并发按需下载并写入 L2 CAS。
3. **汉化数据源**：
   - 默认拉取 `ztztfdsf/dotabyss-x-mod`（原生简中，覆盖全部 1,537 条剧本与 156 张主数据表），结合双向 OpenCC 实现繁简双语零失真展示；
   - 可在设置面板「汉化数据源」卡片随时切换 `s88037zz/dotabyss-translation` 或自定义 GitHub 仓库 / ZIP 链接并一键同步，切换时保留 `translations/ai_novels/`。

---

## 3. 本地开发启动

- **Windows**：`powershell -ExecutionPolicy Bypass -File scripts/dev.ps1`
- **macOS / Linux**：`bash scripts/dev.sh`

启动后后端监听 `http://127.0.0.1:8777`，前端 Vite HMR 监听 `http://127.0.0.1:5173` 并自动代理 `/api` 与 `/data`。

---

## 4. 统一打包与 GitHub Actions CI/CD

### 本地打包
统一通过 `build/build.py` 串联 5 个阶段（前端构建 → `.NET 8` 单文件发布 → `vgmstream-cli` 音频组件 → `PyInstaller` 后端冻结 → `Tauri v2` 桌面打包）：
```powershell
# Windows x64（NSIS 安装包 + 便携 zip）
powershell -ExecutionPolicy Bypass -File build/build.ps1 -FetchVgmstream -Portable -CollectDir dist-release
```
```bash
# macOS (arm64 -> DMG) / Linux (x64 -> AppImage + deb)
bash build/build.sh --fetch-vgmstream --collect-dir dist-release
```

### GitHub Actions 工作流
- **`.github/workflows/ci.yml`**：每次 `push` / `pull_request` 在 `windows-latest`、`macos-15`、`ubuntu-latest` 三端矩阵验证四栈（`dotnet build`、`pytest backend/tests`、`pnpm typecheck + test + build`、`cargo check`）。
- **`.github/workflows/build.yml`**：推送 `master`、`v*` Tag 或手动触发时执行：
  1. `test`：Linux 快速四栈门禁校验；
  2. `build`：`win-x64`（NSIS + portable zip）、`osx-arm64`（DMG，含无头 `hdiutil` 兜底与 ad-hoc 签名）、`linux-x64`（AppImage + deb，开启 `APPIMAGE_EXTRACT_AND_RUN=1` 与 `NO_STRIP=true`）；
  3. `release`：汇总三端产物并生成 `SHA256SUMS.txt`，`v*` Tag 发布正式 Release，其余分支构建发布 `build-<run_number>` Pre-release。
