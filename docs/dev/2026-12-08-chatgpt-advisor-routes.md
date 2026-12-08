# DS Bot 原生 ChatGPT 顾问成员：四条接入路线比较

- 核查日期 2026-12-08。本文是待决策的研究报告，现行设计仍以 [文档导航](../README.md) 与 [已定设计](../plans/README.md) 为准。
- 本轮只做源码与公开接口分析：读三个参考仓库的 main 分支快照与 DS Bot 现有源码，未运行任何会向 ChatGPT 发送消息的程序，未读取登录凭据，未改动 DS Bot。
- 上一轮结论（官方 app-server 没有 Chat 接口）见 [原生 ChatGPT 可行性研究](2026-12-08-native-chatgpt-feasibility.md)。

## 结论

**只有路线 C 同时满足「正式成员身份 + 双向咨询 + 资料交换 + 原生个人认知」。**

A（DSH Provider）满足成员身份，但拿不到个人记忆与历史；B（独立 MCP 工具）拿得到原生认知，但 ChatGPT 只是个工具，没有成员身份，无法被点名发言；D（官方插件 + 双向事件）是官方通道，但方向是用户先在 ChatGPT 开口，DS Bot 无法发起，破坏「DS Bot 唯一工作入口」。

**最小落地形态：把顾问做成一个自定义 ACP 代理（`local-acp-<id>`）。** 这条路线不需要改 DS Bot 宿主代码——自定义 ACP 代理已经是受支持的扩展点，Bot 建好后自动获得成员身份、私聊/群聊、@点名、独立 Session、审批与记忆。工作量全部落在外部一个桥接进程里。

**代价必须写清：三条网页路线都是对用户真实登录会话的自动化，不是官方接口。** 三个参考项目自己在 README 里都这么写。

## 参考项目对照

| | [ask-my-chatgpt](https://github.com/felixchenfy/ask-my-chatgpt) | [chatgpt-use](https://github.com/leeguooooo/chatgpt-use) | [chat-on-steroids](https://github.com/totec448-spec/chat-on-steroids) |
| --- | --- | --- | --- |
| 语言/形态 | Python MCP + MV3 扩展 | Rust CLI + chrome-use (CDP) | Electron + 扩展 + MCP |
| 方向 | agent → ChatGPT | agent → ChatGPT，另有 ChatGPT → 本地工具 | ChatGPT → 本地工具为主，另有本地 → 会话 |
| 传输 | 扩展轮询回环 HTTP | CDP `eval` + 回环轮询 | 回环 HTTP 队列 + wake WebSocket + 隧道 MCP |
| 回复来源 | DOM 提取 | **会话记录**（`/backend-api/conversation`） | Fiber `end_turn` + DOM 兜底 |
| 多轮续接 | 有：`conversation_url` 绑定 | 弱：`resume` 只读、不发送 | 有：会话绑定 + Compact & Resume |
| 附件 | PDF（CDP `DOM.setFileInputFiles`） | 图片真上传；文本文件转 fenced 文本 | 双向，分块上传 |
| 完成判定 | 提交许可 + 完成标记 | `end_turn` + `finish_details` | `end_turn && finished_successfully` |
| 单窗口并发 | 1（全局单命令槽） | 1（advisory lock） | 1（队列） |
| Stars | 0 | 72 | 5913 |

三个项目的共同事实：都驱动**用户真实登录的 chatgpt.com 会话**，所以账号侧的记忆、历史、搜索、Deep Research 天然生效——这正是本项目 3.4 那条硬要求唯一的现成解法。

## 四条路线

### A. DSH Provider 接入

零代码：配 `openai-chatgpt` 套餐路由（[登录设计](../plans/2026-11-22-chatgpt-sign-in.md)），建一个普通模型 Bot。

- 得到：成员身份、群聊、点名、DS Bot 记忆与会话，全部现成。
- 失去：ChatGPT 账号的个人记忆、历史会话检索。官方订阅授权只覆盖推理，不含会话与账号上下文。
- 判断：满足 3.1/3.2/3.3，**不满足 3.4**。可作为兜底与对照组，不能作为主路线。

### B. 独立顾问 MCP 服务接入

把 `ask_chatgpt`（AMC 的 `wca-mcp`）或 `chatgpt-use agent-mcp` 挂成 Bot 的 MCP 工具。DS Bot 已支持按 Bot 配 MCP 特性包。

- 得到：原生认知（真实网页会话）、PDF/图片附件、一问一答。
- 失去：**成员身份**。ChatGPT 是 Bot 手里的一个工具，不能在群里被点名、没有自己的 Session 与发言身份。若用一个模型 Bot 包一层，就变成两跳：延迟翻倍、外层模型可能改写内层回答。
- 判断：满足 3.2/3.3/3.4，**不满足 3.1**。适合当 C 的临时替身做效果验证。

### C. 独立 ChatGPT Web 成员适配（推荐）

**落地形态：自定义 ACP 代理。** 依据在 DS Bot 现有代码：

- 路由前缀 `local-acp-`，`engineOf` 对自定义代理直接返回 `{ kind: 'acp', command, args, custom: true }`（[engines.js:189](../../ds-bot/src/host/local-agents/engines.js#L189)、[:511-517](../../ds-bot/src/host/local-agents/engines.js#L511-L517)）。
- 用户在「设置 → 本地代理」加一条名字/命令/参数即可，无需新代码（[engines.js:546](../../ds-bot/src/host/local-agents/engines.js#L546) 的 `validateCustom`）。
- 代理只需实现 ACP 的最小面：`initialize`、`session/new`、`session/prompt`、`session/cancel`、`session/update`（`agent_message_chunk`）。`agentCapabilities` 可省略，MCP 能力缺失会走探测降级（[acp.js:211-227](../../ds-bot/src/host/local-agents/acp.js#L211-L227)）。
- 成为 Bot 后自动获得：成员身份、私聊与每个群独立 Session、@点名、审批卡、DS Bot 记忆（`bot_remember` / `bot_recall`）。

桥接进程要做的事只有三件：ACP 会话 ↔ ChatGPT 会话绑定；把 prompt 送进 composer 并提交一次；把回复按 `agent_message_chunk` 吐回去。

两种承载方式：

| | C1 外部 Chrome + 扩展 | C2 自带 Chromium 配置 |
| --- | --- | --- |
| 复用 | AMC 的桥几乎照搬 | CoS 的 `persist:` 浏览器宿主做法 |
| 用户成本 | 装扩展、Chrome 常开 | 一次登录，之后无感 |
| 延迟 | 扩展 alarm 最短 1 分钟 | 2 秒级轮询 |
| 结论 | 起步验证用 | 目标形态 |

- 判断：四条路线里唯一同时满足 3.1–3.4 且宿主零改动的一条。风险全部集中在「网页自动化」本身。

### D. 官方插件及双向事件通信

ChatGPT 侧 custom MCP app（CoS 与 chatgpt-use `mcp` 都是这个形态）+ 公网隧道或 Secure Tunnel。

- 前提：付费计划 + 工作区允许自定义 MCP；每次工具调用还有一次人工批准弹窗（除非设置「始终允许」）。
- 方向：用户必须在 ChatGPT 里先开口，DS Bot 无法发起。ChatGPT 也没有回调 DS Bot 的通道，"双向事件" 实际是单向轮询。
- 判断：满足 3.4，**不满足 3.1 与「DS Bot 唯一入口」**。可作为给 ChatGPT 读取工程背景的**补充**，不作为成员路线。

## 路线矩阵

| 要求 | A Provider | B MCP 工具 | C Web 成员 | D 官方插件 |
| --- | --- | --- | --- | --- |
| 正式成员 + 点名发言 | 是 | 否 | **是** | 否 |
| 双向咨询（可追问） | 单向 | 一问一答 | **是** | 需用户先开口 |
| 资料交换 | 仅文本 | PDF/图片 | **是** | 受工具面限制 |
| 个人记忆 / 历史 / 原生搜索 | 否 | 是 | **是** | 是 |
| DS Bot 唯一工作入口 | 是 | 是 | **是** | 否 |
| 官方支持 | 是 | 否 | 否 | 是（MCP 本身） |
| DS Bot 宿主改动 | 无 | 无 | **无** | 无 |

## 可直接复用的模块

| 需求 | 复用来源 | 具体位置 |
| --- | --- | --- |
| 提交一次、幂等、去重 | ask-my-chatgpt | `chatgpt_chrome_bridge.py` 的 permit + `explicit:`/`auto:` 指纹 + 30 分钟窗口 |
| 会话绑定与续接 | ask-my-chatgpt | `conversation_url` 强校验（只收 `https://chatgpt.com/c/…`）、`session_key` 回填 |
| 只读恢复（绝不重发） | ask-my-chatgpt | `read_chatgpt_conversation` 路径 |
| PDF 送进 composer | ask-my-chatgpt | CDP `DOM.setFileInputFiles` + 卡片名/数量校验 |
| 失败语义与收据 | chatgpt-use | `submitted: no/yes/unknown`、`incomplete` vs `cancelled` vs `cancel_requested`、exit code 表 |
| 从会话记录读回复 | chatgpt-use | `GET /backend-api/conversation/<id>` 走 `current_node` 父链，`end_turn` + `finish_details` 定稿 |
| 限流冷却 | chatgpt-use | `throttle.json` 账号级冷却 + 节流预警 |
| 回合结束权威信号 | chat-on-steroids | `end_turn && finished_successfully`；"Silence is not completion" |
| 换 chat 不断线 | chat-on-steroids | Compact & Resume + resume-gate |
| 自带浏览器配置 | chat-on-steroids | `persist:cos-browser` 独立 profile |

不可直接复用的部分：三个项目的扩展/`chrome-use` 驱动层都与「外部 Chrome」绑死；DS Bot 是 Electron，要么走 C1（外部 Chrome + 扩展），要么按 C2 用 `BrowserWindow` + `webContents.debugger` 重写发送、点击、传文件三件事。

## 已知约束（必须让用户看到）

1. **单窗口、并发 1。** 三个项目都靠一把锁把浏览器钉在一条会话上。翻译官与技术顾问在同一群同时被点名时必须自己排队串行，不能并行。
2. **两个角色共享同一账号。** ChatGPT 的账号级记忆不区分角色，只能用 Project-only memory 或独立会话收窄；这与「保留既有个人记忆」直接冲突。
3. **延迟。** AMC 走 `chrome.alarms`，最坏 60 秒；chatgpt-use 与 CoS 是 2 秒级轮询，但没有 token 级流式，只能按轮询分块假装流式。
4. **网页一改就要跟着改。** 三个项目都在处理同一批脆弱点：composer 选择器、模型选择器、提交回执、完成信号。chatgpt-use 的模型选择器已经坏过两次。
5. **非官方。** 三个项目的 README 都写了同样的话，chatgpt-use 原话是 "OpenAI's Terms prohibit programmatically extracting Output and bypassing rate limits"，CoS 写 "not a public ChatGPT automation API"。真实账号试验须先由用户确认授权依据。

## 建议的下一步（都不触碰真实账号）

1. 写一个 ACP 骨架代理（`initialize` / `session/new` / `session/prompt` / `session/cancel`），内部先接一个**离线 fixture 传输**：把预录的 ChatGPT 问答按 `agent_message_chunk` 回放。
2. 用它在隔离 DS Bot 里建两个 Bot，验证成员身份、群聊点名、两个角色切换、审批与记忆是否如预期工作。这一步不需要任何 ChatGPT 账号。
3. 骨架通过后，再决定是否把传输换成 C1（复用 AMC 桥）或 C2（自带 Chromium）。这一步之前应先做条款与授权判断。

## 与上一轮方案的关系

上一轮评估的是 `dsh-chatgpt-web`（DSH Provider bundle + 浏览器扩展 + DOM）。本轮把结论修正为：**成员身份不需要 Provider，ACP 代理就能拿到**，这让宿主改动从「写一个 DSH LLM adapter」降到零。协议层也可以从纯 DOM 刮取改为「DOM 提交 + 会话记录读取」，这是 chatgpt-use 与 CoS 已经验证过的更稳做法。
