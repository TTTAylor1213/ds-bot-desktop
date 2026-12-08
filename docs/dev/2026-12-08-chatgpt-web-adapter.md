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

适配器在 `guard.js` 里处理：brief 按前后导语整段剥离；内部调用按前缀标记直接 `refusal`。两者都只写日志，不改宿主。

**为什么放在适配器而不是宿主**：宿主侧剥离会改变模型 Bot 的一致性行为（那份 brief 对模型 Bot 是有意的），而这是顾问专属问题。真的需要全局开关时，再在宿主加按路由/Bot 的字段，属于后续可选项。

**残余风险**：记忆审查发给本地代理时的 prompt 来自 `local-agents/adapter.js:2297 ask()`，文本由调用方拼装，不带结构化 origin。前缀标记是内容匹配，宿主改文案就会失效。长期方案是 ACP prompt 的 `_meta` 带 origin——那需要宿主改动，单独立项。

## 验证

`node --test` 23 项，全部离线：

- initialize 不声明 MCP / 不收图片；
- `session/new` 带 `mcpServers` 被忽略且成功；
- 私聊 brief 被剥离（用 `echoPrompt` 证明传输层收到的原文）；
- 两个角色各自独立会话，续接不新建；
- kickoff 返回 `refusal` 且传输层零调用；
- 取消返回 `cancelled`，会话继续可用；
- 进程重启后 `session/load` 恢复同一会话 URL；
- 未知会话 `session/load` 报错；
- 发送前/发送后失败语义、超时、空答复、非法 URL。

桌面上，宿主侧已由 `9623ad9a8` 的一次实测确认：两个普通 Bot 共用同一自定义 ACP 代理、各自独立会话、重启 `session/load` 恢复原 ID、取消后无多余答复（`E:\agent\tmp\ds-bot-acp-advisor-20261208\attempt-8.log`）。本次适配器只补上"内部那层"，宿主侧不需要再验。

## 未决

1. **真实传输**：C1（外部 Chrome + 扩展）与 C2（Electron 内建 Chromium）都只体现在 `BridgeTransport` 的四个端点上。选择与实现属于下一步。
2. **附件**：ACP 的 prompt 只有 text/image，`image: false` 意味着截图会被宿主跳过。要支持资料交换，需先在传输层做出上传路径，再把能力声明打开。
3. **记忆审查归零**：适配器挡得住，但更省的做法是把该 Bot 的自动记忆审查关掉（设置项），两处都做才不浪费一次探测。
4. **群 brief 的长期处理**：若产品决定"顾问在群里就该知道自己私聊的偏好"，把 `CWA_STRIP_PRIVATE_BRIEF` 关掉即可，无需改代码。
