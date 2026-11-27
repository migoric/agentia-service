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

### 3. `tasks/get` 返回的 `contextId` 是占位

引擎的 `TaskRecord` 不存 `contextId`（它不认识这个协议概念），所以反查不了。
`src/protocols/a2a/methods.ts` 的 `contextOf` 返回 `unknown#<agentId>` ——
诚实标注「不知道」，而不是每次生成一个新 UUID（那会让客户端以为上下文变了）。

什么时候该修：需要跨请求追溯 context 时，在 `intent_session` 表加一列
`task_id → context_id` 的反向索引（写入点已经在 `onDispatched` 里）。

### 4. 意图层的 `intent.route` 事件里 `chosen` 是 `'(由 dispatch 决定)'`

决策发生在工具调用之前，但**派给谁**是模型在 `dispatch` 的入参里给的。
所以目前事件里只有 `candidates` 与 `reason`，`chosen` 从 dispatch 的返回值才能知道
（`onDispatched` 回调里已经拿到 `agentId`）。

什么时候该修：把 `onDispatched` 拿到的 `agentId` 回填进这个事件（需要把事件写入点
从「run 结束后」挪到「dispatch 返回时」）。

### 5. `message/stream` 是轮询，不是 trace 帧直出

`streamTaskUpdates` 每 250ms 轮询一次 `runner.poll`，只在**状态变化**时发帧。
理由：一次 run 的 trace 帧可能几百条，直接转发会让客户端收到大量无关事件，
而且那是引擎内部形状（与 A2A 的 `status-update` 完全两套）。

代价：状态变化的可见延迟最多 250ms；文本增量（逐字）拿不到，只有最终 artifact。
什么时候该修：需要逐字流时，接引擎的 increment 事件出口（`traceEvents`），
在 `map.ts` 里加一条 `status-update → text delta` 的翻译，而不是把原始帧透出去。

### 6. 内部凭据是进程内随机值

`dispatch` 回打自己用的 `x-internal-token` 是启动时 `randomBytes(32)` 生成的，
只在内存里。跨机器部署（意图层与业务 agent 不在同一进程）时必须改成配置里的固定值，
那时它就是一个普通的服务间凭据 —— 意味着它需要轮换与审计。

### 7. `infra`：镜像里没有 `tini` / init

容器里 `node` 是 1 号进程，SIGTERM 由它自己处理（`main.ts` 里注册了），所以现在是对的。
但如果将来在容器里再拉子进程（比如 `resumePending` 起 worker），就需要一个 init 来收割僵尸。

---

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
