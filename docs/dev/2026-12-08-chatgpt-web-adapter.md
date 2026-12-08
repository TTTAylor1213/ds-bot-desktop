# ChatGPT Web 顾问适配器：设计

- 日期 2026-12-08。对象：`chatgpt-web-adapter/`（本仓库新增的独立组件）。
- 决策依据：`2026-12-08-native-chatgpt-feasibility.md`、`2026-12-08-chatgpt-advisor-routes.md`。
- 宿主动作：无。适配器只使用已有的"自定义本地代理"扩展点（`local-acp-<id>`）。

## 决策

1. **入口用 ACP 自定义代理**，不是 DSH Provider，也不是 MCP 工具。这样翻译官、技术顾问拿到的是正式成员身份：私聊、每个群一个独立 Session、@点名、审批卡、记忆，全部现成。
2. **适配器与宿主解耦**。它是一个独立进程、独立包，通信只有 ACP 的 stdio JSON-RPC。通信层再往下拆成 `ChatTransport` 接口，浏览器怎么驱动不进入 ACP 面。
3. **默认 fixture 传输**。没有显式配置就不会有任何内容发往 chatgpt.com，避免误触发花掉账号的下一条消息。
4. **串行处理**。浏览器一次只能被一条会话占用；排队是特性，不是缺陷。

## 三层接口

```
DS Bot ──ACP(stdio)──> AcpServer ──> AdvisorAgent ──> ChatTransport ──> 浏览器
                                        │
                                   SessionStore(state.json)
```

### ACP 面（服务端实现的方法）

| 方法 | 行为 |
| --- | --- |
| `initialize` | 返回 `agentCapabilities`：不声明 `mcpCapabilities`，`promptCapabilities.image: false`，`sessionCapabilities.close: {}` |
| `session/new` | 建 ACP 会话；接受并忽略 `mcpServers` |
| `session/load` | 只恢复 `state.json` 里存在的绑定，未知 id 报错 |
| `session/prompt` | 守卫 → 排队 → 传输 → `session/update` 一条完整答复 → 返回 `stopReason` |
| `session/cancel`（通知） | abort 当前轮 + 传输层 abort，返回 `cancelled` |
| `session/close` | 释放内存会话，保留绑定 |
| `session/set_mode` / `set_model` / `set_config_option` | 接受空返回（未声明能力，合规客户端不会发） |

### Transport 面

`generate(request, signal)` 返回事件流；事件必须经过 `validateEvent`。完成判定只认 `complete`，不认 `delta`。

### 状态文件

```json
{ "version": 1,
  "sessions": { "acp-…": { "cwd": "…", "conversationUrl": "https://chatgpt.com/c/…",
                           "status": "ready|uncertain", "lastTurnAt": "…", "lastAnswerChars": 123 } } }
```

原子写（tmp + rename，0600）。读不出来时记 warn 并从空开始，而不是覆盖。

## 出站守卫（本设计的重点）

宿主有两类文本不该进真实会话：

1. **私聊 brief**：`context-pack.js:479 formatOwnChatBrief` 在成员首次进群时注入最近 10 条私聊，`groups.js:921` 生成、`groups.js:3671` 拼在首轮 prompt 前。
2. **内部辅助调用**：kickoff 问候、上下文管家（`steward.js:31 STEWARD_SYSTEM`）、记忆审查、模型探测（不产生 prompt）。

适配器在 `guard.js` 里处理：brief 按前后导语整段剥离；记忆审查就地回 `{"changes":[]}`（协议本来就是 JSON，空变更列表合法）；其余内部调用 `refusal`。两者都只写日志，不改宿主。

**为什么记忆审查要作答而不是拒**：宿主每轮结束都会跑一次审查，refusal 在宿主眼里是"审查失败"，按 30 s / 120 s / 600 s 重试，每次重试又开一个一次性 ACP 会话，于是账号里每次多出一个真实对话。实测：翻译官配好一个下午，ChatGPT 侧栏多了三个「记忆审查 JSON」标题的对话，每个都是 3.3–3.6k 字符的审查文本换回来 31 字符的答复。作答之后宿主推进游标、记成已审过、不再重试，浏览器一次都不碰。

**为什么放在适配器而不是宿主**：宿主侧剥离会改变模型 Bot 的一致性行为（那份 brief 对模型 Bot 是有意的），而这是顾问专属问题。宿主侧的"按 Bot 关审查"要动 Bot 记录和设置界面，是另一件事。

**残余风险**：记忆审查发给本地代理时的 prompt 来自 `local-agents/adapter.js:2297 ask()`，文本由调用方拼装，不带结构化 origin。前缀标记是内容匹配，宿主改文案就会失效——失效的表现不是报错，而是审查重新变成真实对话，所以升级宿主后要复查一次审查是否还就地作答。长期方案是 ACP prompt 的 `_meta` 带 origin，需要宿主改动，单独立项。

## 验证

`node --test` 58 项，全部离线：

- initialize 不声明 MCP / 不收图片；
- `session/new` 带 `mcpServers` 被忽略且成功；
- 私聊 brief 被剥离（用 `echoPrompt` 证明传输层收到的原文）；
- 两个角色各自独立会话，续接不新建；
- kickoff 返回 `refusal` 且传输层零调用；
- 记忆审查返回 `end_turn` + `{"changes":[]}`，且那条一次性会话里只有这一块（真发出去的话拿到的是 fixture 的 echo）；
- 取消返回 `cancelled`，会话继续可用；
- 进程重启后 `session/load` 恢复同一会话 URL；
- 未知会话 `session/load` 报错；
- 发送前/发送后失败语义、超时、空答复、非法 URL。

桌面上，宿主侧已由 `9623ad9a8` 的一次实测确认：两个普通 Bot 共用同一自定义 ACP 代理、各自独立会话、重启 `session/load` 恢复原 ID、取消后无多余答复（`E:\agent\tmp\ds-bot-acp-advisor-20261208\attempt-8.log`）。本次适配器只补上"内部那层"，宿主侧不需要再验。

## 传输层实现

2026-12-08 落地。决策：**自管 profile 的 CDP 驱动**——不装扩展（避开 MV3 一分钟轮询下限与 host 权限），也不内嵌 DS Bot 主进程（保持适配器独立），浏览器由适配器自己启动。

| 文件 | 职责 |
| --- | --- |
| `src/browser/find-browser.js` | 候选路径（Chrome/Edge/Chromium/Brave）、PATH 兜底、`DevToolsActivePort` 解析、启动参数 |
| `src/browser/launcher.js` | 启动或 reattach（同一 profile 只有一个浏览器）、连 page target、封装页面动作 |
| `src/browser/cdp-connection.js` | 最小 CDP 客户端：一 WS、请求 id、事件、`Runtime.evaluate` |
| `src/browser/chatgpt-page.js` | 选择器、注入脚本（写/提交/停止/取会话）、`judgeConversation` 纯函数 |
| `src/browser/cdp-transport.js` | 状态机：导航→就绪→写入→提交一次→轮询记录→完成/取消/失败 |
| `src/browser/throttle.js` | 账号级冷却 5/15/30 分钟，只延长不缩短 |

关键判定照抄参考实现：`current_node` 父链、遇 `user` 停、跳 `weight=0` 与 `thoughts`、`end_turn` 为完成、`interrupted`/`max_tokens` 为失败。写入后读回比对，避免半截提交；发送按钮只点一次，之后一切失败都是 `afterSend: true`。

**真机冒烟**（`dev/cdp-smoke.mjs`，不输入不点击）：headless 模式 CDP 通路正常但页面停在 Cloudflare「请稍候…」挑战页（`challenge: true`）；headed 模式正常加载并显示登录表单。结论：**首次登录必须用可见窗口**，`headless` 保持关闭。

**验证边界**：CDP 通路、浏览器启动/连接、页面状态是真机验证；真实账号的一次完整「写入→提交→读回复→续接」尚未跑（需要登录后手工放行），代码路径由 39 个离线测试覆盖。

## 传输层实现：改走扩展路线

同日追加的决策变更。原先是 C1 的"自管 profile + CDP"，改动理由不是技术不可行，而是**可控性**：自己那个 profile 是隔离的，用户没法在里面停留、观察、插手；而且隔离 profile 等于要重新登录一次已有账号。

新极性：**适配器起 hub（`:8791`），插件主动连回来**，DOM 操作发生在用户平时那个浏览器、那个已登录会话里。

```
适配器进程 ──(/v1 客户端)──> hub <──(长轮询 /ext)── 浏览器插件
                                                 └─ content script 操作 DOM
```

| 决定 | 理由 |
| --- | --- |
| hub 由适配器托管 | 插件没有监听端口的能力，而适配器是普通进程；端口在 `extension.port` 配置 |
| hub 直接说 `/v1` | 适配器用已经测过的 `BridgeTransport` 驱动它；第三方驱动进程想接不用第二套协议 |
| 网络在 SW，DOM 在 content script | content script 里 fetch `127.0.0.1` 会被页面 CSP 的 `connect-src` 拦；页面操作又只有 content script 能做 |
| 长轮询而不是 WS | 零依赖（`bridge.js` 已是 HTTP 轮询），且长轮询本身把 MV3 的 worker 生命周期撑住；另有 `alarms` 兜底 |
| 非 `chrome-extension://` Origin 一律 403 | 回环控制端口不能被随便哪个标签页驱动，否则任何网页都能让你的浏览器发消息 |
| 页面逻辑只有一份 | `pageApi()` 自包含：CDP 用 `toString()` 注入，插件编译进 content script；`npm run check:extension` 挡落后 |

`pageApi()` 的重构代价：原来 5 个字符串脚本（`snapshotScript`/`typeScript`/…）变成"一个自包含工厂 + 两个序列化辅助"。CDP 侧改为 `installScript()` 一次、之后 `callScript(method, args)`；导航会让页面里的 API 消失，所以 `openChatgptPage` 在 `navigate()` 后重置安装标记并在 `PAGE_SCRIPT` 失败时重装一次。

验证：49 项离线测试当时已过（新增 12 项 hub/扩展协议：无人接手 → `EXTENSION_GONE afterSend:false`、发送后消失 → `afterSend:true`、abort 作为命令下发、web Origin 被拒、`BridgeTransport` 端到端、生成文件与源一致）；下一节两个真机问题修完后为 52 项。

## 首次真人运行时暴露的三个问题

用户在真机上跑第二轮（续接）时：文字写进了输入框但没发出去，随后标签页变成"无法加载此会话"。

1. **点到了灰按钮**。受控输入框的发送按钮在文字落入后晚一拍才可用，旧实现取"第一个可见候选"，disabled 时不跳过也不等待，于是点击静默失败——表现就是"文字在、没发"。现改为：等可用候选（3 秒），点一次，然后要求证据（新 user 气泡 / 出现 Stop / URL 变化 / 输入框清空，4 秒）。拿不到证据再分叉：文字还在 → `send-ignored`（没发，可重试）；文字变了 → `send-uncertain`（未知，绝不重发）。点击永不重复，因为第二次点击就是第二条消息。
2. **占位符被当成会话 id**。`https://chatgpt.com/c/<上面的id>` 这种会被旧正则放过，插件照着导航，`chatgpt.com` 就返回它自己的错误页，而那个错误页**仍然有输入框**，于是能继续往里写字。现改为 id 字符集限定 `[A-Za-z0-9_-]+`（`canonicalConversationUrl` 与 `conversationIdFromUrl` 同步收紧），并且页面侧识别错误页（`CONVERSATION_UNAVAILABLE`），在输入前就停。
3. **受控输入框可能不认 `execCommand`**。补一个合成 `InputEvent('input')`，让 React 看到变化；否则按钮会一直灰着，问题 1 的等待逻辑只会如实报 `send-disabled`。

第四次真人运行（取消测试）暴露第四个：**`aborted` 是假成功**。适配器报出取消，内容脚本却没检查停止是否生效——`api.stop()` 的返回值被丢弃，而且 STOP 选择器只认英文标签，用户界面是中文。现在 `stop()` 也要求证据（停止控件消失，最多 2 秒），失败时换一个候选再点一次（停止不会发消息，重复安全），仍失败则把所有可见按钮的 `testid`/`aria-label`/`disabled`/文字一起塞进 `aborted` 事件的 `stop` 字段。同一轮里`TAB_BUSY` 也加上：上一轮没停下时，下一轮不去跟还在生成的答复抢输入框。

测试从 52 增至 53。

第五次运行：新会话路径干净通过（`session-ready` + 新 id + 一次提交 + 正确答复），紧接着的取消测试却在发送这步变成 `SEND_UNCERTAIN`。两个原因：

1. **页面水合竞态**。SW 导航到 `/` 后只等了 400ms 就发令，内容脚本往一个还没水合完的输入框里写字；React 起来后把输入框重置，点击落空，于是"文字变了但没有任何证据"。现在 `type()` 在插入后等 400ms 复核，不一致就重插一次再判——点击之前重试是安全的。
2. **第一个候选按钮点空就不管了**。现在只要输入框文字没动（证明确实没发出去），就换一个候选再点一次，才判 `send-ignored`。

顺带修了 `dev/extension-turn.mjs` 里写死的 `submissions: 1`——它曾在一次什么都没发出去的运行里报"提交一次"，这种自我欺骗比失败更坏。现在它数真实的 `sent` 阶段。

测试从 49 增至 52（`send-uncertain` 归为不可重试、错误页在输入前停、占位符被拒）。

修完后同一晚在用户自己的登录态里跑通一次**续接**：

```
{"ok":true,"phase":"attached","client":{…,"tabUrl":"https://chatgpt.com/c/6b17ca21-…"}}
{"ok":true,"phase":"complete","text":"例如，银行的两台服务器因网络故障无法同步账户余额…"}
{"ok":true,"phase":"summary","outcome":"complete","submissions":1}
```

判定要点：只提交一次；未出现 `session-ready`（续接不宣布新会话）；答复内容真是接着上一轮的 CAP 讨论，不是重新解释一遍——所以"读回的是这条会话的答复"而不是任意文本。

仍未验：接进 DS Bot 后的群内实测。

### 四条不变式的真机结论

| 不变式 | 证据 |
| --- | --- |
| 续接不宣布新会话 | `complete` 接着上文，全程无 `session-ready` |
| 新会话宣布一次 | `session-ready` + 新 id `6b17cdcb-…`，后续 `complete` |
| 取消后页面真的停 | `stop.ok: true`、`clicked.ariaLabel: "停止"`（中文标签）、`evidence: "stop-hidden"` |
| 只提交一次 | 每轮 `submissions: 1`（工具改为数真实 `sent` 阶段后） |

中文界面的那次取消顺带证实了选择器必须本地化：旧表只有英文 `Stop ...`，一个都匹配不上，于是"点了停止"其实点了个空。

## 未决

1. **真实传输**：已选扩展路线并落地，剩下的是真账号整轮（用户登录态下的写入→提交→读回复→续接）与 DS Bot 接线后的群内实测。C2（Electron 内建 Chromium）仍只需实现对 `BridgeTransport` 的四个端点。
2. **附件**：ACP 的 prompt 只有 text/image，`image: false` 意味着截图会被宿主跳过。要支持资料交换，需先在传输层做出上传路径，再把能力声明打开。
3. **记忆审查归零**：适配器现在就地作答（`{"changes":[]}`），宿主不再重试、不建对话。要做到"连调度都不发"得动宿主：按 Bot 的 `memoryReview` 字段 + 设置界面，独立一件事。
4. **群 brief 的长期处理**：若产品决定"顾问在群里就该知道自己私聊的偏好"，把 `CWA_STRIP_PRIVATE_BRIEF` 关掉即可，无需改代码。
