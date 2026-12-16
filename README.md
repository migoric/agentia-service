# agentia-service

多 agent 业务宿主：租户、鉴权、A2A、OpenAI 兼容、意图路由，跑在 `@migor/agentia` 之上。

[![ci](https://github.com/migoric/agentia-service/actions/workflows/ci.yml/badge.svg)](https://github.com/migoric/agentia-service/actions/workflows/ci.yml)
![node](https://img.shields.io/badge/node-%E2%89%A522-3c873a)
![version](https://img.shields.io/badge/version-0.3.2-blue)
![status](https://img.shields.io/badge/status-0.x%20%C2%B7%20API%20may%20change-orange)

## 目录

- [这是什么](#这是什么) · [要求](#要求) · [3 分钟跑起来](#3-分钟跑起来)
- [端点](#端点) · [作为库使用](#作为库使用) · [装一个 agent](#装一个-agent) · [配置](#配置) · [鉴权三档](#鉴权三档)
- [目录结构](#目录结构) · [部署](#部署) · [版本与发版](#版本与发版)
- [开发](#开发) · [故障排查](#故障排查) · [相关文档](#相关文档) · [许可](#许可)

## 这是什么

一句话定位（与另两个仓的边界）：

| 仓 | 是什么 | 成本归谁 |
|---|---|---|
| [`agentia`](https://github.com/migoric/agentia) | 引擎：run / 工具 / 审批 / 会话 / trace | 零运行时依赖，语义稳定 |
| **`agentia-service`** | **业务宿主：装 agent、接协议、管租户、上生产** | **平台成本（DB、进程、协议兼容）记在这里** |
| [`agentia-harness`](https://github.com/migoric/agentia-harness) | 判据层：采样、评测、RSI | 可复现、可审计、可回滚 |

刻意**不做**的三件事：不做编排图（那是调用方的业务逻辑）、不做向量库、不做前端。
`service.json` 是装配清单不是 DSL —— 出现 `when` / `steps` / `onError` 这类键会在加载期
直接报错（ADR D8：**逻辑是代码，装配是数据**）。

## 要求

| 项 | 要求 | 说明 |
|---|---|---|
| Node | **≥ 22** | 用了内建 `node:test`、`fetch`、`AbortSignal.timeout` |
| 存储 | 内存 / PostgreSQL | `store.dsn` 选 `"memory"` 可零依赖起；PG 走 `@migor/agentia-pg` |
| 模型 | Anthropic 兼容端点 | `AGENTIA_MOCK=1` 可全程假端点，不花 token |
| 镜像 | 无（可选） | `deploy/Dockerfile` 两阶段构建，非 root 运行 |

## 3 分钟跑起来

```bash
# 本仓不发布 npm 包（private），从源码跑：克隆后构建
git clone git@github.com:migoric/agentia-service.git && cd agentia-service
npm ci && npm run build

# 内置示例提示词，零 key 也能跑通整条链路
AGENTIA_MOCK=1 npm start -- --config service.example.json
```

```bash
curl -s localhost:8080/healthz | jq
curl -s localhost:8080/.well-known/agent-card.json | jq '.protocolVersion, .skills'
curl -s localhost:8080/agents
```

发一条 A2A（意图入口，服务自己决定派给谁）：

```bash
curl -s localhost:8080/a2a -H 'content-type: application/json' -d '{
  "jsonrpc":"2.0","id":"1","method":"message/send",
  "params":{"message":{"role":"user","parts":[{"kind":"text","text":"帮我退款 INV-1001"}],
            "messageId":"m-1","contextId":"c-1"}}
}' | jq '{state: .result.status.state, pending: .result.metadata.pendingApprovals}'
```

`GET /healthz` 与 `GET /readyz` 的差别是刻意的：前者答「进程活着」，后者答「**能接单**」
（store 可用且非 draining）。容器健康检查用 `healthz`，负载均衡摘流用 `readyz`。

## 端点

| 路径 | 用途 |
|---|---|
| `GET /healthz` | 活着（含在飞 / 挂起读数）。容器健康检查用它 |
| `GET /readyz` | **能接单**（store 可用、非 draining）。LB 用它 |
| `GET /metrics` | Prometheus / OpenMetrics 文本 |
| `GET /agents`、`GET /agents/<id>/.well-known/agent-card.json` | agent 清单与卡片 |
| `POST /a2a` | A2A 意图入口（服务决定派给谁） |
| `POST /agents/<id>/a2a` | A2A 直连（显式指定，**不被改派**） |
| `POST /v1/chat/completions`、`GET /v1/models` | OpenAI 兼容 |
| `POST /run`、`POST /tasks`、`GET /tasks/:id` … | 引擎原生（只绑定 default agent，见 `docs/decisions.md` D3） |
| `GET /admin/prompts` | 每个 agent 的提示词来源文件与 digest（**要 admin 角色**） |
| `POST /admin/reload` | 重读提示词文件并换表（要 admin 角色）；返回谁改了 |
| `GET /admin/health` | 每个 agent 的在飞 / 挂起读数（要 admin 角色）；`/healthz` 只看默认 agent |

协议细节（版本、状态映射、错误码、多轮与审批）见 **[docs/a2a.md](docs/a2a.md)**。

## 作为库使用

包同时是**可运行进程**和**可嵌入的库**，两条入口刻意分开：

| 入口 | 用途 | 副作用 |
|---|---|---|
| `bin` → `dist/main.js`（`npm start` 或 `node dist/main.js`） | 起进程 | 读配置、监听端口、收信号 |
| `exports` → `dist/index.js`（`import { assembleService }`） | 嵌进自己的进程 / 测试 | **无**：不监听、不读 env |

`main` 若指向进程入口，`import` 就会在调用方进程里顺手起一个服务器 —— 端口被占、
测试进程不退出都从这里来，所以两条路是分开的。

```ts
import { assembleService, loadConfig } from '@migor/agentia-service';

const config = await loadConfig('./service.json');
const svc = await assembleService({ config, mock: process.env.AGENTIA_MOCK === '1' });

await svc.app.listen({ port: 8080, host: '0.0.0.0' });   // 端口自己决定

// 停机顺序照 main.ts 抄，这串不能省：
svc.markDraining();                                       // /readyz 立刻 503
await new Promise((r) => setTimeout(r, 3_000));           // 等 LB 摘流量
await svc.drain({ timeoutMs: 20_000 });                   // 引擎在飞请求收口
await svc.close();                                        // Fastify → store → 假模型
```

`drain()` 等的是「当前 handler + 重载换下来的旧 runner」。只 `app.close()` 会让重载
期间在飞的任务没人等，表现是重启后少几条任务、而日志写着排空成功。

## 装一个 agent

```ts
// src/agents/manifest.ts 里注册
export const AGENTS: Record<string, AgentDefinition> = {
  sales: {
    id: 'sales',
    name: '销售助手',
    description: '回答销售数据、订单、客户相关问题',   // ← 意图层靠这句话决定派给谁
    skills: [{ id: 'query', name: '查销售', description: '按时间段/区域查销售数据' }],
    defaultModel: 'claude-sonnet-4',
    build(ctx) {
      return createApp({
        name: 'sales',
        providers: [{ provide: 'sales-tools', useClass: SalesTools }],  // 裸类不能直接进 providers
        system: '……',
      });
    },
  },
};
```

然后在 `service.json` 的 `agents` 数组里选中它（`enabled: false` 可以留在 manifest
里但不对外暴露，做灰度用）。`description` 是意图层的唯一判据，写清楚「什么时候该派给我」，
不要写「销售助手」这种等于没说的句子。

三个容易踩的坑（都是实测踩过的）：

1. `@Tool` 的 `schema` 在**类定义阶段**求值 —— 想用构造参数就得用**工厂函数闭包**
   （见 `src/intent/dispatch.ts` 的 `createDispatchTools`），不能写 `this.xxx`；
2. 工具名**不会**自动转 snake_case，必须显式写 `@Tool({ name: 'list_capabilities' })`；
3. `@Tool` 只收 input，**拿不到 run 上下文**（没有 `ToolRunContext` 参数）。

## 配置

`service.json` 是**装配清单**，不是编排 DSL。

```jsonc
{
  "server": { "port": 8080, "host": "0.0.0.0", "publicUrl": "${env:AGENTIA_PUBLIC_URL}" },
  "auth": { "mode": "apikey", "apiKeys": [{ "key": "${env:AGENTIA_API_KEY}", "tenant": "acme" }] },
  "store": { "dsn": "${env:DATABASE_URL}" },   // 或 "memory"
  "promptsDir": "prompts",                                     // 提示词文件根目录（可选）
  "agents": [
    { "id": "report", "default": true, "prompt": "report.md" },// 给了就覆盖代码里的内联 system
    { "id": "billing" }
  ],
  "intent": { "enabled": true, "maxClarifyTurns": 3, "dispatchTimeoutMs": 20000 }
}
```

`"${env:NAME}"` 在 `store.dsn`、`server.publicUrl`、`auth.apiKeys[].key/tenant`、`promptsDir`
里可用；引用的变量不存在时**加载期报错**，不会静默变成空串。这条被 CI 的 docker job
钉着：内置 `service.docker.json` 引用的 env 缺了，镜像启动即非零退出。

### 改提示词不用重建镜像

`agents[].prompt` 指向一个 Markdown 文件（相对 `promptsDir`）。格式**与 agentia-harness 的
agent 资产一致**（YAML frontmatter + 正文），所以同一份 `agents/report.md` 两侧都能读。
改了文件之后调一次重载就生效：

```bash
curl -X POST http://127.0.0.1:8080/admin/reload \
  -H "authorization: Bearer $AGENTIA_ADMIN_KEY"
# {"ok":true,"changed":[{"agent":"report","before":"e98b7c107911","after":"49ec4cf4ae4c",...}],
#  "unchanged":["billing"]}
```

四条刻意设计：

- **显式重载，不 watch 文件**：编辑器写文件不是原子的，watch 会把「半写完的文件」当成一版
  提示词；而在跑评测时那等于把中间态当成候选。什么时候生效必须是可审计的动作。
- **先建新表再整体换**：文件坏了（缺失 / 空 / frontmatter 未闭合）时返回 400 且
  **什么都不改**，不会留下「前两个 agent 新的、第三个还是旧的」这种中间态。
- **换表之后引擎 handler 也跟着换**：提示词在 `createApp` 时烘焙，只换 registry 会让
  `/v1/run` 继续用旧话术、而 `/agents/<id>/a2a` 已经是新的 —— 同一个服务两套行为。
- **要 `admin` 角色**：管理面不能是鉴权后门。`auth.mode: "none"` 的匿名身份自带 admin。

#### 影子变体：两套提示词在同一个进程里并存

RSI（`agentia-harness`）要验一个候选提示词，而线上只有一个实例。让候选覆盖线上那份、
验完再还原，等于**验证期间对外服务的就是候选**。`variants` 就是为了不这么做：

```json
{
  "variants": {
    "shadow": { "tenants": ["eval-"], "description": "RSI 候选" }
  }
}
```

- 命中 `tenants` 前缀的租户（这里是以 `eval-` 开头的，比如 `eval-rsi`）走 `shadow`
  那一套快照；**其余租户一个字都不变** —— 线上跑的还是已发布那份。
- 变体的正文在 `<promptsDir>/variants/shadow/…`，**缺哪份就回落到已发布那份**，
  所以「这一轮只改一个 agent」不需要复制整个提示词集。
- 候选从网线进来：`PUT /admin/prompts/report?variant=shadow`；
  一次 `GET /admin/prompts` 会同时报出两套 digest（判「线上没变、影子是候选」就靠它）。
- **按比例放量（金丝雀）**：`variants.<name>.percent`（1–100 整数）让没命中 `tenants` 前缀的租户
  按 `FNV-1a(tenant) % 100` 稳定分桶（`variantBucket`），按配置顺序占区间（例如 `shadow: 10` 则
  `0–9` 走它、其余仍走已发布）：同一租户每次请求都落同一槽，不会每个请求掷硬币。`tenants` 与
  `percent` 至少给一个；前缀命中优先于比例；各变体 `percent` 之和 ≤ 100，否则启动期报配置错。
- 前缀重叠、空前缀、保留名 `published` 在**启动期**就报配置错 —— 前缀写错会把线上
  悄悄切到候选上，那是这个功能唯一能捅出的事故。

## 鉴权三档

| 模式 | 用途 | 说明 |
|---|---|---|
| `none` | 本地 / 内网 | `x-internal-token` 仍然有效（否则 dispatch 的租户会丢） |
| `apikey` | M2M | 常数时间比较，不在错误里回显 key；`agentIds` 限定可访问范围 |
| `jwt` | 对接 IdP | RS256/ES256，只用 `node:crypto`；alg 白名单、`exp/nbf/iss/aud` 全查 |

**鉴权发生在读 body 之前**（`tests/auth.test.ts` 用「声明 100MB 但不发 body」的裸 socket
钉住这条）：否则一条便宜连接就能把内存与带宽耗光。

## 目录结构

```
src/
  main.ts          进程入口：读配置、装依赖、起监听、装优雅停机
  assemble.ts      配置 → 运行时对象（唯一装配点）
  config.ts        加载与校验 service.json，`${env:}` 解析也在这里
  agents/          agent manifest 与各 agent 的 build()
  intent/          意图层：router 提示词、派发工具、消歧与澄清
  protocols/       a2a/ 与 openai/ 两套协议适配
  server/          Fastify 宿主：app.ts、各路由、引擎挂载、请求上下文
  auth/            none / apikey / jwt 三种鉴权
  tenant/          租户解析与隔离
  store/           任务存储适配（memory / pg）
  observability/   指标、日志、健康读数
  mock/            假 Anthropic 端点（`AGENTIA_MOCK=1`）
prompts/           report.md / billing.md / router.md（可热更）
deploy/            Dockerfile、compose、容器内 service.json
docs/              a2a.md（协议细节）、decisions.md（ADR + 验证记录）
tests/             30 个文件 / 162 个用例，全部真端口 + 真 HTTP
```

## 部署

```bash
# 一套起全（PG + service）
POSTGRES_PASSWORD=... AGENTIA_API_KEY=... ANTHROPIC_API_KEY=... \
  docker compose -f deploy/docker-compose.yml up -d --build
```

细节（两阶段构建、停机窗口、探针语义、没有构建机时怎么发 tar 上 NAS）见
**[deploy/README.md](deploy/README.md)**。

## 版本与发版

发 npm：`@migor/agentia-service`（scoped 包靠 `publishConfig.access: "public"` 才对外可见，
否则默认 restricted 会发布失败或发成一个别人装不到的私有包）。一次发版 = 版本号 +
`CHANGELOG` + `npm publish` + annotated tag + GitHub Release。

```bash
npm run bump minor        # 0.2.0 → 0.3.0，同时把 CHANGELOG 的 [Unreleased] 落成版本节
# 补 CHANGELOG 正文
npm run check             # typecheck + lint + 162 个用例 + build（CI 同口径）
git commit -am 'chore(release): 0.3.0'
git tag -a v0.3.0 -F /tmp/tag-msg.txt    # 用 -F 文件，避免反引号被 shell 吃掉
git push origin main v0.3.0
npm publish --registry https://registry.npmjs.org/   # 本机默认 registry 是镜像，不收 publish
gh release create v0.3.0 --notes-file /tmp/rel-0.3.0.md
```

四条约定：

- **包形态由 `npm run version:check` 钉着**：`private` 必须缺席、`publishConfig.access`
  必须是 `public`、`main`/`exports` 必须指向 `dist/index.js`（指向 `dist/main.js` 会让
  `import` 起服务器）、`files` 必须含 `prompts`。四条任意一条破了，`npm run check` 直接红。
- **`0.x` 语义**：minor 可以带破坏性变更，但必须在 CHANGELOG 里单列 `### 破坏性变更`。
  升 minor 不需要开 deprecation 周期；1.0 之后才按标准 semver。
- **tag 必须 annotated**：`git tag -a`，消息写「这一版的判断」而不只是版本号 ——
  `git show v0.2.0` 应该是能读懂的一段话。
- **tag 推上去不等于发版完成**：GitHub 的 Releases 页是空的，别人从 `/releases` 看不到
  任何版本。必须补 `gh release create`，从 CHANGELOG 取正文。

`npm run bump` 会先做一致性检查：版本节顺序、重复版本号、`package.json` 与
CHANGELOG 最新节是否对得上。这三条错位的共同点是**发出去才发现**，而 tag 打出去之后
撤回要 force push。

## 开发

```bash
npm run dev       # tsx watch，改文件即重启
npm run check     # typecheck + lint + test + build（CI 口径，提交前跑这个）
npm test          # 162 个用例，全部真端口 + 真 HTTP（数字由 tests/scoreboard.test.ts 现场复算守着）
npm run lint:fix  # biome 自动修
```

测试为什么这么写（为什么不用 `app.inject()`、为什么每次起真端口、为什么要起假 Anthropic
端点）见 `docs/decisions.md` 末节。`src/` 里没有一行测试专用分支 —— 想让测试过的就是
线上跑的那条路径。

## 故障排查

| 症状 | 原因 | 处理 |
|---|---|---|
| 启动即退出，报 `缺少环境变量` | `service.json` 里的 `${env:NAME}` 未设置 | 这是刻意的加载期失败，补 env 而不是改成默认值 |
| 容器 healthy 但所有请求 500 | 同上，但被编排器掩盖（`/healthz` 不查配置） | 看 `/readyz` 与启动日志首行 |
| `/readyz` 一直 503 | store 连不上，或进程在 draining | 查 `DATABASE_URL`；draining 只在收到 SIGTERM 后出现 |
| 改了 `prompts/*.md` 不生效 | 没调 `/admin/reload` | 刻意不 watch 文件，见上文 |
| `/admin/*` 返回 403 | key 不是 `admin` 角色 | `auth.apiKeys[]` 里给该 key 加 `role: "admin"` |
| 意图层总派给同一个 agent | 各 agent 的 `description` 太笼统 | 意图层只读这句话，写成「什么问题该找我」 |
| A2A 返回 `tasks/get` 永远 working | 用了 `blocking: false` 但没轮询终态 | 客户端必须轮询到 `completed`/`failed`，服务不主动推 |

## 相关文档

| 文档 | 内容 |
|---|---|
| [docs/a2a.md](docs/a2a.md) | A2A 协议：版本协商、状态机、错误码、多轮与审批 |
| [docs/decisions.md](docs/decisions.md) | ADR（D1–D8）与 NAS 部署验证记录 |
| [deploy/README.md](deploy/README.md) | 镜像构建、停机窗口、无构建机时的发布路径 |
| [CHANGELOG.md](CHANGELOG.md) | 每个版本改了什么、为什么 |

## 贡献

个人项目，但 issue 与 PR 都开着。提交前请跑 `npm run check`；改动协议或配置形状时
请同时更新 `docs/decisions.md` —— 那份文档的用途是让后来的人知道**当时为什么这么选**，
而不是列出所有选项。

## 许可

[MIT](LICENSE) © 2026 migor
