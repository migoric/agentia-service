# agentia-service

多 agent 业务宿主：租户、鉴权、A2A、OpenAI 兼容、意图路由，跑在 `@migor/agentia` 之上。

一句话定位（与另两个仓的边界）：

| 仓 | 是什么 | 成本归谁 |
|---|---|---|
| `agentia` | 引擎：run / 工具 / 审批 / 会话 / trace | 零运行时依赖，语义稳定 |
| **`agentia-service`** | **业务宿主：装 agent、接协议、管租户、上生产** | **平台成本（DB、进程、协议兼容）记在这里** |
| `agentia-harness` | 判据层：采样、评测、RSI | 可复现、可审计、可回滚 |

## 3 分钟跑起来

```bash
npm install
AGENTIA_MOCK=1 npm start -- --config service.example.json
# 零 key 也能跑通整条链路（假 Anthropic 端点）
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
里但不对外暴露，做灰度用）。

三个容易踩的坑（都是实测踩过的）：

1. `@Tool` 的 `schema` 在**类定义阶段**求值 —— 想用构造参数就得用**工厂函数闭包**
   （见 `src/intent/dispatch.ts` 的 `createDispatchTools`），不能写 `this.xxx`；
2. 工具名**不会**自动转 snake_case，必须显式写 `@Tool({ name: 'list_capabilities' })`；
3. `@Tool` 只收 input，**拿不到 run 上下文**（没有 `ToolRunContext` 参数）。

## 配置

`service.json` 是**装配清单**，不是编排 DSL。出现 `when` / `if` / `steps` / `onError` /
`retry` / `fallback` 这类键会在加载期直接报错（ADR D8：逻辑是代码，装配是数据）。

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
里可用；引用的变量不存在时**加载期报错**，不会静默变成空串。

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

## 鉴权三档

| 模式 | 用途 | 说明 |
|---|---|---|
| `none` | 本地 / 内网 | `x-internal-token` 仍然有效（否则 dispatch 的租户会丢） |
| `apikey` | M2M | 常数时间比较，不在错误里回显 key；`agentIds` 限定可访问范围 |
| `jwt` | 对接 IdP | RS256/ES256，只用 `node:crypto`；alg 白名单、`exp/nbf/iss/aud` 全查 |

**鉴权发生在读 body 之前**（`tests/auth.test.ts` 用「声明 100MB 但不发 body」的裸 socket
钉住这条）：否则一条便宜连接就能把内存与带宽耗光。

## 部署

```bash
# 一套起全（PG + service）
POSTGRES_PASSWORD=... AGENTIA_API_KEY=... ANTHROPIC_API_KEY=... \
  docker compose -f deploy/docker-compose.yml up -d --build
```

细节（两阶段构建、停机窗口、探针语义、没有构建机时怎么发）见
**[deploy/README.md](deploy/README.md)**。

## 开发

```bash
npm run check     # typecheck + lint + test + build（CI 口径）
npm test          # 123 个用例，全部真端口 + 真 HTTP（数字由 tests/scoreboard.test.ts 现场复算守着）
```

测试为什么这么写（为什么不用 `app.inject()`、为什么要起假 Anthropic 端点）见
`docs/decisions.md` 末节。
