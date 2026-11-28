# 部署

三种形态，选一种即可。共同的前提：**store 必须是 PG**（`dsn: "memory"` 只用于本地跑通，
重启会丢任务、会话与意图绑定 —— 「重启后接管未完成任务」这条能力在内存模式下不存在）。

## 一、一套起全（PG + service）

```bash
POSTGRES_PASSWORD=... \
AGENTIA_API_KEY=... \
ANTHROPIC_API_KEY=... \
AGENTIA_PUBLIC_URL=http://192.168.1.10:8080 \
  docker compose -f deploy/docker-compose.yml up -d --build
```

`AGENTIA_PUBLIC_URL` 不是「好看的对外地址」：意图层派发时**回打这个地址**
（`dispatch` 走真实 HTTP，loopback 也一样），写错会让 `dispatch` 连不上自己 ——
表现为「A2A 直连正常、意图入口永远 failed」。

## 二、接现成的 PG

把 compose 里的 `db` 服务删掉，`DATABASE_URL` 指向现成库。库里的表由服务自己建
（`CREATE TABLE IF NOT EXISTS`），第一次启动即可用：

| 表 | 谁写 |
|---|---|
| `tasks`（`PgTaskStore`，表名可配） | 引擎的 `AsyncRunner` |
| `session`（`PgSessionStore`，保留最近 40 轮） | 引擎的会话通道 |
| `intent_session` | 意图层的绑定表（`contextId → agentId`） |

## 三、构建机就是 NAS / 没有本地 Docker

源码只能以压缩包上岛时（本项目在 NAS 上验证过这条路）：

```bash
tar czf app.tar.gz src prompts package.json package-lock.json tsconfig.json
# Dockerfile 用 ADD（会自动解压 tar.gz）代替 COPY 源码树
```

`prompts/` 要一起打进去：`service.json` 的 `promptsDir` 指向它，缺了会在**启动期**失败
（而不是起一个「提示词是空的」的 agent）。

`Dockerfile` 里 `ADD app.tar.gz ./` 之后就是常规流程。这样构建上下文只有两个文件
（`Dockerfile` + `app.tar.gz`），适合只提供「上传文件 + 创建 Compose 项目」两件事的
远程管理通道。

## 改提示词：挂宿主目录 + 一次重载

镜像里那份 `prompts/` 只是「没挂卷也能起来」的兜底。要能改文件就生效，把它挂掉：

```yaml
services:
  agentia-service:
    volumes:
      - ./prompts:/app/prompts:ro
```

然后：

```bash
# 改宿主上的 ./prompts/report.md
curl -X POST http://<host>:<port>/admin/reload \
  -H "authorization: Bearer $AGENTIA_ADMIN_KEY"
curl -H "authorization: Bearer $AGENTIA_ADMIN_KEY" http://<host>:<port>/admin/prompts
```

两个管理端点都要 `admin` 角色（`service.json` 里那条 key 的 `roles` 要带 `"admin"`）。
文件坏了（缺失 / 空 / frontmatter 未闭合）时重载返回 400 且**旧版本继续服务** ——
先建新表再整体换，不会留下半新半旧的状态。

`ro` 是刻意的：容器不该改它的提示词，改的地方只有一个（宿主或 CI 的产物目录）。

## 三个必须配对的时间参数

| 参数 | 默认 | 作用 |
|---|---|---|
| `SHUTDOWN_GRACE_MS` | 3000 | 标 `draining` 之后等的窗口：让 LB 真的把流量摘掉 |
| `DRAIN_TIMEOUT_MS` | 20000 | 等引擎在飞请求收口的上限 |
| `stop_grace_period`（编排层） | — | **必须 > 上面两者之和**，否则 SIGKILL 会把正在收口的任务一起带走 |

停机顺序是固定的：标 `draining`（`/readyz` 立刻 503）→ 等窗口 → `handler.drain()`
→ 关 Fastify → 关连接池 → 退 0。顺序反了会「重启一次丢一批任务」。

实测（NAS 上真跑）：`收到信号 SIGTERM` → 5.0s 后 `引擎已排空 drained:true` → 容器重启。

## 运维旋钮（env）

| 变量 | 默认 | 作用 |
|---|---|---|
| `AGENTIA_RESUME_SCAN_MS` | 30000 | 恢复扫描间隔：认领孤儿任务、催到期唤醒、审批超时。`0` = 只启动扫一次 |
| `AGENTIA_RETENTION_DAYS` | 0（关） | 清掉早于 N 天未更新的意图绑定 / 任务归属 / 会话历史。**不配就不删数据** |
| `AGENTIA_RETENTION_SWEEP_MS` | 21600000 | 保留期巡检间隔（6h） |
| `AGENTIA_INTERNAL_TOKEN` | 每进程随机 | 服务间凭据（dispatch 回打自己用）。**多副本必须显式设同一个值**，否则 LB 转到别的副本会 401；≥16 字符 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 不设 | 打开 OTLP/JSON trace 导出（如 `http://collector:4318`） |
| `TRACE_PATH` | 不设 | 额外落一份 JSONL trace（调试/留档） |

启动时会先扫一次未完成任务（`resumePending`），之后按 `AGENTIA_RESUME_SCAN_MS` 周期扫 ——
**没有这一步，进程崩溃/滚动发布后落在 PG 里的 `running` 任务会永远卡住**（之前的注释写着
「重启后接管未完成任务」，但代码里没有任何调用者）。

### 多副本的边界（先读再扩）

- **同步 `/run`** 可以多副本（无状态）。
- **A2A / 意图层 / OpenAI 端点**会走 `runner.submit` 或 `app.run`，任务流跨进程只能降级
  （`stream.unavailable`），审批 / 取消的互斥是**进程内**的 —— 引擎的
  `agentia/docs/multi-replica.md` 把这条边界写得很清楚：异步面是「单写者 + 粘性路由」，
  不是「多加副本就线性扩」。
- 多副本**必须**设 `AGENTIA_INTERNAL_TOKEN`：意图层的 `dispatch` 回打 `publicUrl`，
  随机 token 在别的副本上校验不过，表现为「直连正常、意图入口时好时坏」。
- `/admin/health` 的读数（`inFlight` / `suspended`）与 `/healthz` 一样都是**本进程**口径，
  聚合要靠监控端。

## 探针语义（别弄反）

| 端点 | 回答的问题 | 谁用 |
|---|---|---|
| `GET /healthz` | 进程活着吗 | 容器 `HEALTHCHECK`（决定要不要重启） |
| `GET /readyz` | 现在能接单吗（store 可用 + 非 draining） | LB / K8s readiness（决定要不要发流量） |

`/readyz` 在 draining 或 store 连不上时回 **503**；`/healthz` 那时仍然是 200 ——
「活着」与「能接单」是两件事，混成一个会出现「PG 抖一下，编排层把所有副本重启」。

两个探针都**不鉴权**（集群内网抓取，不该要凭据）；其余路径一律要凭据，
且鉴权发生在**读 body 之前**（100MB 声明体实测 12ms 回 401）。

## 上线前自查

```bash
B=http://<host>:8080; K=<AGENTIA_API_KEY>
curl -s $B/readyz                                        # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' $B/v1/models    # 401（没凭据）
curl -s -H "authorization: Bearer $K" $B/agents          # agent 清单
curl -s -H "authorization: Bearer $K" $B/.well-known/agent-card.json | jq .protocolVersion
```

## 没有模型 key 时怎么验

`AGENTIA_MOCK=1` 会起一个本地假 Anthropic 端点（`src/mock/server.ts`），整条链路
（A2A → 意图层 → 子 agent → 汇总 → PG）都能真跑。它的用途是**把「部署坏了」和
「模型没配额」分成两个错误** —— 混在一起时人会先去查 key，而问题在别处。

假模型有三个人工故障标记（只对业务 agent 生效）：文本含 `慢` → 延迟 3s；含 `炸` → 回 500；
含 `天气` → 意图层直接拒答。它们是为「预算内主动降级」「失败不换人」「没能力就拒」
三条判据准备的可测入口。

接真模型时：删掉 `AGENTIA_MOCK`，给 `ANTHROPIC_API_KEY`（`ANTHROPIC_BASE_URL` 可指向
自建网关）。
