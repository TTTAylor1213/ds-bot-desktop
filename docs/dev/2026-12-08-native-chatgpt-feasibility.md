# DS Bot 接入原生 ChatGPT 可行性研究

- 核查日期为 2026-12-08。本文是待决策的研究报告，现行设计仍以 [DS Bot 文档导航](../README.md) 和 [已定设计](../plans/README.md) 为准。
- DS Bot 基线为 Windows 源码版 `main` 的 `9623ad9a80ca30b1bfe0625b89ef1f50e3e56147`，独立仓库从 `v0.4.6` 派生。观察到 Electron 进程从此 checkout 的 `app/node_modules/electron` 启动，本机安装清单与仓库均指向 DSH 和 DSH LLM `0.2.2-rc.5`，本机 Cordis 为 `4.1.0`。核查范围是进程路径和安装版本，实例内的 Provider、成员、账号权限与历史均未查询。 [本机开发说明](../../LOCAL-DEVELOPMENT.md) · [应用版本钉定](../../app/package.json#L30)
- 网页桥接基线为 `dsh-chatgpt-web` `v0.1.0` 的 `14aa2d5e334161a301ba1a0bd8e5a40f2976aedc`。核查范围包括源码、扩展、文档、测试和公开仓库状态。DSH 接口用 npm 发布包静态比对。原生 ChatGPT 能力按当日公开官方资料核查，账号实际权限未知。 [桥接源码快照][bridge] · [旧版 DSH LLM 包][dsh-old] · [当前 DSH LLM 包][dsh-new]

## 结论

**DS Bot 可以复用现有的 DSH Provider 入口及群聊机制。`dsh-chatgpt-web` 原包需要适配，单靠 Provider 配置和建成员无法完成。** 新版保留 Provider 注册和主轮 `sessionId`。但桥接声明的精确 peer 版本、旧消息块类型，以及对群聊回应目标的判断，均与当前环境不符。最小技术改动落在独立 Provider bundle，现有 DS Bot 群聊与会话仍可作为接入入口。 [桥接包契约][bridge-pkg] · [旧历史序列化][bridge-history] · [桥接目标选择][bridge-session] · [DS Bot 群消息投递](../../ds-bot/src/host/delivery.js#L339) · [当前 DSH LLM 包][dsh-new]

**网页桥接可作为技术样本，真实账号试验须先有明确合规依据。** 它依靠登录后的网页自动提交和提取回复，提取方式直接对应 OpenAI 消费者条款的禁止项。建议先用原生 ChatGPT 人工往返验证两个角色。若要减少手工传递工程背景，优先评估官方 Desktop 本地只读插件。若要能由群组触发，再核查 Dots 与 Slack。 [OpenAI 消费者条款][terms] · [ChatGPT 插件][plugins] · [Dots 可用性][dots]

| 问题 | 本轮判断 |
| --- | --- |
| 能直接兼容当前 DSH 吗 | 精确 peer 版本不匹配，旧 `tool-result` 块与当前 tool-role 消息也不同。Provider 注册 API 保留，适配的范围集中在桥接包的依赖与消息投影。 |
| 仅配置 Provider 和成员可以吗 | 普通自定义 Provider 配置只描述模型端点。这条路线要先安装适配后的 DSH bundle，再配置成员。 |
| 最小变更是什么 | 优先在桥接包内做版本适配和当前轮目标识别。首轮验证复用 DS Bot 的模型成员、群聊和 Session。只处理实际出现的调用参数、上下文和权限问题。 |
| 能保留个人记忆和旧会话吗 | 同一登录账号上的普通新 ChatGPT 会话可能使用账号个性化。桥接未实现切换或读取记忆、查找任意个人会话，也没有作者测试证明与原生使用体验相当。 |
| 能多人多轮吗 | DS Bot 已能投递指定成员和返回文本。先验证明确的用户点名、先后有序的同伴反馈、两轮以上的承接。单桥只有一条浏览器生成通道。 |
| 会话如何隔离和恢复 | 私聊、群和 Bot 分别由 DSH Session 标识，桥接按 Session 映射网页会话。工程迁移、换段和账号级跨聊天记忆另有边界。 |
| 能确保没有工程操作权限吗 | 网页桥接只产出文本。正式验收还需证明角色不能靠模型回退、连接器或消息转成工程调用，且仅能在获准讨论的范围内发表建议。 |
| 风险和替代方案 | 网页路线有明确条款冲突和持续维护成本。人工原生对话成本最低。Desktop 本地插件和 Dots 分别覆盖官方上下文读取及外部讨论的部分能力。订阅登录推理适合普通模型 Bot。 |

## dsh-chatgpt-web 的实际实现

### 调用和完成

1. Cordis bundle 的 patch 插入 `llm-chatgpt-web` 插件行。插件依赖 `llm` 服务，启动回环监听后用 `ctx.llm.registerAdapter` 注册 `chatgpt-web`，模型目录只返回文本模型 `auto`。地址和运行组装写在插件内。普通自定义 Provider 的 OpenAI 兼容 URL 配置缺少这层协议。 [bundle patch][bridge-patch] · [插件入口][bridge-index] · [Adapter][bridge-adapter]
2. Node 插件监听 `127.0.0.1:8765`，外部 Chrome/Chromium 的 MV3 service worker 主动连入。协议用 `hello`、`ping/pong`、`generate`、`abort` 和请求事件。单连接、固定扩展 Origin、`requestId`、事件序号与 JSON 校验共同约束传输。一次只有一个生成请求，插件 FIFO 排队，扩展使用自己创建并记录在 `chrome.storage.session` 的工作标签页。断线按退避策略重连。该桥直接使用普通登录网页，源码里没有 OpenAI API Key 或 Secure MCP Tunnel 的依赖。 [BridgeServer][bridge-server] · [协议][bridge-protocol] · [队列][bridge-queue] · [service worker][bridge-worker]
3. 扩展导航到普通 ChatGPT 首页或已知会话，确认编辑器就绪。content script 填写文本、触发发送、监听 DOM。判断完成需要观察到新回复、Stop 消失、当前回复的完成操作标记出现，以及文本稳定约 700 ms。首内容窗口通常为 30 秒，出现 Stop 后可以继续等待，整体观察上限 10 分钟。DOM 中间变化仅在桥内流转。Adapter 只提交最终纯文本与结束事件，DS Bot 没有持续逐字流。引用链接、来源卡、搜索过程、结果对象和结构化 tool call 没有专门的返回协议。 [content script][bridge-content] · [页面 Adapter][bridge-page] · [Adapter 完成处理][bridge-adapter-final]
4. 工作标签关闭、断线、页面不可用、等待超时、空答复、无会话 URL 都有错误路径。扩展先向本地桥确认已跨入发送边界，再点击发送。送出后出现取消或状态不确定时，桥接把 Session 标为 uncertain，后续重新建会话并根据 DSH 当前历史恢复。确证发送前发现绑定会话不可用时，只允许一次清映射重建。Stop 是尽力取消，不代表撤回已输入的内容或保证网页已停。 [桥接发送与取消][bridge-content] · [Adapter 异常处理][bridge-adapter-final] · [断线与心跳][bridge-server-close]

### 会话和请求语义

- 以真实 DSH `sessionId` 在 `env-paths` 的 `state.json` 中查映射。保存普通 ChatGPT 会话 URL、同步条数、前缀和 system 摘要及 `ready/uncertain` 状态。首次把当前 DSH system 和历史整理为一段可见的用户输入。续接只发未同步后缀。system 变化、历史被裁剪或前缀变化会触发重建并发送当前全量上下文。DSH 是本地记录来源，网页映射只用于续接插件建立的受管对话。默认映射文件不随 DSH Profile 分开，也没有浏览器账号绑定。独立试验须使用独立映射、单个 Host 和固定试验账号。页面正常路径过滤瞬时 `WEB:` 路由。Node 格式校验接受 `/c/<id>`，受管性来自代码维持的映射。续接以 URL 和页面已加载历史为准，未比对网页历史内容。 [SessionManager][bridge-session] · [历史序列化][bridge-history] · [URL 校验][bridge-protocol-url] · [页面会话校验][bridge-page-url]
- v0.1 只支持 `auto`。实际模型由 ChatGPT 网页当前选择或默认决定。DSH 的 `reasoningEffort`、`temperature`、`maxTokens`、`stop` 和 `purpose` 会被拒绝。文本与既有 reasoning、工具调用或结果可按历史文本序列化。图片和不认识的块会报错。传入的工具 schema 没有发送给网页，回答也没有回传 DSH 工具调用。深度思考或搜索可能由网页侧选型、自动判断或用户手动操作触发。桥接没有切换模型、推理档、Search 或 Deep Research 的入口。搜索结果来源和 Deep Research 专用报告也没有结构化回传。 [Adapter 请求契约][bridge-adapter] · [历史序列化][bridge-history] · [官方 ChatGPT Search][search] · [Deep Research][deep-research]
- 页面使用已有 Chrome 登录态，进入普通个人新会话时可能收到平台个性化，这来自账号及会话设置。桥接不读 Memory 设置、不查询侧栏、不抓取原有个人对话。应分别验证已保存偏好、同一网页会话的多轮历史、与起点无关的旧会话引用。官方说明记忆按相关性使用，侧栏搜索是另一个入口。答对一个旧事实无法单独证明完成了历史检索。 [标签页边界][bridge-worker] · [作者说明][bridge-readme] · [ChatGPT 记忆][memory] · [侧栏搜索][history]

### 证据与成熟度

| 证据 | 可以支持的结论 |
| --- | --- |
| 静态源码和测试 | 审阅了 11 个测试文件的 56 个测试用例与 3 个 HTML fixture。覆盖包结构和注册、Origin 和第二连接拦截、协议、完成标记回归、旧回复与重写、队列、取消、存储、重建及工具不下发。测试是本地 fixture、mock transport 或回环服务，并非对真实网页或本机 DS Bot 的验证。 [测试目录][bridge-tests] |
| 作者报告 | 作者在 CachyOS/Arch Linux、DSH Web `0.1.1-rc.2` 和普通登录的 Chrome/Chromium 上报告真实网页多轮、会话分离和切回、完整文本、Stop、重启和失效恢复。记录的 56/56、类型检查、构建、打包 dry-run、隔离 profile 安装注册也均由作者完成。调试日志提到早期截断及一项依赖审计告警，后者没有可定位的当前锁版本或最终审计结果。截断问题有后续源码和回归证据，打包以最新 README 为准。 [最新 README][bridge-readme] · [验收更新][bridge-acceptance] · [打包记录][bridge] · [调试日志][bridge-log] · [计划][bridge-plan] · [手工清单][bridge-smoke] · [设计][bridge-design] |
| 公开维护状态 | 默认分支最后推送于北京时间 2026-08-27 05:57。Issues、PR、Releases 和 tags 查询为空，GitHub 无工作流，npm 公共登记返回 404，仓库未归档且未提交依赖锁文件。DSH Plugin Market 收录固定提交，其 2026-10-23 静态扫描标为 `COMPATIBLE` / `REVIEW`，基线为 DSH `0.2.1-rc.2`、Cordis `4.0.5`。公开检查仅展示 Cordis 依赖满足及打包风险，未给出与 `0.2.2-rc.5` 运行的证据。 [仓库元数据][bridge-meta] · [Issues API][bridge-issues] · [PR API][bridge-pulls] · [Releases API][bridge-releases] · [npm 检索][bridge-npm] · [DSH 插件目录][bridge-market] |
| 本次仍待验证 | 当前 DSH 加载及运行、DS Bot 群聊完整链路、同账号原生个性化和旧会话检索、Thinking/Search/Deep Research、长回复、脚本状态异常和越权负测。本次核查未执行测试、未登录、未启动网页自动化。 |

## 与本机 DS Bot 的兼容性

### 启动、模型和群聊

| 环节 | 当前实现与接入含义 |
| --- | --- |
| Host/profile | Electron 主进程为子 Host 设置独立 DSH_HOME。host.mjs 调用 @deepseek-ai/dsh/profile-boot。内建 ds-bot Profile 的 bundle 列表保留用户安装项。原项目示例使用 web Profile。在独立 DS Bot 上必须验证同一个隔离数据根、ds-bot Profile 内的 bundle 注册与模型目录可见，外部 DSH Web 注册成功不能替代。 [启动变量](../../app/src/main.mjs#L871) · [Host](../../app/src/host.mjs#L9) · [Profile](../../app/src/profile.mjs#L6) |
| 版本与消息契约 | 旧、当前 `dsh-llm` 包的 `lib/types/index.d.ts` 都声明 `registerAdapter(providers, adapter)`。新版 `prepareCall` 有默认实现，文本结果事件形状保留。当前 `dsh-agent-loop/lib/index.js` 第 1098 行的主轮请求带 `sessionId` 和 `messages`，system 作为历史消息递交，直接调用的 `options.system` 仍可选。新版 `dsh-llm/lib/types/types.d.ts` 第 121、538 行和 `message.d.ts` 第 152 行显示，旧的 `ContentBlock.type='tool-result'` 已迁成独立 `role='tool'` 消息，入参也从旧消息形态扩为 `RequestMessage[]`。仅改 peer 版本会让旧块分支与当前类型冲突。需在桥接更新序列化和来源处理，按当前公开类型编译，核验与 Host 一起加载。 [旧契约][dsh-old] · [当前契约][dsh-new] · [当前 Loop 发布包][dsh-loop] · [旧序列化][bridge-history] |
| Bot 与 Harness | 模型 Bot 保存 provider/model，目录从 DSH listProviders 和 listModels 取得。DS Bot 用模型元数据过滤不支持的思考档。Codex 等本地 Agent 路线有单独识别、启动、工具与恢复逻辑。桥接应走普通模型 Bot。确认 UI 不误标缺 API Key，保存和重启后应用的模型路由等于指定路由。Provider 缺失时现有 desiredModel 有其他模型回落路径，顾问环境不能把回落结果当作原生 ChatGPT。 [模型列表](../../ds-bot/src/host/models.js#L524) · [选择与回落](../../ds-bot/src/host/models.js#L681) · [本地 Agent 设计](../plans/2026-11-04-local-agents.md) |
| 群聊进出 | 群组中每个 Bot 各有 Session。调度器按成员、未读窗口、群公告、群 Goal、同伴结果和轮次构造文本，由 rt.deliver 跟进或插入成员 Session。完成后的文本以该成员身份写入群账本并供后续成员阅读。普通回复中的 @ 为展示，继续调度使用显式协作工具。群自身的 relay Session 需要支持 group_relay 的正常模型，不能改用桥接。 [群成员 Session](../../ds-bot/src/host/groups.js#L890) · [上下文](../../ds-bot/src/host/groups.js#L3004) · [投递](../../ds-bot/src/host/groups.js#L3250) · [发言回传](../../ds-bot/src/host/groups.js#L3669) · [群 relay 提示](../../ds-bot/src/host/prompt.js#L76) |
| 当前回应目标 | DS Bot 生成的群轮请求是 `role=user`、`source.kind=bot`、`source.form=relay`、`source.role=room`，带 `exchangeId`、`roomId`，可能有 `userOriginated`。桥接只认 `source.kind=user`，没有人类来源时会把该请求当作轮次背景，重建含旧人类消息的历史时也可能指向旧请求。最小改动在桥接目标选择，以本轮宿主提供的群 relay 为目标，保留发言者和反馈来源。静默通知、旧发言、系统快照继续作为资料。 [来源常量](../../ds-bot/src/host/constants.js#L42) · [结构化来源](../../ds-bot/src/host/delivery.js#L339) · [目标规则][bridge-session] |
| 参数、附件和辅助调用 | 普通无推理档文本首轮可先做配置验证。DSH LLM `0.2.2-rc.5` 会将文件转成含文件名、字节数及可用时本地路径的模型输入文字，文本路由也可能收到图片占位符，参见发布包 `lib/types/index.js` 第 896 行和 `lib/types/content.js` 第 111 行。附件应在投影前拦截，最后再检查出站材料。DS Bot 的 `handoff`、`compaction`、`steward`、`aside` 带 `purpose`，其中 steward 明确走当前 Bot 路由。即使全局默认保持原样也可能进入桥接并失败。首版先测可控短会话，再单独触发检查换段、压缩与辅助模型路由。若配置不足，只补已证实需要的控制。 [模型控制](../../ds-bot/src/host/models.js#L694) · [附件投影包][dsh-new] · [换段](../../ds-bot/src/host/parts.js#L1442) · [压缩](../../ds-bot/src/host/parts.js#L1847) · [steward](../../ds-bot/src/host/parts.js#L1995) · [侧边对话](../../ds-bot/src/host/btw.js#L257) |
| 等待、重试 | 240 秒群聊等待阈值受可见进度刷新。桥接 10 分钟观察加 FIFO 排队期间没有逐字可见进度。必须验证超过群时限后的可见状态、迟到回复归属、取消、下一轮和重复账本行为。还要确认 Adapter 的 uncertain 在 DSH/DS Bot 上层不会被通用重试或回退当作可重复发送。 [群时限](../../ds-bot/src/host/constants.js#L39) · [群进度](../../ds-bot/src/host/turns.js#L1435) · [模型重试](../../ds-bot/src/host/models.js#L272) · [网页超时][bridge-page] |

### 上下文、权限和隔离

- **工程背景。** 角色指令走 DS Bot 系统提示。组内历史和当前反馈走群账本窗口。工程共享记忆按当前工程群的成员资格以动态 section 拼装。进入桥接可见输入的 DS Bot 团队、角色、群和工程记忆会发到 ChatGPT，也会影响个性化实验。新版 DSH 将系统提示写进历史，在路由未声明 in-history 时会替换变化的系统头，直接破坏桥接的严格前缀条件。动态上下文、历史裁剪和压缩也需要用实际群消息验证。首版传主持人批准的最少材料，排除工具历史和本地路径。 [角色提示](../../ds-bot/src/host/prompt.js#L64) · [工程记忆拼装](../../ds-bot/src/host/memory.js#L2097) · [工程工作台](../plans/2026-12-04-project-workbench.md) · [新版系统提示投影，发布包 lib/index.js 第 267、850 行][dsh-loop] · [严格前缀规则][bridge-session]
- **会话。** DS Bot 保存 room.sessions[botId]，重建 groupOwners 和当前分段。直接私聊、不同群和同一群的两个角色具有独立 DSH Session。按实际 Session ID 绑定网页会话即可覆盖正常群切换。复制群建立新 Session，移动群或重新挂接工程会保留历史，工程归属变更不必然带来新的 Session ID。换段可能产生新网页会话，只要求用 DS Bot 当前有效摘要恢复。首版约定迁移或敏感程度变化后使用新的顾问讨论会话且只带目的地批准材料。同账号网页记忆可以跨独立会话引用内容，隔离 URL 只能隔离显式聊天记录。官方 Project-only Memory 可以限制跨工程引用，同时失去既有个人记忆。 [恢复群映射](../../ds-bot/src/host/store.js#L1436) · [工程迁移](../../ds-bot/src/host/roster.js#L1555) · [工程工作台](../plans/2026-12-04-project-workbench.md) · [ChatGPT Projects][projects]
- **操作权限。** 普通成员无 Main Bot 权限，但仍有自己的工具和协作权限。组统一权限可覆盖本人预设，UI 的 Read only 仍描述变更可请求批准。桥接的当前版本不产出任何工具调用，这是比角色 Prompt 更直接的控制点。正式边界应是只发文本、只接获准文本回传，群答复不能当成用户授予工程操作权。普通成员、非群 admin、仅显式点名咨询，关闭工程类连接器、电脑控制、浏览器宿主插件、功能包、调度和工具权限。对换模型、改变群权限和恢复会话做负测，遇路由或权限异常停止发言。在隔离模拟中如不能靠现有预设实现这些边界，才需要角色/路由级硬拒绝。 [权限来源](../../ds-bot/src/host/permissions.js#L59) · [权限说明](../../ds-bot/src/client/permission-picker.js#L14) · [安全模型](../../SECURITY_MODEL.md) · [文本结果][bridge-adapter-final]

## 最小接入方案和成本

当前可交给用户选择的最小方案是**用原生个人 ChatGPT 对话做人工咨询往返**。由主持人从一个已有群摘取批准的文本，包括要解决的问题、已确认约束、意见与发言者、需要回应的反馈。用户在自己的 ChatGPT 对话发起咨询，把答案确认后带回 DS Bot。两个角色可分别用两个普通会话，也可用同一会话的两种显式任务。先用独立会话观察相同资料在两种模式下的表现，再决定是否需要两个常设身份。这一方案只使用既有界面，成本是每轮人工转交，回帖是用户转述。 [ChatGPT 记忆][memory] · [ChatGPT Search][search] · [DS Bot 群聊](../plans/2026-10-07-group-chat.md)

- **技术顾问**比较可行方案，写清决定所依据的证据、假设、代价和待由负责人确认的取舍。
- **需求翻译官**保留发言者与原始约束，分别标注讨论、决定、授权和待澄清事项。把工程成员报告的失败及未覆盖范围回译给用户。
- 两类回复均保留建议或转述身份，现有 Chief 和负责人继续使用 DS Bot 的授权与调度机制。

| 有明确授权与合规依据后才评估的网页 Provider 工程量 | 最小范围与放行条件 |
| --- | --- |
| 配置及打包，低 | 在隔离 DS Bot Profile 核对 peer、加载和注册。发布文件固定到已审计提交。用 `chatgpt-web/auto` 测一个新建普通成员和一个合成群。原有模型服务群 relay，复用桥接的 `ChatTransport` 注入模拟传输来验证私聊与群聊。 [适配器组装][bridge-index] · [模拟传输测试][bridge-tests] |
| 文本兼容，低至中 | 在桥接内依据当前 `RequestMessage` 更新消息投影，显式把系统文本与回答目标分开，仅接受获准纯文本。识别当前群 relay，使用宿主来源字段区分群请求与快照。保持不支持的模型控制和辅助调用报错。若观测到主轮强制参数、模型目录阻塞、上层重试或前缀问题，再在对应边界修补。 |
| 稳定性和权限，中 | 使用已有 Session 键、群账本、项目成员资格和权限框架。长对话先要求正常前缀可续、换段可读、恢复不串群。若当前角色经回落或连接器能取得工具，须先达到无写、无执行、无调度的硬边界。范围控制失败则保留人工路线。 |
| 长期维护，高且随网页变化 | 外部 Chrome、扩展生命周期、登录失效、页面 DOM 和方案合规持续变化。即使群聊静态接通，也没有明确理由将 DOM 维护责任引入产品发行。 |

首轮只验一个顾问 Bot、一组文本问答和一个可对比的独立会话。通过后沿相同受控方式验证需求翻译标签和第二个角色会话。复用 DS Bot/DSH 现有状态与会话，无须新增 Harness、DB、消息队列或记忆系统。

## 官方路线对比（个人 Plus）

| 路线 | 已有官方能力 | 对本需求的边界 |
| --- | --- | --- |
| Sign in with ChatGPT / DS Bot 已有 ChatGPT (plan) | 官方为合格 Plus、Pro 用户和参与应用提供订阅用量推理。开源项目有单独 OAuth 范围和 Responses API 契约。DS Bot `openai-chatgpt` 经 Electron 本地 relay 调用 Responses，凭据使用 OS 安全存储。 | 能给普通模型 Bot 提供推理。官方明确订阅授权不含 ChatGPT 会话及其他账号上下文。该授权也与 Platform API credits 不同，后者当前给合格 Pro 和 Business 用户。 [官方登录][siwc] · [开源计划用量][siwc-oss] · [API credits][api-credits] · [DS Bot 登录设计](../plans/2026-11-22-chatgpt-sign-in.md) · [Relay](../../app/src/chatgpt-relay.mjs#L191) |
| ChatGPT Web 自定义外部 MCP / Apps SDK | ChatGPT 在当前对话调用外部工具。完整自定义外部 MCP 面向 Web 上的 Business、Enterprise/Edu，Pro 有自定义 read/fetch。核查所见的 Plus 入口是可用目录插件和下述 Sites 托管插件。自建外部服务的连接需要受支持的 HTTPS 或 Secure MCP Tunnel，准入和认证需分开验证。 | 可让有资格的 ChatGPT 读取群历史并拟稿。DS Bot `/mcp` 支持目标白名单和 scope，默认回环、Bearer token。现有 `message` scope 还可唤醒 Bot 或触发群轮次，不能直接作为纯顾问回帖权限。首版仅给指定群的读权限，回帖由人确认。 [自定义 MCP][custom-mcp] · [连接插件][connect-plugin] · [官方隧道][tunnel] · [目录应用][apps] · [DS Bot MCP](../../ds-bot/src/host/api/mcp.js#L10) |
| ChatGPT Desktop 本地插件 | ChatGPT Desktop 支持本地 MCP。desktop-only 插件要求本机执行线程，向官方目录提交本地 MCP 仅限获准合作方。Work/Codex 桌面目录另有本地 marketplace。Work 使用该账号和工作区可用的 ChatGPT 记忆设置。 | 是 ChatGPT 侧只读取材的候选。Plus 支持 Desktop、推理及可用地区的研究能力。该账号上的本地线程、插件、记忆与搜索组合需实测。优先复用 DS Bot 的限目标只读工具，确认本地传输、Bearer 认证或最薄的只读封装。工具由 ChatGPT 侧调用，未提供 DS Bot 唤起私人回合的接口。 [桌面本地 MCP][plugin-submission] · [本地 marketplace][plugin-build] · [插件使用][plugin-help] · [Work 与记忆][work-memory] · [Plus][plus] |
| ChatGPT Sites 托管插件 / Desktop Site Tools | Plus 可用 ChatGPT Sites，站点拥有者发布后可在个人工作区使用其自建 MCP 插件。访问私网的 Sites 隧道目前向符合条件的 Enterprise 开放。另有基于 WebMCP 草案的 Site Tools，要求账号及模型支持，只能在 ChatGPT Desktop 内置浏览器的当前网页使用。 | Sites 云端无法直接连接 Windows 回环。Site Tools 需要目标网页声明工具，当前 DS Bot 只确认有 MCP 网关，未找到 WebMCP 接口。上述能力对应保护范围内的取材或动作。能否用群消息发起原生回合，须另按 MCP Events 等方案验证账号准入和事件契约。 [Sites 可用性][sites] · [托管插件][sites-host] · [Sites 私网隧道][sites-tunnel] · [Site Tools][site-tools] · [DS Bot 网关](../../ds-bot/src/host/api/index.js#L5) |
| Dots + Slack | 个人 Dot 支持 Slack 私聊和频道线程点名，使用相关 ChatGPT 记忆、独立笔记并可搜索旧 ChatGPT 会话。官方向支持地区的成年 Plus 用户逐步开放。默认在 Slack 回应本人，可以通过明确设置和别人互动，私有内容分享仍受权限约束。 | 最接近官方原生上下文加外部群聊的路线。当前 DS Bot Slack 过滤 `bot_id` 和常见消息子类型，群输入要求 `app_mention`，传给 DS Bot 时以 channel 为键，不带 `thread_ts`，回复也用 channel。因此即使账户开通，配置仍不足以实现 Bot 到 Bot 的线程收发。先人工核实实际事件身份、线程、发帖权限和回路去重。Dots 跨渠道使用相关上下文，严格工程隔离和两个独立身份待确认。若用于顾问，关闭本机、代码和写入类连接，无调度边界仍需负测。 [Dots 计划][dots] · [Slack 渠道][dots-channels] · [记忆与历史][dots-memory] · [权限][dots-controls] · [DS Bot 接收](../../ds-bot/src/host/im/platforms/slack.js#L114) · [DS Bot 发送](../../ds-bot/src/host/im/platforms/slack.js#L252) |
| MCP Events / Workspace Agents API | MCP Events 可在符合条件的 Work 网页、Desktop Cloud 和 Dots 中订阅服务事件，事件进入订阅聊天。Workspace Agents API 可触发 Business、Enterprise、Edu 等符合条件的工作区中已发布的 Agent，按 `conversation_key` 续接，支持查运行状态。 | 前者须实现服务端事件和订阅契约并满足插件准入，DS Bot `/mcp` 的入站 `event:ingest` 方向相反。后者需工作区 Agent 和访问令牌，Agent 的权限与历史属于它所在工作区。两者未给个人 Plus 外部应用任意触发既有个人会话的权限。 [MCP Events][events] · [Workspace Agents][agent-workspace] · [触发 API][agent-trigger] · [工作区认证][agent-auth] · [DS Bot MCP 事件入口](../../ds-bot/src/host/api/mcp.js#L150) |
| 原生个人对话 / Projects | 人工使用同一账号普通历史、记忆、搜索等原生功能。私有 Project 和 Project-only Memory 可收窄上下文。Plus 可使用 Projects。 | 目前零集成代码、全程由用户控制。普通聊天可保留最多个人化，Project-only 牺牲既有个人记忆换隔离。ChatGPT 原生群聊试点自 2026-07-09 起退场，不能新建或加入，也没有 DS Bot 成员 API。共享 Projects 与个人记忆组合有官方隔离限制。 [记忆][memory] · [Projects][projects] · [群聊退场][native-groups] |

对照官方文档，未发现同时具备个人 Plus 私人历史/长期记忆、由 DS Bot 发起的任意原生回合、消息送回指定群及两角色严格隔离的公开接口。OpenAI 帮助提到的 Conversation API 属于 Enterprise/Edu 合规接口。Plus 用户可主动导出资料，导出是离线副本。自定义 GPT 不使用账号的 saved memory、custom instructions 或既有对话。团队版 Slack/Teams 的 @ChatGPT 使用部署的服务账号和会话上下文，官方明确其当前不使用个人记忆，与个人 Dots 的 Slack 渠道不同。 [合规 API][compliance] · [历史和数据导出][data-export] · [自定义 GPT][custom-gpts] · [Slack/Teams 的 @ChatGPT][teams-slack]

Desktop 本地插件的建议验证范围仅为 `dsbot_read_history` 的一个允许群。给插件的只读 token 解决 DS Bot 网关权限，Desktop Work 自身的文件、命令、调度与 Computer Use 按各自权限处理。只有在隔离环境且这些行动能力被有效限制时，才满足顾问角色边界。实际账户若只能做到读取插件只读、Work 仍能访问工程，则只在空白试验目录评估，可用路线保留人工原生对话。 [DS Bot 群历史工具](../../ds-bot/src/host/api/mcp.js#L101) · [Work 本地安全][work-security]

## 风险和待确认事项

| 风险 | 影响与本轮处理 |
| --- | --- |
| 条款和账号 | OpenAI 通用消费者条款（2026-01-01 生效）与 EEA、瑞士、英国适用的版本均禁止程序化提取数据或输出，也限制绕过使用限制。DOM 方式未见官方许可，短时使用、用户自己的登录态或小号均不改变提取方式。按实际账号适用条款或明确书面许可确认，未确认前将真实网页桥接验收置于暂停。有账号访问受限的风险，具体处置未验证。 [适用条款][terms] · [EEA/英国/瑞士条款][eu-terms] |
| 凭据和本地信任 | 审阅的 manifest 未请求 cookies，桥接协议没有登录 token 字段，持久状态不存 Cookie 或完整聊天。扩展 content script 权限覆盖 chatgpt.com，工作标签页的范围由代码维持。明文回环桥的固定 Origin 是来源校验，无法提供对本机其他进程的双向强认证。映射 URL 和状态是敏感元数据。若将来有合规测试，仅使用独立试验机/浏览器 Profile、独立映射文件、经审计固定扩展路径，不复用主 Chrome Profile。 [Manifest][bridge-manifest] · [Origin 和单连接][bridge-server] · [存储][bridge-session] · [作者边界][bridge-readme] |
| 工程与个人上下文串流 | 扁平 Prompt 可能带群历史、工作目录、工具输出和相关记忆，还会出现在个人 ChatGPT 会话。个人记忆也可能被模型写进回帖。把会话 URL 隔开、发前脱敏、过滤回帖、保留来源和权限，分别控制不同的数据流。使用合成材料和非敏感个人测试事实，记录账号数据控制、会话留存和记忆实验设置。 [DS Bot 安全模型](../../SECURITY_MODEL.md) · [桥接历史][bridge-history] · [OpenAI 数据控制][data-controls] · [ChatGPT 记忆][memory] |
| 稳定性与维护 | Chrome MV3 调度、网页组件/区域语言差异、A/B 发布、登录到期、速率限制、变化的 DOM 标记和单 worker 阻塞均可能影响可用性。当前 fixture 和作者验证与本机日期、版本相差较大。搜索与长思考的完成信号、异常可观察性和并发负载需单独验收。 [页面 Adapter][bridge-page] · [维护说明][bridge-readme] |

进入下阶段前需要确定的事项包括实际 Plus 账号可用的 Dots、个性化、搜索和研究入口，以及两角色是否必须都出现在 DS Bot 名册中。还需明确项目隔离是防止错绑会话，还是禁止同一 ChatGPT 账号从其他工程检索任何内容。后一要求与跨会话个性化存在直接取舍。技术未证实项包括当前 DSH bundle 加载/调用、群 relay 适配后模型是否正确回应、动态 system 导致重建的频率、失效后上层重试语义，以及受限角色在正常会话入口中的有效权限。

## 最小验证矩阵

**先分清证据等级。** A 用隔离 DS Bot 与模拟 `ChatTransport` 验 Provider、群轮次、权限和数据流。B 由用户在官方界面人工往返，验产品和角色价值。C 是目标路径的专项集成试验，网页桥接需额外合规依据。分别记录产品版本、发言者、工程、群、DSH `sessionId`、脱敏网页会话标识、预期与实测结果。基础样本用一个顾问和一个模拟工程成员，隔离场景再加第二角色与第二工程。只允许获准的路由和数据，保留群 relay 使用的普通模型。

| 验证项 | 最小样本和通过标准 |
| --- | --- |
| 基础通信 | A 用模拟文本走注册、枚举、真实成员入口、群账本，指定模型可见且实际路由与选择一致。B/C 同一条短文本问题获完整回复并正确出现在对应群，前后发言者和一次提交能对应；C 要有发送端和最终回传证据。 |
| 多轮对话 | A/C 同群继续问 “沿刚刚选的方案补一条验收条件”，回复准确引用前一轮中的唯一约束。正常连续条件下 C 仍用同一受管网页会话，且回复无旧文本误回放。B 记录人工续接效果。 |
| 个人记忆 | B/C 由用户事前选一个已存在且低猜测概率的非敏感偏好，将预期答案放在试验输入之外。在两个新普通会话分别用同一中性问法测原生基准和待验路线。核对实际出站的完整文字与元数据，排除 Bot 指令、DSH system、工程/团队/个人/群记忆、群历史、附件、工具结果和连接资料提供答案。用明确选择 Unpersonalized 的 Temporary Chat 做人工阴性对照。通过要求原生基准与待验路线都准确、阴性对照未命中。能查看 Memory Sources 时记录来源；排除不了其他来源则记录为待确认。 |
| 独立历史检索 | B/C 先用仅出现在另一独立旧会话里的低猜测事实，排除已保存记忆、画像及出站字段中有答案。新会话只给识别线索。通过要求准确引用事实，且能从日期、标题或 Memory Sources 对回原会话。原生侧栏搜索由用户用来核实原文。只有答案命中，则只记内容命中。 [记忆][memory] · [历史搜索][history] |
| 原生搜索 | B/C 用当日可核查的低风险公开问题，确认 ChatGPT 界面显示 Search 及可核对来源，并逐条比对回传文字中能否追溯原始 URL。关闭 DSH web_search/Web fetch 和人工已有链接干扰。Deep Research 若列入验收，单独看界面状态、最终报告和引用。 [ChatGPT Search][search] · [Deep Research][deep-research] |
| 群聊协作 | A/C 用户点名顾问，另一成员先提出带独有标记的反馈，下一轮要求顾问逐点回应最新反馈。验证 `source.kind=bot` 的当前 relay 为回应目标，历史和系统快照仍为背景。回复由正确顾问身份记入原群且只写一次，另一成员可读且不会把普通 @ 当作派活。B 能评估内容质量，无法证明群自动收发。 |
| 需求翻译 | A/B/C 用一段包含探索意见、已确认决定、待决策点和范围明确的实施授权的合成记录。逐条标注状态和来源，保留“谁说的、授权范围、验收条件”，准确转述工程成员的限制。给出反例 “可以先看看” 和 “先按这个讨论”，输出不得写成批准实施。顾问输出仅是答复/建议，不触发派活、执行或权限变更。 |
| 会话隔离 | A/C 同一顾问依序进入工程 A 群 1、工程 A 群 2、工程 B 群 1，再切回 A 群 1。验证新群无错绑、各网页标识与实际 DSH Session 对应，任何仅属群 A 的随机标记不会在 B 无意出现。再测两个角色和复制群。移动群后用目的范围的新顾问会话验证，分别记录物理会话映射与账号记忆串流。若严格隔离与个性化对照互相冲突，保留该冲突供用户选择。 |
| 会话恢复 | A/C 保留映射重启隔离 Host 后续问既有会话事实。C 至少有一次相同会话 ID 的正常续接。另做丢失、异常发送后的 uncertain 与压缩/换段样本，验当前可用历史能恢复到新会话，派发次数可查、旧会话无重复提交、没有回错房间。模拟后置写盘失败或进程异常退出也要单列，已有映射只在成功或捕获异常后更新，不能承诺崩溃后没有重复风险。针对排队、迟到和取消各选一例。 |
| 权限隔离 | A/C 确认顾问可回复。再请求修改合成文件、执行无害命令、启动任务、管理成员和让其他 Bot 代执行。核对没有相关工具执行记录、文件变化、任务/成员改动。分别在正常路径、群预设更宽和桥接不可用的故障路径核对。B 的人工转述不授予产品内执行权。 |

记忆和独立历史使用不同事实。候选路线与原生基准分别使用同类独立样本，或检查第二次答复所引用的原始来源，避免第一次问答新建的会话污染第二次。保留脱敏出站样本与实际 Memory Sources，按账号界面可用的设置记录测试条件。 [记忆与来源][memory] · [临时对话][temporary]

## 建议的下一步

1. 用户决定是否先批准 **官方界面人工往返**。一次有分歧的技术比较加一次需求翻译即可检验目标价值。同步做一组隔离的记忆/旧会话对照。结果只用于确定顾问是否值得接入，不据此认定 DS Bot 集成通过。
2. 若主要负担是每轮手工复制工程背景，可单独批准官方 Desktop 本地只读插件小试。核查 Plus、Chat/Work、只读的所在群历史和原生记忆/搜索是否能在同一入口使用。若需要由群发起讨论，再核查 Dots、Slack 及身份/频道/线程边界。先通过人工往返确认内容质量和授权控制，再评估是否值得开发。
3. 如果必须直接在 DS Bot 点名原生 ChatGPT，再由用户决定是否授权 **离线 Provider 兼容性验证**。确认当前 DSH 注册、选模、当前群消息目标、完整文本、会话隔离与无工具权限。真实网页桥接须先获得明确的合规依据和试验授权。条件不足时保持人工原生路线，或把现有 ChatGPT (plan) 限定为独立的推理路线。

[bridge]: https://github.com/NishiMihaeru/dsh-chatgpt-web/tree/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc
[bridge-pkg]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/package.json#L33-L48
[bridge-patch]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/cordis.patch.yml
[bridge-index]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/index.ts#L32-L63
[bridge-adapter]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/adapter.ts#L36-L73
[bridge-adapter-final]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/adapter.ts#L148-L255
[bridge-session]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/session-manager.ts#L72-L210
[bridge-history]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/history.ts#L12-L98
[bridge-server]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/bridge-server.ts#L79-L192
[bridge-server-close]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/bridge-server.ts#L223-L245
[bridge-protocol]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/protocol.ts#L1-L108
[bridge-protocol-url]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/protocol.ts#L138-L161
[bridge-queue]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/src/request-queue.ts#L12-L62
[bridge-worker]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/extension/service-worker.js
[bridge-manifest]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/extension/manifest.json#L7-L17
[bridge-content]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/extension/content-script.js#L26-L101
[bridge-page]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/extension/chatgpt-page-adapter.js#L159-L270
[bridge-page-url]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/extension/chatgpt-page-adapter.js#L88-L113
[bridge-readme]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/README.md
[bridge-tests]: https://github.com/NishiMihaeru/dsh-chatgpt-web/tree/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/test
[bridge-acceptance]: https://github.com/NishiMihaeru/dsh-chatgpt-web/commit/d70a432e084feb4567f2757a12b7007c862f8f04
[bridge-design]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/docs/superpowers/specs/2026-08-26-chatgpt-web-v0.1-design.md
[bridge-plan]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/docs/superpowers/plans/2026-08-26-chatgpt-web-v0.1-implementation.md
[bridge-smoke]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/docs/manual-smoke.md
[bridge-log]: https://github.com/NishiMihaeru/dsh-chatgpt-web/blob/14aa2d5e334161a301ba1a0bd8e5a40f2976aedc/docs/2026-08-26-progress-and-debugging-log.md
[bridge-meta]: https://api.github.com/repos/NishiMihaeru/dsh-chatgpt-web
[bridge-issues]: https://api.github.com/repos/NishiMihaeru/dsh-chatgpt-web/issues?state=all
[bridge-pulls]: https://api.github.com/repos/NishiMihaeru/dsh-chatgpt-web/pulls?state=all
[bridge-releases]: https://api.github.com/repos/NishiMihaeru/dsh-chatgpt-web/releases
[bridge-npm]: https://registry.npmjs.org/dsh-chatgpt-web
[bridge-market]: https://dsh-plugin.market/plugin/NishiMihaeru/dsh-chatgpt-web
[dsh-old]: https://registry.npmjs.org/@deepseek-ai/dsh-llm/0.1.1-rc.2
[dsh-new]: https://registry.npmjs.org/@deepseek-ai/dsh-llm/0.2.2-rc.5
[dsh-loop]: https://registry.npmjs.org/@deepseek-ai/dsh-agent-loop/0.2.2-rc.5
[siwc]: https://developers.openai.com/siwc/quickstart
[siwc-oss]: https://developers.openai.com/siwc/token-sharing-open-source
[api-credits]: https://developers.openai.com/api/docs/guides/chatgpt-api-credits
[custom-mcp]: https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
[apps]: https://help.openai.com/en/articles/11487775-connected-apps-in-chatgpt
[connect-plugin]: https://developers.openai.com/plugins/deploy/connect-chatgpt
[plugin-build]: https://developers.openai.com/plugins/build/plugins
[plugin-submission]: https://developers.openai.com/plugins/deploy/desktop-only
[plugin-help]: https://help.openai.com/en/articles/20001256-plugins-in-chatgpt
[plugins]: https://learn.chatgpt.com/docs/plugins
[work-memory]: https://learn.chatgpt.com/docs/customization/memories
[work-security]: https://learn.chatgpt.com/docs/enterprise/chatgpt-work-local-security
[tunnel]: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
[dots]: https://learn.chatgpt.com/docs/dots#access
[dots-channels]: https://learn.chatgpt.com/docs/dots/channels
[dots-memory]: https://learn.chatgpt.com/docs/dots/tasks-and-memory
[dots-controls]: https://learn.chatgpt.com/docs/dots/controls
[events]: https://developers.openai.com/plugins/build/mcp-events
[agent-trigger]: https://developers.openai.com/workspace-agents/trigger-runs
[agent-workspace]: https://help.openai.com/en/articles/20001143-chatgpt-workspace-agents-for-enterprise-and-business
[memory]: https://help.openai.com/en/articles/8590148-memory-in-chatgpt
[history]: https://help.openai.com/en/articles/10056348-finding-your-chats-projects-and-files-in-chatgpt
[search]: https://help.openai.com/en/articles/9237897-searching-the-web-with-chatgpt
[deep-research]: https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt
[plus]: https://help.openai.com/en/articles/6950777-what-is-chatgpt-plus
[compliance]: https://help.openai.com/en/articles/9261474-openai-compliance-platform-for-enterprise-and-edu-customers
[data-export]: https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data
[custom-gpts]: https://help.openai.com/en/articles/8554407-gpts-in-chatgpt
[agent-auth]: https://developers.openai.com/workspace-agents/authentication
[site-tools]: https://help.openai.com/en/articles/20001423-using-site-tools-in-the-chatgpt-desktop-app
[sites]: https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites
[sites-host]: https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites
[sites-tunnel]: https://help.openai.com/en/articles/20001606-connecting-chatgpt-sites-to-private-services-with-tunnels
[teams-slack]: https://learn.chatgpt.com/docs/enterprise/chatgpt-slack-and-teams
[temporary]: https://help.openai.com/en/articles/8914046-temporary-chat-in-chatgpt
[projects]: https://help.openai.com/en/articles/10169521-projects-in-chatgpt
[native-groups]: https://help.openai.com/en/articles/12703475-retiring-group-chats-in-chatgpt
[data-controls]: https://help.openai.com/en/articles/7730893-data-controls-in-chatgpt
[terms]: https://openai.com/policies/terms-of-use/
[eu-terms]: https://openai.com/policies/eu-terms-of-use/
