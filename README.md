# DotAbyssPlayer (ドットアビス 剧情图鉴播放器)

面向《ドットアビス》的跨平台（**Windows x64 / macOS Apple Silicon / Linux x64**）一体化桌面与 Web 剧情图鉴播放器：内置**游戏原版六大分类图鉴大厅**、**1~3 秒按需流式提取秒播 + 本地客户端缓存零流量复用 + 后台批量离线缓存**三模管线，以及支持 **Three.js 2.5D 像素舞台 + Spine 4.1 骨骼动画 + Live2D Cubism 4（纯 GPU 马赛克与频谱口型）+ 283 全集 ADV 命令**的混合渲染引擎。

---

## 核心特性

1. **游戏原版六大分类图鉴大厅（996 话官方剧集 100% 闭环）**
   - **主线剧情**：序章 + 第 1~9 章封面横幅、官方中日双语标题与剧情梗概。
   - **活动与支线**：按剧情活动、镜影讨伐、育成&竞速、常驻支线、纪念特辑分栏展示官方横幅与活动 Logo。
   - **角色图鉴与交流室**：91 名角色头像墙（支持五大阵营、六大属性、稀有度、汉化状态筛选）、203 套皮肤立牌切换、个人档案，以及好感剧情 (`hmn`) / 寝室回想 (`hmr`) / 换装专属 (`skin`) / 主页日常 (`men`) 四大页签。
   - **寝室回想画廊**：258 话 CG 缩略图瀑布流，支持 **SFW 全年龄一键安全隐藏开关**、**纯爱 / NTR 过滤开关**、三段无缝连播（Part 1 → Part 2 Live2D H → Part 3）与 **一键直达 Part 2 H 本篇**。
   - **世界观辞典 & 全局全文搜索**：收录 NPC 与五大国设定集，基于 SQLite FTS5 秒搜中日标题、梗概、角色名与全剧本台词。
2. **完整还原的混合渲染舞台与 ADV 体验**
   - **Three.js + Spine 4.1 像素动画舞台 (`dot*` / `object*`)**：离轴移轴透视相机（Off-Axis LensShift）、单房间 3D 网格与动态 UV `MultiEffect` 材质、确定性粒子、双遍 Kawase 景深虚化、像素小人骨骼动画及 13 参数头顶世界跟随气泡。
   - **Live2D Cubism 4 + 2D 演出全补齐**：纯 GPU WebGL 像素化马赛克着色器、WebAudio 多角色频谱口型、多差分 EventStill CG、原生尺寸 SubImage、`Tra*.png` 规则遮罩溶解转场、`<ruby>` 注音与富文本排版。
   - **现代化播放器控制**：毫秒级状态快照跳转（上一句 / 进度条 / Backlog 跳回不重载模型、不穿透死分支）、Backlog 单句独立语音回放、10x Skip 快进、Auto 倍速调节、Select 分支选项、隐藏 UI 纯享鉴赏与一键无损截图。
3. **三模高速资源管线 & 三端零长路径架构**
   - **零注册表长路径依赖**：废除深层嵌套目录拆分，全部采用内存流式直解与短哈希 CAS 缓存（`cas/<hash[:2]>/<hash>.bin`），Windows 无需管理员权限修改 `LongPathsEnabled`。
   - **三级多源读取（本地客户端零流量直读 → 本地 CAS → TLS 1.2 CDN）**：
     - Windows 默认自动检测 `%USERPROFILE%\dotabyss_x_cl` 与 `%USERPROFILE%\AppData\LocalLow\EXNOA LLC_\ドットアビスX`，支持在设置面板自由浏览选择目录或切换为纯在线模式；
     - macOS / Linux 默认开启纯在线开箱即用模式（无需预装游戏客户端），也支持手动指定 `~/dotabyss_x_cl` 或 Wine/CrossOver/Proton 客户端目录。
   - **多源汉化与双向 OpenCC + AI 补翻**：
     - 默认内置 [ztztfdsf/dotabyss-x-mod](https://github.com/ztztfdsf/dotabyss-x-mod) 原生简体汉化源（覆盖 1,537/1,537 全剧情与 156 张主数据表），并在设置面板支持一键切换至 [s88037zz/dotabyss-translation](https://github.com/s88037zz/dotabyss-translation) 或自定义 GitHub 仓库 / ZIP 链接，同时提供原生零失真繁简双语与 OpenAI 兼容大模型上下文补翻。

---

## 预编译桌面客户端下载（推荐）

前往 [GitHub Releases](../../releases) 下载对应平台安装包：

| 平台 | 架构 | 安装包格式 | 说明 |
| --- | --- | --- | --- |
| **Windows** | x64 | `*-setup.exe`（NSIS 安装版）<br>`DotAbyssPlayer-windows-x64-portable.zip`（便携免安装版） | 内置后端、.NET 8 同步器与 `vgmstream-cli` |
| **macOS** | Apple Silicon (`arm64`) | `*.dmg` | 拖入 Applications 即可；若提示未签名应用，可右键「打开」或执行 `xattr -cr /Applications/DotAbyssPlayer.app` |
| **Linux** | x64 | `*.AppImage` / `*.deb` | AppImage 需赋予可执行权限 `chmod +x *.AppImage`；`.deb` 支持 `sudo apt install ./DotAbyssPlayer_*.deb` |

**数据存储位置优先级**：环境变量 `$DOTABYSS_DATA_DIR` > 便携模式（程序同目录存在 `portable.txt` 时使用 `./data-store`）> 系统标准数据目录：
- Windows：`%LOCALAPPDATA%\DotAbyssPlayer\data`
- macOS：`~/Library/Application Support/DotAbyssPlayer/data`
- Linux：`$XDG_DATA_HOME/DotAbyssPlayer/data`（默认 `~/.local/share/DotAbyssPlayer/data`）

---

## 目录结构

- `src/DotAbyssClient`：.NET 8 跨平台协议握手、Catalog/MasterData 同步 (`sync-meta`) 与 TLS 1.2 下载客户端
- `backend`：Python 3.11+ 模块化后端（FastAPI + SQLite FTS5 + P0/P1 双优抢占调度器 + UnityPy 1.25+ 提取管线 + SSE 实时事件流）
- `frontend`：Vite + TypeScript + Preact 图鉴大厅/HUD + 纯 TS 283 命令引擎与多层 WebGL 舞台
- `desktop`：Tauri v2 三端桌面壳（Windows Job Object / Unix 独立进程组防孤儿清理 + 系统托盘）
- `build`：统一跨平台打包脚本 `build/build.py`（附 `build.ps1` / `build.sh` 入口与 `backend.spec`）
- `scripts`：一键开发启动脚本（Windows `scripts/dev.ps1`、macOS/Linux `scripts/dev.sh`）
- `tools/bin/vgmstream`：`vgmstream-cli` 音频解码组件存放目录（打包时可加 `--fetch-vgmstream` 自动拉取官方最新版本）

---

## 从源码开发运行

### 环境要求

- **.NET 8 SDK+**
- **Python 3.11**（推荐使用 `uv` 创建虚拟环境）
- **Node.js 22+ 与 `pnpm`**
- **Rust stable**（仅构建/运行 Tauri 桌面壳时需要）
- **Linux 额外系统依赖**（Ubuntu / Debian）：
  ```bash
  sudo apt-get update && sudo apt-get install -y \
    libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf libsndfile1
  ```

### Windows (PowerShell)

```powershell
# 1) 初始化 Python 3.11 虚拟环境与前后端依赖
uv venv --python 3.11 .venv
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
pnpm --dir frontend install
dotnet build src/DotAbyssClient/DotAbyssClient.csproj -c Release

# 2) 一键启动后端 (:8777) 与前端 HMR (:5173)
powershell -ExecutionPolicy Bypass -File scripts/dev.ps1
```

### macOS / Linux (Bash)

```bash
# 1) 初始化 Python 3.11 虚拟环境与前后端依赖
uv venv --python 3.11 .venv
uv pip install --python .venv/bin/python -r requirements.txt
pnpm --dir frontend install
dotnet build src/DotAbyssClient/DotAbyssClient.csproj -c Release

# 2) 一键启动后端 (:8777) 与前端 HMR (:5173)
bash scripts/dev.sh
```

启动后浏览器访问 `http://127.0.0.1:5173`（Vite 开发服务自动将 `/api` 与 `/data` 代理至 `http://127.0.0.1:8777`）。首次进入可在设置面板选择汉化源（默认 `ztztfdsf/dotabyss-x-mod`）及本地客户端目录，点击同步图鉴索引后即可浏览全部 996 话剧情并按需秒播。

---

## 本地桌面打包

所有平台均复用统一构建真值脚本 `build/build.py`（支持 `--fetch-vgmstream` 自动拉取官方最新版 `vgmstream-cli`）：

```powershell
# Windows x64（生成 NSIS 安装包 + 便携版 zip）
powershell -ExecutionPolicy Bypass -File build/build.ps1 -FetchVgmstream -Portable -CollectDir dist-release
```

```bash
# macOS (arm64 -> DMG) / Linux (x64 -> AppImage + deb)
bash build/build.sh --fetch-vgmstream --collect-dir dist-release
```
