# Windows 本地开发

独立仓库的 `main` 从 DS Bot 正式标签 `v0.4.6`（`5af851bb634f97f6db3c12bc08d0bd68204ec292`）开始。保留上游历史、许可、声明和开发文档。

## 工程工作台 V1

2026-12-04，`feat/project-workbench-v1` 从本地 Windows 开发基线 `d491412d5` 增量开发。Windows Electron 使用独立数据根、现有模型路由配置和原生 Codex CLI，已验证建工程、建群、移动与复制、双向共享记忆、自动审查和重启恢复。工程内创建 Bot 时，Bot 留在团队名册，创建完成后返回选成员界面。

Codex CLI 现在按群聊会话的工作目录执行。Windows Electron 实测旧线程恢复、两个工程的新群、群聊移动到另一工程后，省略 `workdir` 的命令均落在对应群聊目录。

在 V1 上，Main Bot 也可以从自己的私聊显式管理指定工程的记忆。

退出正在运行的源码版后，从 **DS Bot (Dev)** 或 `start.ps1` 启动当前分支。操作与作用域见[工程工作台 V1](docs/plans/2026-12-04-project-workbench.md)。

## 环境与启动

在 Windows x64 上使用 PowerShell、Git、Node.js 22.19 或更新版本及 npm。本机验证环境使用 Windows 10（19045）、PowerShell 7、Node.js 24.14.1、npm 11.11.0。官方脚本根据锁文件安装依赖和 Electron，无需全局安装 Electron。基线使用 Electron 44.7.0 和内置 DSH 0.2.2-rc.5。

首次在仓库根目录运行 `.\scripts\install-dev-shortcut.ps1`，生成 **DS Bot (Dev)** 桌面快捷方式。它始终启动这个检出，每次都按官方流程准备依赖并构建当前源码。快捷方式的启动输出保存在 `.ds-bot-local/launcher-<进程号>.log`。

调试时可以在 PowerShell 直接运行：

```powershell
.\start.ps1
```

只安装依赖和构建插件时用 `.\start.ps1 -PrepareOnly`。如有执行策略限制，用 `pwsh -NoProfile -ExecutionPolicy Bypass -File .\start.ps1`。Electron 下载排障见[上游 Desktop 开发说明](app/README.md#run)。重启前从 DS Bot 托盘菜单退出应用，关闭窗口可能只会隐藏应用。

## 本地数据与登录

`.ds-bot-local/` 已由上游忽略。DSH Host、模型设置和聊天位于 `data/`，Bot 文件位于 `workspace/`，Electron 窗口和浏览器数据位于 `shell/`，原生 Codex 数据位于 `codex/`。启动脚本自动在所选数据根下设置 `CODEX_HOME` 和 `DSH_AGENTS_HOME`。备份时将这几个目录作为本地数据保管。

- 模型服务商在「设置 → 模型 → 服务商」配置。用独立的 Desktop 登录、API key 或自定义 API，凭据通过应用保存。
- 原生 Codex 需要已安装且可从 `PATH` 找到的 Codex CLI。在开发 Bot 的执行选项中选择 Codex CLI。
- 开发版日志在 `.ds-bot-local/shell/logs/`。

Windows 源码版启动时，内置 Host 从用户的 `%USERPROFILE%\.codex\config.toml` 读取当前 API 路由、默认模型及推理设置。Codex++ 或 CC Switch 切换并写入该配置后，退出并重开 DS Bot 采用新路由。Bot 选「CLI 默认」时使用继承的默认模型。使用本机网关时，保持对应网关程序运行。

自动继承适用于当前生效的 Responses API 网关。生成的 `codex/config.toml` 可能包含网关 API 凭据，按本地凭据保管。手写的独立 `codex/config.toml` 优先，移除生成文件首行的管理注释即可改为手动管理。ChatGPT 登录和已有会话留在各自目录。

## 复用已有 DSH 配置

退出开发版后，将旧 DSH 的完整 Skill 目录复制到开发版 `.ds-bot-local/data/skills/`。遇到目录链接时复制实际内容。DS Bot 的内置 Host 会从该目录发现 Skills。

从旧 DSH 的 `profiles/desktop/cordis.patch.yml` 选择模型服务商和默认模型配置，合并到开发版的 `data/profiles/ds-bot/cordis.patch.yml`。已有开发设置优先。凭据保留在独立数据目录，保留开发版自己的连接记录。重启后从「设置 → 模型 → 服务商」检查状态。

开发版可以通过自己的插件页安装兼容的旧插件，优先选择已核对的版本。旧 DSH 的 Web 客户端扩展需要逐项验证 DS Bot 界面支持情况。不要复制旧 Profile 的完整配置、锁文件或 `node_modules`。

## 上游同步

`origin` 指向独立公开仓库。新克隆后执行以下命令添加官方上游并获取历史与标签。

```powershell
git remote add upstream https://github.com/Fei-Craft/DS-Bot.git
git fetch upstream --tags
```

以正式 Release 标签为更新依据。独立仓库保留上游工作流文件，暂时关闭 GitHub Actions，以免触发打包和定时发布流程。
