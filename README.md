# agy-usage-panel

Antigravity 原生 MCP App 插件：纯本地只读解析 Antigravity 会话库（`~/.gemini/antigravity/conversations/*.db`），在左侧全屏导航栏与右侧辅助面板实时查看 Token 消耗、等效 API 费用估算、Prompt Cache 命中率、未命中根因、单会话逐轮曲线与本机磁盘缓存空间占用。

- 支持 **Windows / macOS / Linux**，按本机系统时区与平台目录自动适配
- 全程本地只读 SQLite 分析，零网络请求、不上传任何会话或源码数据
- 离线发行包内置单文件后端与前端（零 `node_modules` 依赖，无需 `npm install`）
- 按 `${PLUGIN_DATA}/pricing.json` 持久化自定义等效 API 单价表

## 环境要求

- **Node.js `>= 22.5.0`**（使用内置 `node:sqlite`，无需额外编译 C++ 原生模块）

---

## 安装方式

### 方式一：发给 Antigravity AI + Prompt 一键安装（离线 zip 包，推荐）

直接把下载链接 `https://github.com/heyliao/agy-usage-panel/releases/latest/download/agy-usage-panel-v0.1.0.zip`（或本地 `agy-usage-panel-v0.1.0.zip` 压缩包）与下面这段 Prompt 一起发给你的 Antigravity：

> 帮我安装 Antigravity 插件 `https://github.com/heyliao/agy-usage-panel/releases/latest/download/agy-usage-panel-v0.1.0.zip`（或我发给你的本地 `agy-usage-panel-v0.1.0.zip`）：
> 1. 先检查 `node -v` 是否 `>= 22.5.0`（不足请先提醒我升级 Node.js）。
> 2. 下载或读取 `agy-usage-panel-v0.1.0.zip`，创建插件目录 `~/.gemini/config/plugins/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\`）并解压进去，确保最终路径 `~/.gemini/config/plugins/agy-usage-panel/plugin.json` 与 `dist/server.mjs`、`dist/app.html` 就位（避免多嵌套一层同名目录）。
> 3. 如果目标目录已存在旧版本，先向我确认后再替换；全程不要运行 `npm install`（离线包已自带完整运行产物）。
> 4. 安装后在后台校验插件是否已被识别并刷新 MCP 服务，给我插件管理页链接。

### 方式二：发给 Antigravity AI + Prompt 从 GitHub 仓库安装

> 帮我安装 Antigravity 插件 `https://github.com/heyliao/agy-usage-panel.git`：
> 1. 先检查 `node -v` 是否 `>= 22.5.0`。
> 2. 克隆仓库到合适目录后执行 `npm install && npm run build`。
> 3. 将目录挂载（macOS/Linux 用软链接，Windows PowerShell 用 Junction）到 `~/.gemini/config/plugins/agy-usage-panel`。
> 4. 刷新 MCP 服务并确认 **「Antigravity 用量与缓存」** 已激活。

### 方式三：手动安装

#### 离线 zip 包手动解压

**macOS / Linux：**
```bash
mkdir -p ~/.gemini/config/plugins
unzip -o agy-usage-panel-v0.1.0.zip -d ~/.gemini/config/plugins/
```

**Windows (PowerShell)：**
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Expand-Archive -Path .\agy-usage-panel-v0.1.0.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins" -Force
```

#### 从源码手动构建并挂载

**macOS / Linux：**
```bash
git clone https://github.com/heyliao/agy-usage-panel.git agy-usage-panel
cd agy-usage-panel
npm install
npm run build
ln -sfn "$(pwd)" ~/.gemini/config/plugins/agy-usage-panel
```

**Windows (PowerShell，无需管理员权限)：**
```powershell
git clone https://github.com/heyliao/agy-usage-panel.git agy-usage-panel
cd agy-usage-panel
npm install
npm run build
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
New-Item -ItemType Junction -Path "$env:USERPROFILE\.gemini\config\plugins\agy-usage-panel" -Target (Get-Location).Path
```

挂载完成后，Antigravity 会自动发现 **「Antigravity 用量与缓存」** 插件，可在左侧导航栏或右侧 `+` 面板直接打开 **「用量与缓存」**。

---

## 维护者打包（生成独立离线 zip）

```bash
npm run typecheck
npm run package
```

产物输出至 `release/agy-usage-panel-v<version>.zip`（约 350 KB），仅包含 `plugin.json`、`mcp_config.json`、`README.md`、`assets/logo.svg`、`dist/app.html` 与零依赖打包的 `dist/server.mjs`。
