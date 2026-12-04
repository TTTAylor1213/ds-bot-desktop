# Windows 本地开发

独立仓库的 `main` 从 DS Bot 正式标签 `v0.4.6`（`5af851bb634f97f6db3c12bc08d0bd68204ec292`）开始。保留上游历史、许可、声明和开发文档。

## 环境与启动

在 Windows x64 上使用 PowerShell、Git、Node.js 22.19 或更新版本及 npm。本机验证环境使用 Windows 10（19045）、PowerShell 7、Node.js 24.14.1、npm 11.11.0。官方脚本根据锁文件安装依赖和 Electron，无需全局安装 Electron。基线使用 Electron 44.7.0 和内置 DSH 0.2.2-rc.5。

在仓库根目录执行以下命令。每次开新 PowerShell 后重新设置 `CODEX_HOME`，确保原生 Codex 调用的配置和会话也留在开发目录。

```powershell
$env:CODEX_HOME = Join-Path $PWD '.ds-bot-local/codex'
$env:DSH_AGENTS_HOME = Join-Path $PWD '.ds-bot-local/agents'
.\start.ps1
```

只安装依赖和构建插件时用 `.\start.ps1 -PrepareOnly`。如有执行策略限制，在设置环境变量后用 `pwsh -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`。Electron 下载排障见[上游 Desktop 开发说明](app/README.md#run)。重启前从 DS Bot 托盘菜单退出应用，关闭窗口可能只会隐藏应用。

## 本地数据与登录

`.ds-bot-local/` 已由上游忽略。DSH Host、模型设置和聊天位于 `data/`，Bot 文件位于 `workspace/`，Electron 窗口和浏览器数据位于 `shell/`，原生 Codex 数据位于 `codex/`。使用 `-DataRoot` 时将 `CODEX_HOME` 同步指到所选独立根目录下的 `codex/`。备份时将这几个目录作为本地数据保管。

- 模型服务商在「设置 → 模型 → 服务商」配置。用独立的 Desktop 登录、API key 或自定义 API，凭据通过应用保存。
- 原生 Codex 需要已安装且可从 `PATH` 找到的 Codex CLI。用上面的 `CODEX_HOME` 在 PowerShell 执行 `codex login`，再回到「设置 → 模型 → 本地 Agent」刷新。可在开发 Bot 的执行选项中选择 Codex CLI。
- 开发版日志在 `.ds-bot-local/shell/logs/`。

## 复用已有 DSH 配置

退出开发版后，将旧 DSH 的完整 Skill 目录复制到开发版 `.ds-bot-local/data/skills/`。遇到目录链接时复制实际内容。DS Bot 的内置 Host 会从该目录发现 Skills。

从旧 DSH 的 `profiles/desktop/cordis.patch.yml` 选择模型服务商和默认模型配置，合并到开发版的 `data/profiles/ds-bot/cordis.patch.yml`。已有开发设置优先。凭据保留在独立数据目录，保留开发版自己的连接记录。重启后从「设置 → 模型 → 服务商」检查状态。

开发版可以通过自己的插件页安装兼容的旧插件，优先选择已核对的版本。旧 DSH 的 Web 客户端扩展需要逐项验证 DS Bot 界面支持情况。不要复制旧 Profile 的完整配置、锁文件或 `node_modules`。

## 上游同步

`origin` 指向独立私有仓库。新克隆后执行以下命令添加官方上游并获取历史与标签。

```powershell
git remote add upstream https://github.com/Fei-Craft/DS-Bot.git
git fetch upstream --tags
```

以正式 Release 标签为更新依据。私有仓库暂时关闭 GitHub Actions，初次推送时保留上游工作流文件，同时避免触发打包和定时发布流程。
