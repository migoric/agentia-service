# 变更日志

本文件记录这个服务的每个已发布版本。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)，但 **`0.x` 期间 minor 允许带破坏性变更**
（必须单列在 `### 破坏性变更` 下），1.0 之后才切换到标准 semver 约束。

发 npm（`@migor/agentia-service`）；「已发布」= npm 上有这个版本 + annotated tag + GitHub Release。

## [Unreleased]

### 新增

**候选提示词变体（影子租户）：两套快照在同一个进程里并存。**

RSI 远程验证一直是「把候选写到线上唯一那份提示词，验证期间对外服务的就是候选」
（harness 侧 `remote.allowStaging` 签的就是这个字）。多 agent 生产环境不可接受，
而问题不在「能不能改」，在「只有一个版本槽」。

- `service.json` 新增 `variants.<name>.tenants`（租户名前缀）。命中前缀的请求走该变体，
  其余请求不变。正文在 `<promptsDir>/variants/<name>/…`，**缺哪份回落到已发布那份**。
- `PUT /admin/prompts/:agent?variant=<name>` 把候选写进变体槽（目录可不存在）；
  `GET /admin/prompts` 一次报出已发布与各变体的 digest —— 「线上没变、影子是候选」
  这条判据必须在**同一次响应**里能看到，分两次读中间可能被重载。
- 变体的 app/runner 与已发布那份各自独立（提示词在 `build()` 时就烤进 app，共用 entry
  不可能有两套 system）；重载对**所有**表一次换完，只换一半会留下「验的就是这份组合」
  这个前提不成立的中间态。
- 配置校验：前缀重叠、既无 `tenants` 又无 `percent`、空前缀、保留名 `published`、非法名（会进文件路径）
  一律启动期报错。空前缀特别危险 —— 它会把所有租户悄悄切到候选上。
- **金丝雀按比例放量**：`variants.<name>.percent`（1–100 整数）让没命中 `tenants` 前缀的租户按
  `FNV-1a(tenant) % 100` 稳定分桶（`variantBucket`），按配置顺序占区间；同一租户每次请求落同一槽。
  前缀命中优先于比例；各变体 `percent` 之和超过 100 启动期报错。

### 变更

- 重载回收（`retired`）与 `findTask` 都按「已发布 + 各变体」扫描：只扫已发布那份时，
  影子在飞的任务会在停机时被掐断（日志还写着「已排空」），`/tasks/<id>` 也会对影子
  任务报 404 —— 而「评测能读回自己的结果」正是 RSI 的前提。
- trace 的 `promptVersion` 标签在变体请求上就是**候选**的 digest，不需要新增字段：
  线上与影子在同一个字段里自然分开，harness 事后核对读的就是它。

## [0.3.2] - 2026-11-30

### 修复

**Fastify 5.12 起 `disableRequestLogging` 是弃用选项，启动时会打 `FSTDEP023`。**

行为本身没变（我们本来就不记请求进出两条），但每次起服务都往日志里写一行弃用警告，
在 `LOG_LEVEL=info` 的生产环境里等于自造噪音，而 6.0 会直接移除这个选项 —— 到那时
升级是启动失败，不是警告。

- 换成语义相同的新位置：`logController: new LogController({ disableRequestLogging: true })`
- 日志行为逐字不变：`req.log.error` 照常写，请求进出仍不记

### 变更

**引擎 `0.10.17` → `0.11.2`（`@migor/agentia-pg` 一并到 0.11.2）。**

这是跨机 RSI 的前置条件，不是顺手升级：`struggleSignals(trace)` 与
`costByCapability(trace)` 是 0.11.0 才有的两个派生读数，harness 侧的归因要读它们 ——
服务留在 0.10.17 时，那两列永远是空的，而「空」会被读成「这条 run 没有挣扎」。

- 0.11.x 唯一的破坏性变更（`maxQueued > 0` 需要有限的 `concurrency`）本仓早已在
  `config.ts` 里提前拦住并给出带配置位置的错误，不构成迁移工作
- `@migor/agentia-pg` 的 peer 在 0.11.2 才从 caret 改成 `>=0.10.12`；两个包一起升，
  否则 peer 与主包互斥（这正是本服务此前只能钉在 0.10.17 的原因）
- 147 个用例全绿；没有 API 适配改动

## [0.3.1] - 2026-11-30

### 修复

**0.3.0 的 `bin` 装上就不可用：`dist/main.js` 没有 shebang。**

`npm i` 之后 `node_modules/.bin/agentia-service` 是指向 `dist/main.js` 的软链，Unix 靠文件
首行的 shebang 找解释器；缺了它，shell 会尝试把这坨 JS **当 shell 脚本**执行，报一串
`syntax error near unexpected token`。本仓一直用 `node dist/main.js` 起服务，所以从没暴露过
—— 只有「装包、用 bin」这条路才炸。

- `src/main.ts` 首行加 `#!/usr/bin/env node`（tsc 原样带到 `dist/main.js`）
- `version:check` 的包形态校验增加这一条：首行不是 shebang 直接红
- 库入口（`import`）在 0.3.0 里是好的，不受影响

## [0.3.0] - 2026-11-30

> **已知问题（0.3.1 已修）**：`bin` 不可用 —— `dist/main.js` 缺 shebang，
> `.bin/agentia-service` 的软链会被 shell 当脚本执行。`import` 那条路不受影响。

### 新增

**首次作为可安装的包发布。`private: true` 去掉，定位从「本仓自用」变成「别人能装的业务框架」。**

- `exports` / `main` 指向新的 `dist/index.js`（`src/index.ts` 只导出、不执行）。此前 `main`
  指向 `dist/main.js` —— 那个文件末尾就 `main().catch(...)`，使用者写一句
  `import { assembleService }` 就会在自己进程里起一个服务器，端口被占、测试进程不退出都
  从这里来。进程入口留在 `bin`，公共 API 与它分开
- `publishConfig.access: "public"`：scoped 包默认 restricted，不写这条发布即失败
- `files` 补 `prompts`（示例提示词）与 `docs`（A2A 契约与决策记录）：`npx` 起来的人手里
  要有可改的提示词，否则第一个 agent 只能凭想象写
- `scripts/version.mjs` 的 `version:check` 增加**包形态校验**：`private` 缺席、
  `access: public`、入口不指向进程启动文件、`files` 含 `prompts`。这四条本地测试都测不出来
- README：「作为库使用」一节（含停机顺序）、发版流程补 `npm publish`

## [0.2.4] - 2026-11-30

### 修复

**挂起的任务报「工具调用 0 次」，而模型明明已经把退款单递上去了。**

审批闸是回合级「全有或全无」（`engine/turn.ts` 的 `executeTurnTools`）：有待批调用时整回合
一个工具都不执行，于是 trace 上没有任何 `tool.input` 事件。读数只看 trace，就把「它在等人
批退款」印成「一次都没调」——HITL 用例里最该断言的「退哪张、退多少」因此永远问不出来。

- `toolInvocations` 追加**待批调用**：名字与入参取自 `result.suspendedMessages`（引擎为
  HITL 留的完整历史），id 用 `pendingApprovals` 收窄（同回合里没标审批的工具没执行，
  报成调用就是编造）
- `toolCallCount` 也计入待批（口径是「模型发起过几次」）—— 否则看板在等人批时印出 0 工具

## [0.2.3] - 2026-11-30

### 新增

- **`PUT /admin/prompts/:agent`：写入一份提示词正文并重载。**

  为跨机部署补的出口。此前 RSI 的远程 staging 只有「改文件 + 重载」两条腿，隐含前提是
  harness 与服务共享文件系统；跨机时 harness 改的是自己那台的文件，服务重读的仍是它自己
  那份 —— 候选从未上线，而重载返回 200。于是验证把旧提示词的通过率当成候选的，涨点是噪声。

  写入目标是 `registry` 报的 `source`（不是按 agent id 拼的路径：`agents[].prompt` 用子目录
  或绝对路径时，拼路径会写到别处，而「写成功、重载成功、行为没变」是最难查的失败）。
  全或无：正文写坏了、或重载失败，都还原原字节并再重载一次，返回 400 且 `applied: false`；
  响应带上新版本的 digest，调用方可以直接对账「候选是不是真的生效了」。

  未配置提示词文件的 agent 返回 404（不要在服务上凭空造文件），未知角色的写入是 403。

## [0.2.2] - 2026-11-30

### 新增

- **A2A metadata 多了 `toolInvocations`：工具调用明细（名字 + 入参，按真实顺序）。**

  `toolCalls` 数的是 capability span（业务工具不建 span ⇒ 恒空），`toolCallCount` 只有次数
  （答得了「动没动手」，答不了「动对了没有」）。远程评测要断言「退的是哪张单、金额对不对」
  「该拒绝时是不是真没发退款单」，这两个都给不了 —— 于是「答案对但过程脏」在远程模式下
  是满分。

  明细直接来自 trace 的 `tool.input` 事件：服务端手里有完整 trace，每条事件都带着工具名
  与入参，只是此前没通过 A2A 报出去。上限 100 条、单条入参截断 2000 字符（metadata 走 HTTP，
  不该被一个巨型入参撑爆）。

  三态与 `toolCallCount` 一致：**缺席** = 没有 trace（不知道）；**空数组** = 跑了但一次
  没调（这本身是证据）。

### 说明

- 需要 harness ≥ 0.6.6 才消费得到：旧版 harness 不认这个字段，工具类断言在远程模式下
  仍会判「（无调用）」。

## [0.2.1] - 2026-11-30

### 新增

- **A2A metadata 多了 `toolCallCount`：工具调用总次数（含普通 `@Tool`）。**

  已有的 `toolCalls` 数组数的是 capability span，只覆盖技能 / 子 agent / MCP 工具 —— 引擎
  的 `SpanKind` 只有 `run | capability | llm.turn`，**普通工具不建 span**，只留回合上的
  `tool.output` 事件。而业务 agent 里查单、算账、发消息这类普通工具才是绝大多数：只报数组，
  远程评测报告里的「工具调用」在业务场景下恒为 0，人读到的是「一次都没调」。

  两个口径并存，别互相替代：数组回答「该改哪个文件」（归因要名字），次数回答「到底有没有
  动手」。取自引擎的 `runSummary(trace).toolCalls`（与 harness 本地跑同一个函数）。
  拿不到 trace 就**不写**这个字段（不知道 ≠ 0 次）。

### 修复

- **`usageOf` 在「有 result、没 trace」时抛异常。** 写的是 `rec.result?.trace.totalUsage`，
  可选链只作用到 `result` 上；任务没跑完 / trace 没落盘时整个 metadata 装配失败，而这只该
  让用量读成「不知道」。

## [0.2.0] - 2026-11-29

首个带 tag 的版本。在此之前没有 tag，`0.1.0` 是事后补记的起点。

### 新增

- **意图层提示词外置成资产**：`prompts/router.md`（YAML frontmatter + 正文），
  与 agentia-harness 的 agent 资产同格式，同一份文件两侧都能读。此前 router 的系统提示词
  硬编码在代码里，导致「router 自己答错」这类失败无法被 RSI 闭环修 —— 那不是技能的问题，
  改技能改不好它。
- `/admin/prompts` 报每个 agent 的提示词来源文件与 digest（需 admin 角色）。
- `/admin/reload` 重读提示词文件并整体换表，返回谁改了、谁没变（需 admin 角色）。
  刻意不 watch 文件：编辑器写文件不是原子的，watch 会把「半写完的文件」当成一版提示词。
- A2A 的 `metadata` 报 `toolCalls`，远程归因才能落到具体技能而不是只到 agent。
- `/admin/health` 报每个 agent 的在飞 / 挂起读数（`/healthz` 只看默认 agent）。
- `tests/scoreboard.test.ts`：README 里写的用例数由测试现场复算守着，改了用例不改数字会红。

### 修复

- **治理挂在业务不经过的路径上（P0+P1）**：审计发现限流、配额、租户隔离接在 `/run`
  这类引擎原生入口上，而业务实际走的是 `/a2a` 与 `/agents/<id>/a2a` —— 等于没接。
  现在治理在两条入口上都生效，并有测试分别钉住。
- 流式响应从「按 chunk 转发」改成事件驱动，避免上游慢时客户端拿到半截就断。
- `contextId` 的归属明确为服务侧生成（客户端传的只作提示），修掉多轮串话。

### 破坏性变更

无。`0.1.0` 从未被部署到生产，不存在需要迁移的调用方。

### 已知问题

- 依赖停在 `@migor/agentia ^0.10.17`：`@migor/agentia-pg@0.11.1` 的 peer 范围仍是
  `@migor/agentia@^0.10.12`，装 0.11.x 会 ERESOLVE。等上游修 peer 后随 agentia 0.11.2 升。

## 0.1.0 - 2026-11-28

> 这一版**没有 tag**（当时还没有发版流程），此节为 0.2.0 发版时事后补记。
> 版本号的依据是那段时间 `package.json` 里的 `version` 字段。

起点：首个可部署版本。

### 新增

- Fastify 宿主 + A2A 0.3.0（`message/send`、`tasks/get`、`tasks/cancel`、SSE 流）。
- 意图层 `dispatch`：服务自己决定派给哪个 agent，支持消歧与多轮澄清（`maxClarifyTurns`）。
- 三档鉴权：`none` / `apikey`（常数时间比较）/ `jwt`（RS256/ES256，alg 白名单 + 声明全查）。
  鉴权发生在读 body 之前。
- OpenAI 兼容层：`/v1/chat/completions`、`/v1/models`。
- 租户隔离、评测配额、Prometheus 指标接线。
- `deploy/`：两阶段构建的 Dockerfile、compose（PG + service）、容器内 service.json。
- `AGENTIA_MOCK=1` 假 Anthropic 端点，零 key 跑通整条链路。

[Unreleased]: https://github.com/migoric/agentia-service/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/migoric/agentia-service/releases/tag/v0.2.0
