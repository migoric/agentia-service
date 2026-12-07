# 决策与**已知粗糙处**

这份文件记两类东西：已经定下并且有代价的选择（写清代价），以及**当前实现不完美的地方**
（写清哪里不完美、什么时候该修）。后者比前者重要 —— 一份只记优点的决策文档，半年后会被
当成「这些都验证过了」。

ADR 原文：`agentia/docs/plans/2026-11-28-service-framework-and-sampling.md`。

---

## D3（收窄后）：一进程一实例，但**一 agent 一 runner**

引擎的 `createHttpHandler(app, {runner})` 一个 handler 只绑一个 app，所以 `/run`、`/tasks`
只能服务**一个** agent —— 落地成「default agent」。其余 agent 走 A2A 直连路由，
各自持有自己的 `AsyncRunner`（`src/agents/registry.ts`），共用同一个 store 与 session store。

代价：`/run` 与 `/tasks` 只对 default agent 有效。**这不是 bug，是边界**：业务客户端
应当走 `/agents/<id>/a2a` 或意图入口 `/a2a`；`/run` 留着是为了「引擎原生客户端/脚本
零改造能用」，它天然只认识一个 app。

## D8：装配是数据，逻辑是代码

`service.json` 里出现 `when` / `if` / `steps` / `onError` / `retry` / `fallback` 这类键
**加载期直接拒载**（`src/config.ts` 的 `walk()`）。理由不是洁癖：配置化编排没有类型检查、
没有测试、没有编译器，等于把该在编译期报的错推迟到运行时，与「稳定运行」直接冲突。

代价：想改编排就得改代码、重新构建镜像。这是**有意接受**的代价。

## D12：意图层短路三级，不是「每次请求都问一次 LLM」

`src/intent/gate.ts` 的顺序：显式指定 → 单候选 → 已绑定 context → 才进意图层。
第 3 条不只是省钱：`input-required` 之后用户补的信息**必须回到原子 agent 手上**，
「绑定优先于重新路由」才让「继续那个任务」成立。

代价：同一个 `contextId` 一旦绑定，用户在同一会话里换话题**不会**被重新路由，
他会发现「它还是找那个 agent」。这是刻意的：静默换人比答非所问更难排查。

---

## 已知粗糙处（按该修的顺序）

### 1. OpenAI 端点的 `system` 是「并进第一条 user」

`src/server/routes-openai.ts` 的 `toAgentMessages` 把客户端 `system` 前置成
`【背景】…` 塞进第一条 user 消息。为什么这么做：agent 的 system 是应用级的
（`createApp` 时定死），没有第二个位置可放；静默丢弃会让「你按我说的角色回答」这类指令
凭空消失，用户只会觉得模型不听话。

不完美在哪：模型看到的不是真正的 system 角色，指令权重与真 system 不同；长对话里
它会被上下文压缩优先挤掉。

什么时候该修：需要真正支持「客户端自带 system」时，改成在 `createApp` 之外暴露一个
per-run 的 system 覆盖（引擎侧能力），而不是继续往 user 里塞。

### 2. A2A 的审批是「猜自然语言」

见 `docs/a2a.md` §5。`parseApprovalReply` 是关键词判定，默认拒绝。
需要精确审批的客户端应走引擎原生 `POST /tasks/:id/approve`。

### 3. `tasks/get` 的 `contextId`：已按任务记归属（2026-11-28 修）

引擎的 `TaskRecord` 不存 `contextId`（它不认识这个协议概念），这一点没变。原来的实现
是返回 `unknown#<agentId>` 占位 —— 诚实，但没用。

现在宿主自己记：`task_context(task_id → context_id, agent_id, tenant)`，`message/send`
派发后写入，`tasks/get` / `tasks/cancel` / 带 taskId 的 `message/send` 都从这里反查。

三个细节值得留在这里：

- **按任务记，不按上下文记「最近一个」**。`intent_session.last_task_id` 只有一格，
  上下文推进到第 3 轮之后，第 1 轮那个任务就查不到了；而 A2A 客户端会把 taskId 存起来
  几小时后回来问。
- **查不到仍回占位**。显式路由直投（`POST /agents/<id>/tasks`）本来就没有 A2A 上下文，
  老数据也可能被 prune 掉。占位是稳定的（不是每次新 UUID），语义是「不知道」。
- **顺带成了租户隔离的载体**：同一个表里的 `tenant` 让「别人的 taskId」表现为「不存在」
  （与真不存在同码 —— 差别话术本身是租户线索）。

### 4. 意图层的 `chosen`：已换成真值（2026-11-28 修）

原来 `intent.route` 事件里的 `chosen` 是硬编码的 `'(由 dispatch 决定)'` —— 决策发生在
工具调用之前，而「派给谁」要等 `dispatch` 返回才知道。于是这个事件只说了「我考虑过谁」，
没说「最后派了谁」；而**事后审计要的正是后者**。

现在 `onDispatched` 回调（它本来就拿到了 `{agentId, taskId}`，只是只写了绑定表）把结果
回填到一个 per-request 的闭包对象，两处一起用：

1. `intent.route` 事件的 `chosen` 是真 agentId，另带 `taskId`；没派发时如实写 `'(未派发)'`；
2. A2A 响应的 `Message.metadata` 带 `{ routedTo, taskId }`。

第二条是**评测能读到路由的前提**：正文里也常出现 agent 名字，但那是模型措辞 ——
拿它算 `routeAccuracy` 会在模型换个说法时静默失真。结构化字段不会。

（闭包里为什么用 `const routed: {...} = {}` 而不是 `let x: T | undefined`：TS 对
「在一个闭包里赋值、在另一个闭包里读」的窄化很保守，那种写法会逼出一串非空断言。）

### 5. `message/stream` 走引擎的 `streamTask`，但**不转发 trace 帧**

2026-11-28 从「每 250ms 轮询 `runner.poll`」改成事件驱动（引擎的 `streamTask`：
先重放后实时、终态发 `end`、跨进程发 `unavailable`）。

为什么改：轮询实现里长任务三十秒只给客户端一句 `working`，中间调了哪些工具、哪一步
失败了全落在两次 poll 的缝里。而引擎本来就有这条流，自己再轮一遍是重复实现，还更差。

仍然**不转发 trace 帧原文**：一次 run 的帧可能几百条，直接透出去会让客户端收到大量
无关事件，而且那是引擎内部形状（与 A2A 的 `status-update` 完全两套）。出口只有两样：

- `status-update`：状态变化，外加「已调用 X 工具」这种一句人话（来自 `tool.output`
  事件的翻译，见 `progressNote`）；
- `artifact-update`：最终产物。

保留的代价（如实记下）：**逐字增量仍然没有**。要做的话是接 `onText`（引擎的文本增量
回调）在 run 级挂接，而不是在这条流上透 trace 帧 —— 两者的粒度差三个数量级。

另一条保留的取舍：`input-required` 时**提前收流**（引擎不把 suspended 算终态，流会
一直开着）。状态已经送到，客户端接下来会另发 `message/send`；挂着只是让连接白等。

### 6. 内部凭据是进程内随机值

`dispatch` 回打自己用的 `x-internal-token` 是启动时 `randomBytes(32)` 生成的，
只在内存里。跨机器部署（意图层与业务 agent 不在同一进程）时必须改成配置里的固定值，
那时它就是一个普通的服务间凭据 —— 意味着它需要轮换与审计。

### 7. `infra`：镜像里没有 `tini` / init

容器里 `node` 是 1 号进程，SIGTERM 由它自己处理（`main.ts` 里注册了），所以现在是对的。
但如果将来在容器里再拉子进程（比如 `resumePending` 起 worker），就需要一个 init 来收割僵尸。

### 8. 指标与配额：两处「字段有、接线没有」

2026-11-28 修的两个同形缺陷：

- **`metricsSink()` 只被交给了 `createHttpHandler({ metrics })`**，而那个选项只决定
  「谁来渲染 `/metrics` 文本」——记账必须让 trace 真的流过 `sinks`。症状：`/metrics`
  打得开、格式正确、所有计数器恒为 0，没有任何报错。现在同一个 sink 既进 `sinks`
  又做出口，集成测试断言「真跑一次数字会动」。
- **`TenantContext.quota` 有类型、有注释，`assemble.ts` 从未赋值**。现在
  `limits.tenantQuotas` 按租户覆盖，`eval-` 前缀（可配）有一份保守默认。

判据是同一条：**不看字段在不在，看它有没有走到消费端**。同类事故在本仓出现过两次，
在 agentia-harness 侧还有一次（`EvalCase.route`）。所以新增配置项时，测试断言要落在
「调用方最终拿到的值」上，而不是「配置解析出来的对象」上。

### 9. 提示词外置 + 原子重载（2026-11-28）

提示词从代码搬到 `agents[].prompt` 指向的文件。两个理由，第二个才是主因：

1. 改一句措辞不必走一次 CI + 滚动发布（业务常态）。
2. **让「改的那一份」就是「远程真正生效的那一份」** —— 这是 agentia-harness 的
   `rsi --remote` 的前提。在那之前，service 的 system 写在 `build()` 里、烤进镜像，
   RSI 改本地资产对远程零影响，整条路结构性无效（harness 侧 `docs/rsi.md` 有完整推演）。
   该功能已于 2026-11-28 在 harness 侧落地（两阶段提交 + 崩溃回收 + 漂移预检），
   真机跑通一轮：提案 → 写盘 + 重载 → 远程评测 → 采纳 → 推回远端。

格式**刻意与 harness 的 agent 资产一致**（frontmatter + 正文）。做转换层就会引入
「本地改的和线上跑的不是同一个文件」这种最难查的偏差。

四个决定：

- **显式重载，不 watch**：编辑器写文件不是原子的，watch 会把半写完的文件当成一版提示词；
  跑评测时那等于把中间态当候选。
- **先建新表再整体换**：逐个替换时，第 3 个 agent 的文件坏掉会留下「前两个新的、第三个旧的」
  中间态，而它会一直服务。抛错 ⇒ 表一次都没动。
- **换表后必须重建引擎 handler**：提示词在 `createApp` 时烘焙，`createHttpHandler` 又把
  app/runner 绑死。只换 registry 会让 `/v1/run` 用旧话术、`/agents/<id>/a2a` 用新的。
  所以 `mountEngine` 收的是 `getHandler()` 而不是 handler 值。
- **`svc.drain()` 取代 `engineHandler.drain()`**：重载换下来的 runner 可能还有在飞任务，
  只排当前那个会让进程带着未收口任务退出（日志还写着 `drained:true`）。只保留
  `inFlight > 0` 的旧 entry，避免列表无界增长。

顺带修一个错标：trace 的 `promptVersion` 标签原来放的是**模型名**（一个叫 promptVersion
的字段里写着 `claude-sonnet-4-5`），于是「换提示词」在 trace 里看不出来、「换模型」看起来
像换了提示词。现在放 digest，没有文件时是 `inline`。

**意图层也被外置了（同一天补的）**：`intent.prompt` 指向 `prompts/router.md`，与 agent
提示词同一批加载、同一批换。这一条不是「顺手补齐」，它决定闭环有没有用：**「router 自己
答错」这类失败不在任何业务 agent 的 system 里**，只在 router 的 system 里。留在代码里时，
RSI 的提案器只会被引导去改业务 agent —— 改一圈也修不到那个失败。
两处细节：① 正文里的 `{{maxClarifyTurns}}` 按配置渲染，而 digest 算**文件原文**
（否则改一个轮数就让「提示词变了吗」误报成变了）；② `/admin/prompts` 把意图层单独报成
`intent` 一栏，不混进 `agents` —— 它不是可派发目标，混进去会让人以为有个同名业务 agent。

2026-11-28 NAS 真机（新镜像）：`/admin/prompts` 出现 `intent{source:/app/prompts/router.md,
digest:7d9e3b180a13}`；往宿主 router.md 追加一行探针后 `POST /admin/reload` 回
`intent-router: 7d9e3b180a13 → 6a3f65d6de48`，而 `report`/`billing` 在 `unchanged` 里
（证明「只报该报的那一个」）；改回后 digest 回到 `7d9e3b180a13`。
同一轮还验了 `tasks/get` 的 metadata 带 `toolCalls`（该服务两个 agent 都没有技能资产，
所以是 `[]` —— 这正是「跑了但一个能力都没调」的正确读数；非空路径由单测覆盖）。

已知取舍：`src/agents/*.ts` 与 `src/intent/router.ts` 里的内联 system 仍在（作为「没配
prompt」时的兜底与文档）。
两份文案理论上会漂移 —— 采纳文件之后，**文件是唯一真值**，内联那份只是历史默认。

2026-11-28 真机验证（NAS + DeepSeek）：改宿主目录的 `prompts/report.md` → 未重载时
`/admin/prompts` 仍是旧 digest（证明不是自动生效）→ `POST /admin/reload` 报
`e98b7c107911 → 49ec4cf4ae4c` → 新请求第一行出现 `[PROMPT-V2]` → 改回后重载标记消失、
digest 回到原值。重载前提交的 task 在重载后仍 `completed` 且 `contextId` 不变。
非 admin key 打两个管理端点都是 403。

---

### 10. 2026-11-29 审计修复：治理只挂在一条腿上

一轮外部审计发现同一类缺陷又出现了**四次**——字段/能力都有，但没接到业务入口的消费端：

| 修的是什么 | 之前的形状 | 现在 |
|---|---|---|
| 重启收敛 | 全仓没有一处调 `runner.resumePending()`，而 `deploy/README.md` 写着「重启后接管未完成任务」 | 装配时先扫一次 + `AGENTIA_RESUME_SCAN_MS` 周期扫（顺带催到期唤醒与审批超时） |
| 租户配额 | 只接进 `resolveRunOptions`（`/run` `/tasks`），A2A / OpenAI / dispatch 都没带预算 | 统一走 `quotaFromConfig`，三个入口全部带上 `maxCostUsd/maxTotalTokens`；测试从 HTTP 打进去断言**引擎收到的 options**，不再只测 resolver |
| 停机排空 | 只排 `engineHandler`（默认 agent）+ 重载换下的 runner；OpenAI / 意图层的 `app.run` 不在任何账上 | 遍历全部 runner；两条同步 run 走 `ctx.trackRun` 记账；draining 时 A2A 回 503（可重试）而不是 `-32603` |
| 内部凭据 | `randomBytes(32)` 每进程随机、无配置项 ⇒ 多副本 dispatch 必 401 | `AGENTIA_INTERNAL_TOKEN`（≥16 字符，启动期校验）；多副本边界写进 `deploy/README.md` |
| `maxClarifyTurns` | 注释写「硬上限」，实现只拼进 system prompt | 用路由会话历史计数，超限直接列候选、不再调模型（`intent/clarify.ts`） |
| A2A 的 `promptVersion` | 还在放模型名（引擎 handler 那侧已修，这侧漏了） | 统一放提示词 digest / `inline` |
| 意图入口 metadata | 只报 router 自己的 usage，无 `toolCalls` ⇒ harness 远程成本与技能归因系统性失真 | 回传被派单任务的 `usage/toolCalls`，并用 `usageSource` 标明来源；`routerUsage` 单独留一份 |
| 保留期 | `prune()` 两套实现都在，零调用者；`task_context` 更是没人清 | `AGENTIA_RETENTION_DAYS > 0` 时周期清理绑定 / 任务归属 / 会话；缺省关闭 |
| 发现性接口 | `/agents`、agent-card、`/v1/models` 不按 `agentIds` 过滤 | 与 A2A 同口径过滤；看不见的 agent 与不存在回同一个 404 |

**没做（刻意留边界）**：`/admin/tasks`（列全量任务）没有加 —— 「admin 能看哪些租户的
任务」是一个需要产品决定的口径，先用 `/admin/health` 覆盖「谁在飞 / 谁在等我批」；
多副本的异步面仍是引擎声明的「单写者 + 粘性路由」，不在宿主层假装解决。
同步 `POST /run` 的幂等键 / deadline / SSE 续订属引擎设计级，记在引擎审计里。

## 测试口径（为什么这些用例长这样）

三个刻意的选择，写在 `tests/helpers.ts` 与各文件开头：

1. **真端口而不是 `app.inject()`** —— 判据「鉴权先于 body」测的是「body 还没到就拒」，
   inject 会把 body 全读进内存，机制上测不出这一点。
2. **`assembleService` 与生产同一个函数** —— 钩子顺序、路由集合、鉴权装配完全一致。
3. **`mock: true`（假 Anthropic 端点）** —— 零 key 跑通整条链路。用真模型测会把
   「握手失败」和「链路坏了」混成同一个错误，而且不可复现。

假模型的「人工故障」标记（`src/mock/server.ts`）：用户文本含 `慢` → 延迟 3s；
含 `炸` → 回 500；含 `天气` → 意图层直接拒答。这三条是判据「预算内主动降级」
「失败不换人」「没能力就拒」的可测入口 —— 真模型做不到「恒定慢」与「恒定失败」。

### 11. 候选变体（影子租户）：为什么不加第二套部署（2026-12-08）

RSI 线上化的第一块（harness 侧设计见 `agentia-harness/docs/rsi-online.md`）。
问题不是「能不能改提示词」，而是**只有一个版本槽**：远程验证必须把候选写进那唯一一份，
于是验证期间对外服务的就是候选。

三个方案，选第三个：

| 方案 | 代价 | 为什么不选 |
| --- | --- | --- |
| 蓝绿 / 第二套部署 | 两份进程、两份库、流量切换 + 回滚编排 | 为了验一份 prompt 起一整套；而且「评测库与线上库分离」已经要求两个部署单元，再加一层维度没人能算清哪份数据来自哪套 |
| 按请求随机分流 | 一次改动 | 同一会话在版本间抖动，线下指标没法读（同一个用户在两个版本之间来回） |
| **按租户选快照**（本方案） | `Registry` 加一张表 | 已经有 `eval-` 租户这层隔离，直接复用；线上租户的路径**一个字不动** |

四个决定：

- **变体是「覆盖」不是「复制」**：`variants/<name>/<rel>` 存在就用它，不存在回落已发布
  那份。所以「这一轮只改一个 agent」不需要复制整个提示词集；代价是变体目录里**多放一份**
  等于把那份冻结（已发布后来改了、变体读的还是它自己那份），`GET /admin/prompts?variant=`
  会报每条的 `source`，就是为了让这件事看得见。
- **选版本按租户，不按请求头**：租户来自鉴权结果，请求头能被伪造。而「谁能拿候选版本
  跑一遍」必须由凭据决定，不能由调用方自己声明。
- **每个变体一套 app/runner**：提示词在 `build()` 时就烤进 app，共用 entry 不可能有
  两套 system。代价是 2 变体 × N agent 个 app —— 与「一 agent 一 runner」的形状一致。
- **重载对所有表一次换完**：只换一半（已发布换了、影子没换）会让「这一轮验的就是这份
  组合」这个前提不成立，而且不会有任何报错。

配置校验刻意严格：前缀重叠、空 `tenants`、**空前缀**、保留名 `published`、非法名
（会进文件路径）全部启动期报错。空前缀是这里唯一能捅出的事故 —— 它会把所有租户
悄悄切到候选上。
