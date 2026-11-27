# A2A 协议对接（锁定版本 + 状态映射）

## 1. 锁定的草案版本

`protocolVersion = "0.3.0"`（`src/agents/card.ts` 的 `A2A_PROTOCOL_VERSION`）。

A2A 仍是草案期，字段名改过好几轮（`message.parts[].type` → `kind`、`TaskState.canceled`
单 `l`、`artifactId` 从 `id` 改名）。**把版本号写死在 card 里、并在 `docs/decisions.md`
记下升级时要改哪两个文件**，比「跟着上游 nightly 兼容」可靠 —— 后者会让今天能跑的客户端
在某个上游 PR 合并后静默失效。

升级清单只有两处：`src/protocols/a2a/map.ts`（状态映射与任务形状）与
`src/agents/card.ts`（能力声明的字段名）。其余文件不出现协议字面量。

## 2. 五法

| 方法 | 入口 | 说明 |
|---|---|---|
| card | `GET /.well-known/agent-card.json`、`GET /agents/<id>/.well-known/agent-card.json` | 根 card 描述「这个服务的意图入口」，per-agent card 描述单个 agent |
| `message/send` | `POST /a2a`、`POST /agents/<id>/a2a` | 意图入口返回 `Message`，直连返回 `Task` |
| `message/stream` | 同上 | SSE，帧为 `task` → `status-update`* → `artifact-update` |
| `tasks/get` | 同上 | `{"id": "<taskId>"}` |
| `tasks/cancel` | 同上 | 终态任务回 `-32002` |

错误码（`src/protocols/a2a/rpc.ts`）：

| 码 | 含义 |
|---|---|
| `-32700` | body 不是合法 JSON |
| `-32600` | 不是合法 JSON-RPC 2.0 |
| `-32601` | 方法不支持 |
| `-32602` | 参数不合法（含「未知 agent」——与越权**同码同文案**，避免枚举） |
| `-32001` | 任务不存在 |
| `-32002` | 任务不可取消（已终态） |
| `-32004` | 该 task 无法按审批处理 |
| `-32005` | 只受理 `text` part |

## 3. 状态映射（唯一真值：`src/protocols/a2a/map.ts`）

| 引擎 `RunStatus` | A2A `TaskState` | 备注 |
|---|---|---|
| `queued` | `submitted` | 已受理未开跑 |
| `running` | `working` | |
| `suspended` | `input-required` | **唯一需要翻译的语义**：引擎的「等审批 / 等时刻」在 A2A 里是「等你给输入」 |
| `succeeded` | `completed` | 带 `artifacts` |
| `failed` | `failed` | `artifacts` 里放 `error.message` |
| `cancelled` | `canceled` | 注意单 `l` |

`suspended` **不是终态**：审批通过后会接着跑。所以 `waitForSettle` 见到 `suspended`
就返回（客户端据此发下一条消息），而 `message/stream` 在送出 `input-required` 后
结束这一轮流（不吊住连接）。

## 4. 三个 id 的语义

| id | 粒度 | 谁生成 | 用途 |
|---|---|---|---|
| `contextId` | 会话（天级） | 客户端首轮不带则由服务端生成，之后原样带回 | 映射到引擎 `sessionId = contextId#agentId` |
| `taskId` | 请求（一次 `message/send`） | 引擎 | 查询、审批、取消都靠它 |
| `messageId` | 单条消息 | 客户端 | **幂等键**：重投同一条不会开第二个任务 |

多轮的形状是「**同一个 `contextId` 下的新 task**」，不是「同一个 task 反复答疑」——
后者会让引擎的会话历史与任务状态两套生命周期打架。

例外是「继续那个任务」：带 `taskId` 回来时落到**那个 task** 上 —— 挂起原因是审批就走
`approve`，是时间挂起就走 `signalTask`。做成新任务会让子 agent 丢掉已收集的参数，
把同一个问题再问一遍，而日志里一切正常。

## 5. 审批在 A2A 上怎么表达

引擎原生的审批是结构化的：`POST /tasks/:id/approve` 收逐 `tool_use_id` 的决定。
A2A 没有这个字段，所以 v1 的做法是**从用户那句话里判定**（`parseApprovalReply`）：

- 先判拒绝词（`拒绝/不批/不同意/不要/取消/reject/deny/no/cancel`），再判批准词；
- **都判不出来就按拒绝处理**（不可逆动作在语义不清时不该执行）；
- 精确审批请用引擎原生端点，A2A 这条是「让 A2A 客户端也能把流程走完」的兜底。

这条粗糙处被如实记在 `docs/decisions.md`，不假装它是协议能力。

## 6. 一个最小可跑的例子

```bash
# 1. 看有什么
curl -s localhost:8080/.well-known/agent-card.json | jq '.skills'

# 2. 发一条（意图入口，服务自己决定派给谁）
curl -s localhost:8080/a2a -H 'content-type: application/json' -d '{
  "jsonrpc":"2.0","id":"1","method":"message/send",
  "params":{"message":{"role":"user","parts":[{"kind":"text","text":"帮我退款 INV-1001"}],
                       "messageId":"m-1","contextId":"c-1"}}
}' | jq -r '.result.status.state'
# → input-required

# 3. 带上 taskId 批准（同一个 task 继续，不是新任务）
curl -s localhost:8080/a2a -H 'content-type: application/json' -d '{
  "jsonrpc":"2.0","id":"2","method":"message/send",
  "params":{"message":{"role":"user","parts":[{"kind":"text","text":"批准"}],
                       "taskId":"<上一步的 id>","contextId":"c-1"}}
}' | jq -r '.result.status.state'
# → completed
```
