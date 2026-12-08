# ChatGPT Web Adapter

把"用户真实登录的 chatgpt.com 会话"变成一个 DS Bot 的正式成员：翻译官、技术顾问这类 Bot 用 DS Bot 现成的 **自定义 ACP 代理**入口接入，因此成员身份、私聊、每个群一个独立 Session、@点名、审批卡、记忆全部由宿主供给，本适配器一行宿主代码都不需要。

## 边界（先划清）

**它负责**：

- ACP 的服务端面：`initialize`、`session/new`、`session/load`、`session/prompt`、`session/cancel`、`session/close`。
- ACP 会话 ↔ 一条 ChatGPT 会话的绑定，及其持久化与重启恢复。
- 咨询请求的排队（一次只发一条）、取消、超时、失败语义。
- 出站守卫：私聊摘要不跨会话、内部辅助调用不外发、团队 MCP 不接收。
- 运行状态（结构化日志）。

**它不负责**：

- 成员身份、群聊、点名、审批、记忆 —— 宿主的事。
- 浏览器怎么点、怎么读 DOM —— 传输层的事，通过 `ChatTransport` 接口隔离。
- DSH Provider、DS Bot 内部状态 —— 完全不碰。

```
DS Bot  ⇄ ACP (stdio, JSON-RPC)  ⇄  本适配器  ⇄  ChatTransport  ⇄  浏览器/扩展
```

## 快速开始

```sh
cd chatgpt-web-adapter
node --test          # 23 个测试，全部离线，不碰账号
node bin/chatgpt-web-acp.mjs   # 直接跑，默认 fixture 传输，什么都不会发出去
```

在 DS Bot 里接：**设置 → 本地代理 → 新增**，填

- 命令：`node`（或 node 的绝对路径）
- 参数：`<本目录>/bin/chatgpt-web-acp.mjs --config <本目录>/adapter.json`

给翻译官和技术顾问各建一个普通 Bot，路由选这条自定义代理。两个 Bot 会各自拿到独立的 ACP 会话，互不共享。

`adapter.json` 举例（自定代理不支持配置环境变量，参数里的 `--config` 是最可靠的方式）：

```json
{
  "transport": "fixture",
  "statePath": "C:/Users/LH/.chatgpt-web-adapter/state.json",
  "logPath": "C:/Users/LH/.chatgpt-web-adapter/adapter.log",
  "bridge": { "url": "http://127.0.0.1:8791", "pollMs": 250 }
}
```

接真实浏览器前把 `"transport"` 改成 `"bridge"`，并把 `CWA_BRIDGE_URL` 指向你启动的本地桥；在那之前，一切都在本进程内回放，不会向 chatgpt.com 发出任何请求。

## 配置

环境变量优先，也可用 `--config <path>` 指向 JSON。默认值刻意保守：**默认 fixture，不会花掉账号的下一条消息**。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CWA_TRANSPORT` | `fixture` | `fixture` 离线回放；`bridge` 接本地桥；`cdp` 驱自管浏览器 |
| `CWA_STATE_PATH` | `~/.chatgpt-web-adapter/state.json` | ACP 会话 ↔ 会话 URL 的绑定 |
| `CWA_FIXTURE_PATH` | 无 | fixture 剧本路径 |
| `CWA_PROFILE_DIR` | `~/.chatgpt-web-adapter/browser` | CDP 浏览器自己的 profile（登录一次，长期复用） |
| `CWA_BROWSER_PATH` | 自动查找 | 指定 chrome/msedge/brave 可执行文件 |
| `CWA_HEADLESS` | `0` | 保持 0：headless 过不了 chatgpt.com 的挑战页 |
| `CWA_POLL_MS` | `2000` | CDP 轮询间隔 |
| `CWA_THROTTLE_PATH` | `~/.chatgpt-web-adapter/throttle.json` | 账号级冷却记录 |
| `CWA_BRIDGE_URL` | `http://127.0.0.1:8791` | 本地桥地址 |
| `CWA_BRIDGE_POLL_MS` | `250` | 事件轮询间隔 |
| `CWA_STRIP_PRIVATE_BRIEF` | `1` | 剥离群首回合注入的私聊摘要 |
| `CWA_INTERNAL_MARKERS` | 见下 | JSON 数组，内部调用的前缀标记 |
| `CWA_STREAMING` | `0` | 1 = 把浏览器快照当增量转发（DOM 快照不可信，默认关） |
| `CWA_TURN_TIMEOUT_MS` | `180000` | 单轮超时 |
| `CWA_LOG_LEVEL` | `info` | `error`/`warn`/`info`/`debug` |

## 三条隔离保证

### 1. 私聊摘要不进别的会话

DS Bot 在成员**首次**在某群发言时注入一份私聊 brief（`context-pack.js` 的 `formatOwnChatBrief`，最近 10 条）。对模型 Bot 那是一致性，对网页顾问就是串味：私聊原文会进群会话、并落进账号历史。适配器在 `guard.js` 里按前后导语识别并整段剥离，日志留 `private-chat brief stripped`。

### 2. 团队 MCP 不接收

DS Bot 会给每个本地代理传 `mcpServers`。适配器 `initialize` **不声明** `mcpCapabilities`，`session/new` 接受参数但**不连接**，只记一条 `mcp servers ignored`。这样宿主只探测一次（第一个模式就成功），不会反复降级，团队工具也不会出现在第三方聊天里。

### 3. 内部辅助调用不外发

宿主自己的家务事不该花掉账号的下一条消息。**哪些真会到达适配器**是照着宿主源码确认的，不是猜的：

| 宿主调用 | 会不会到达适配器 | 依据 |
| --- | --- | --- |
| kickoff 问候 | 会 | `[Bot team setup]` |
| 上下文管家压缩决策 | 会 | `steward.js` 的 `STEWARD_SYSTEM` 首句 |
| 记忆审查（个人 / 群） | 会，适配器就地作答 | `memory.js botShot`：本地代理走 `localAgentAsk`，开一个一次性 ACP 会话 |
| 学到技能 / 改 AGENTS.md 的一次性调用 | 会 | `learning.js` 的 `skillSystem` / `agentsSystem` |
| 会话标题、压缩摘要 | 不会 | `adapter.js` 里本地生成 |
| `aside`、`auto-review` | 不会 | `adapter.js` 直接抛 `INVALID_REQUEST` |

kickoff、管家、学技能这几类返回 `stopReason: "refusal"`，传输层一次都不调用。要加自己的标记，写进 `CWA_INTERNAL_MARKERS`。

**记忆审查是就地作答，不是拒**：宿主每轮结束后都会跑一次审查，而 refusal 在宿主眼里是"审查失败"——按 30 s / 120 s / 600 s 重试，每次重试又开一个一次性 ACP 会话；在我们这条路上，一次重试就是账号里多出一个真对话（实测一下午多了三个）。审查本身的协议就是 JSON，所以适配器直接回 `{"changes":[]}`：宿主记成"已审过"，推进游标，不再重试，浏览器一次都不碰。代价是这个 Bot 的长期记忆不会由审查自动维护，它要记的东西得自己写。

## 会话与恢复

- 每个 ACP 会话第一次成功咨询后绑定 `https://chatgpt.com/c/<id>`，写进 `state.json`（0600）。
- 之后的轮次带同一个 URL 继续，不新建会话。
- 重启后宿主用 `session/load` 带原 ACP 会话 id 恢复，绑定原样回来（测试里就是这么验的）。
- 未知 id 的 `session/load` 直接报错，不编造会话；宿主会退回 `session/new`。

## 失败语义

| 情况 | 处理 |
| --- | --- |
| 取消 | `stopReason: "cancelled"`，绑定保留，下一轮继续 |
| 超时 | 同上，日志记 `turn timed out` |
| 发送前失败 | 抛 `CONSULTATION_FAILED`，会话状态不变，可重试 |
| 发送后失败/结果未知 | 抛 `CONSULTATION_UNCERTAIN`，状态置 `uncertain`，**绝不重发** |
| 空答复 | 抛 `EMPTY_ANSWER`，状态置 `uncertain` |
| 无绑定却收到答复 | 抛 `CONVERSATION_MISSING` |
| 页面不是这一轮该用的对话 | 一个字都不打，抛 `CONVERSATION_LOST` / `CONVERSATION_NOT_NEW`（chatgpt.com 会把导航弹回原对话，照打就是把 A 的话写进 B 的历史） |

## 传输层接口

```js
transport.generate({ requestId, sessionId, conversationUrl?, prompt }, signal) // AsyncIterable<TransportEvent>
transport.abort(requestId)   // Promise<void>
transport.dispose()          // Promise<void>
```

事件：`state`（navigating/ready/sent/generating）、`session-ready`、`delta`、`complete`、`aborted`、`error{code,message,afterSend}`。

已实现四种：

- `FixtureTransport`：剧本回放，`echoPrompt` 能把"传输层实际收到什么"原样吐回来，用于证明守卫有效。
- `BridgeTransport`：HTTP 轮询本地桥，契约见 `src/transport/bridge.js` 文件头：`/v1/generate`、`/v1/events`、`/v1/abort`、`/v1/health`。
- `ExtensionTransport`：**推荐路线**。适配器进程自己起本地 hub，浏览器插件连回来；DOM 操作发生在你自己平时用的那个浏览器里，登录态就是你已经登录好的那个，不需要再单独登录。
- `CdpTransport`：备选路线。适配器自己启动一个独立 profile 的 Chromium，用 CDP 驱动，不装扩展、不进 DS Bot 主进程。

## 扩展传输：你自己的浏览器

```json
{ "transport": "extension", "extension": { "port": 8791 } }
```

插件没法自己监听端口，所以极性反过来：**适配器起 hub，插件主动连**。

```
适配器进程 ──(/v1 客户端)──> hub :8791 <──(长轮询 /ext)── 浏览器插件
                                                        └─ content script 操作页面 DOM
```

分层与理由：

1. **hub 由适配器托管**（`src/extension/hub.js`）。它对你暴露的就是 `bridge.js` 那四个 `/v1` 端点，所以适配器用已经测过的 `BridgeTransport` 驱动它，别的驱动进程想接也不用第二套协议。
2. **网络在 service worker，DOM 在 content script**。content script 自己 fetch `127.0.0.1` 会被页面 CSP 拦，所以它把事件交给 worker 转发；页面操作则必须在 content script 里，因为只有它看得见 DOM。
3. **页面逻辑只有一份**。`src/browser/chatgpt-page.js` 的 `pageApi()` 是自包含函数：CDP 用 `toString()` 把它塞进页面，插件把它编译进 content script。改"写入—读回—只点一次"只改这一处，`npm run check:extension` 会在 `extension/page-lib.js` 落后时报错。
4. **web 页面不能驱动这个端口**。带非 `chrome-extension://` Origin 的请求直接 403，免得随便哪个标签页就能让你的浏览器发消息。

**发送这一步不认"点过就算"**：先等按钮真正可用（受控输入框常晚一拍才放开），再点一次，点完必须拿到证据——新气泡、出现 Stop、URL 变化、输入框清空，四者之一。拿不到证据就分两种，因为差别决定能不能重试：

| 现象 | 返回 | 能不能重试 |
| --- | --- | --- |
| 输入框里还是原来那段文字 | `send-ignored` | 能，什么都没发 |
| 输入框变了但没有其它证据 | `send-uncertain` | 不能，结果未知 |
| 按钮一直灰着 | `send-disabled` | 能 |

输入框里文字没动时，会换一个候选按钮再点一次然后才判（第一次点到错按钮的场合）；点击之前的插入会重试一次，处理"页面还在水合、React 起来后把输入框重置掉"的竞态。证据窗口 10 秒，比人眼慢一点没关系，比误判成"已发送"便宜得多。

同理，`chatgpt.com` 打不开某个会话（页面自己显示"无法加载此会话"）时返回 `CONVERSATION_UNAVAILABLE` 并且**一个字都不输入**；会话 id 的字符集收紧了，`https://chatgpt.com/c/<上面的id>` 这种占位符在传参阶段就被拒绝，不会再去导航。

**停止也要求证据**。点一次 Stop，然后确认停止控件真的消失；不行就换一个候选再点一次（停止不会发消息，重复点是安全的）。`aborted` 事件带 `stop` 字段，`stop.ok` 为假就说明页面可能还在写。停止按钮的标签是本地化的，选择器同时认 `data-testid`、英文 `Stop` 和中文 `停止 / 中止`。

装插件（一次性）：Chrome 打开 `chrome://extensions` → 打开"开发者模式" → "加载已解压的扩展程序" → 选 `chatgpt-web-adapter/extension`。

自己测一轮，不用 DS Bot：

```sh
node chatgpt-web-adapter/dev/extension-turn.mjs              # 只验证插件连上没有，绝不打字
node chatgpt-web-adapter/dev/extension-turn.mjs --send "用一句话解释 CAP 定理"
```

`--send` 之前想先看连接状态，浏览器打开 `http://127.0.0.1:8791/`，那页会显示插件有没有连上、要驱动哪个标签、还有几轮在排队。

插件弹窗里有两个不动手就能用的东西：

- **read the page (sends nothing)**：只读当前标签，回报 `hasComposer` / `hasSend` / `conversationId` / `login` / `limited` / `challenge`，用来确认选择器在你的页面上还认得出来。
- **open a dedicated tab**：开一个专用 ChatGPT 标签并钉住，适配器只驱动这一个，不抢你正在看的会话。

## CDP 传输：适配器自己的浏览器

```json
{ "transport": "cdp", "browserPath": null, "headless": false }
```

行为：

1. 自动找 Chrome / Edge / Chromium / Brave（`src/browser/find-browser.js`），`--remote-debugging-port=0` + `--user-data-dir=<profile>` 启动；已在跑的同一 profile 会直接 reattach，不再开第二个。
2. **首次必须用可见窗口登录一次**。实测：headless 访问 chatgpt.com 会停在 Cloudflare 的"请稍候…"挑战页，headed 才能正常进登录页。未登录时传输层返回 `LOGIN_REQUIRED`，不输入、不提交。
3. 提交前先写入并**读回比对**（分块 `insertText`，长度/空白归一后一致才算成功），失败就是 `COMPOSER_REJECTED`，绝不半截提交。
4. 发送按钮**只点一次**；点下去之后一切失败都是 `afterSend: true`。
5. 完成判定只认 `/backend-api/conversation/<id>` 的 `current_node` 父链：遇 `user` 停、跳 `weight=0`、跳 `thoughts/reasoning_recap`，`end_turn === true` 才算答完；`interrupted` / `max_tokens` 是失败，不是答复。
6. 取消：点一次 Stop，然后报 `aborted`，不会把半截内容当回复。
7. 账号级冷却：页面出现限流文案就记一次，5 → 15 → 30 分钟递增，运行中的冷却窗口只延长不缩短，一小时无命中重新起算。

冒烟（不输入、不点击，只验证浏览器与页面）：

```sh
node chatgpt-web-adapter/dev/cdp-smoke.mjs /tmp/cwa-profile --headed
```

实测（2026-12-08，本机 Chrome）：

| 模式 | 结果 |
| --- | --- |
| headless | CDP 通路正常，但页面停在 `请稍候…` 挑战页（`challenge: true`） |
| headed | 正常加载，`loginForm: true`（未登录 profile），无挑战 |

## 已知限制

1. **并发 1**。串行队列，两个角色同群同时被点名时排队。
2. **无 token 级流式**。浏览器 DOM 快照不是可信的追加流，默认只在完成时发一次完整答复。
3. **无图片**。`promptCapabilities.image: false`，避免悄悄丢掉用户的截图。加图片要先有上传路径。
4. **共用账号**。两个角色共用同一个 chatgpt.com 账号，账号级记忆不区分角色。
5. **网页会变**。选择器与判定逻辑属于传输层，是长期维护面。
6. **条款**。三个参考项目都明说这是对真实登录会话的自动化，不是官方接口。是否开真实传输由使用者决定。
7. **扩展通路三条都已真机验证**（2026-12-08，用户自己的登录态）：续接真实会话、新会话（`session-ready` + 新 id）、取消（`stop.ok: true`，点到 `aria-label="停止"` 后 `stop-hidden`），每次都是 `submissions: 1`。仍未验的只剩接进 DS Bot 后的群内实测。

## 桌面端验证

`dev/desktop-check.mjs` 沿用 ACP 顾问 fixture 的测试方法：Playwright 起真实桌面版、隔离 HOME/APPDATA/`DS_BOT_HOME`、仓库自带 mock 模型、`/api/bot` 建 Bot 与群、真实 composer 发消息，App 全程只允许回环网络。差别只有一处 —— 自定义本地代理换成**真正的适配器**，并且 fixture 传输把收到的每条 prompt 写进 `adapter-calls.jsonl`，所以"到底发出去什么"是可证的。

```sh
node chatgpt-web-adapter/dev/desktop-check.mjs          # 仓库根执行
node chatgpt-web-adapter/dev/desktop-check.mjs . /tmp/run-1   # 指定仓库与运行目录
```

2026-12-08 一次通过的证据（Electron 44.7.0 / Node 24，入口日志见 `PASS_ADAPTER_LIFECYCLE`）：

| 断言 | 实测 |
| --- | --- |
| 宿主确实注入私聊摘要 | 群首轮 prompt 15801 字符，含 `PROBE_TRANSLATOR_PRIVATE1` |
| 适配器 剥离后 | 传输层收到 15494 字符，无 brief 头、无私聊 marker |
| 独立会话 | 4 条 ACP 会话，各自绑定一条 `/c/…` |
| MCP | 只探测 `http` 一次，4 次全部接受、0 次拒绝（fixture 对照组是 http+stdio 两次失败） |
| 重启 | 4 条全部 `session/load` 恢复原会话 id |
| 取消 | 私聊 composer Stop、群 composer Stop 各一次，`cancelled`、无多余答复、之后继续可用 |
| 内部调用 | 14 次传输调用中 0 条是管家或 kickoff |

## 参考来源

| 抄了什么 | 来源 |
| --- | --- |
| 一次性许可 / 指纹去重 / 只读恢复 / PDF 入 composer | ask-my-chatgpt |
| `submitted: no/yes/unknown`、`incomplete` vs `cancelled`、账号级冷却 | chatgpt-use |
| `end_turn && finished_successfully` 作为唯一完成信号、Compact & Resume | chat-on-steroids |
| 桥协议形状（seq、afterSend、stage、canonical `/c/` URL）、uncertain 边界 | dsh-chatgpt-web |
| Electron 内建浏览器里驱动 composer 与读回复 | codex-clippy |

## 传输层实现清单（下一阶段照抄的位置）

已核对过的原文位置，写传输时不用再翻一遍：

| 要做的事 | 抄这里 |
| --- | --- |
| 桥端口与握手 | `chat-on-steroids/src/shared/browser-bridge.ts:2`、`dsh-chatgpt-web/src/index.ts:15`（`127.0.0.1:8765` + 单 WS） |
| 桥鉴权 | `dsh-chatgpt-web/src/bridge-server.ts:165-168`（Origin 必须是 `chrome-extension://<id>`） |
| 心跳 | `dsh-chatgpt-web/src/bridge-server.ts:76,236-246`（15 s ping，2× 超时 terminate） |
| seq 严格递增 | `dsh-chatgpt-web/src/protocol.ts:125-131` |
| composer 选择器 | `chatgpt-use/src/channel.rs:489-493`、`chat-on-steroids/extension/chatgpt-dom.js:2092-2107` |
| 发送按钮 / 停止按钮 | `chatgpt-use/src/channel.rs:566-592`、`chat-on-steroids/extension/chatgpt-dom.js:45-48` |
| 只提交一次 | `ask-my-chatgpt/src/web_content_agent/chatgpt_chrome_bridge.py:1025-1038`（一次性 permit）+ `:331-360`（指纹 `explicit:`/`auto:`，30 分钟窗口） |
| 提交后的歧义判定 | `chatgpt-use/src/channel.rs:2059-2107`（Enter 之后一切失败都是 Ambiguous，不再重试） |
| 完成判定 | `chat-on-steroids/extension/fiber.js:1823-1830`（`phase==='final_answer' && turn.status==='complete'`）；`chatgpt-use/src/channel.rs:629-673` 的 stop/tool_active 判据 |
| 从记录读答复 | `chatgpt-use/src/channel.rs:868-928`（`/backend-api/conversation/<id>` + `current_node` 父链，遇 `user` 停） |
| 三态失败 | `chatgpt-use/src/receipt.rs:15-41,162-167`（`submitted: no/yes/unknown`，Unknown 只由提交步骤产生） |
| 取消 | `chatgpt-use/src/channel.rs:2386-2433`（点 stop 后以记录 `finish_details.type=='interrupted'` 为确认，20 s 未确认即 `cancel_requested`） |
| 限流冷却 | `chatgpt-use/src/throttle.rs:27-31,54-63`（5/15/30 分钟递增，`until` 永不缩短） |
| 附件走 CDP | `ask-my-chatgpt/chrome_extension/service-worker.js:410-432`（`DOM.setFileInputFiles`）+ 卡片校验 `chatgpt-submission.js:75-96` |
| 附件走 DataTransfer | `chat-on-steroids/extension/chatgpt-dom.js:3448-3502` |

一个可以完全绕开 DOM 的思路：`codex-clippy/src/chatgpt-page-client.cjs:147-172` 直接在页面上下文 `fetch('/backend-api/f/conversation')` 读 SSE，不点按钮。代价是它不产生正常的 UI 状态，属于另一条产品路线。

参考快照在 `E:\agent\source\bot研究\`（另有一份 `E:\agent\tmp\ds-bot-chatgpt-advisors-2026-12-08\`）。
