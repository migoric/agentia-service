/**
 * 装配 —— 把「建存储 → 建 registry → 建鉴权 → 建 handler → 挂路由」这条链
 * 抽出来，让 `main.ts`（进程入口）和 `tests/`（进程内）用**同一份**装配逻辑。
 *
 * 为什么要抽：装配逻辑如果只存在于 `main()` 里，测试就只能起子进程 + curl，
 * 于是「测试通过」依赖端口、时序、日志解析；抽出后测试可以 `listen({port:0})`
 * 拿一个真端口，但装配、钩子顺序、路由集合与生产**逐字节相同**。
 * 判据 4/5（鉴权先于 body）尤其需要真端口 + 真 socket，进程内 inject 测不出来。
 */

import { randomBytes } from 'node:crypto';
import type { HttpHandler, TraceSink } from '@migor/agentia';
import { createHttpHandler, createOtlpExporter, jsonlTraceSink, metricsSink } from '@migor/agentia';
import type { FastifyInstance } from 'fastify';
import type { AgentEntry } from './agents/registry.js';
import { Registry } from './agents/registry.js';
import { createAuthenticator } from './auth/index.js';
import type { ServiceConfig } from './config.js';
import { ContextQueue } from './intent/queue.js';
import { startMockAnthropic } from './mock/server.js';
import { DEFAULT_EVAL_PREFIX, excludeTenantPrefix } from './observability/eval-metrics.js';
import { buildFastify } from './server/app.js';
import type { ServiceContext } from './server/context.js';
import { mountEngine } from './server/engine-mount.js';
import { registerA2ARoutes } from './server/routes-a2a.js';
import { registerAdminRoutes } from './server/routes-admin.js';
import { registerDiscoveryRoutes } from './server/routes-discovery.js';
import { registerOpenAIRoutes } from './server/routes-openai.js';
import type { Stores } from './store/index.js';
import { createStores } from './store/index.js';
import { makeApprovalActor, makeAuthorizeTask, makeResolveRunOptions } from './tenant/resolve.js';

/**
 * 解析 `OTEL_EXPORTER_OTLP_HEADERS`（OTel 规范：`key=value,key2=value2`，值可 URL 编码）。
 *
 * 规范里值允许 percent-encoding（常见于带空格/逗号的 token）；解码失败保留原样 ——
 * 一个坏 header 只该导致那一条不被识别，不该让整个导出器起不来。
 */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (key === '' || rawVal === '') continue;
    let val = rawVal;
    try {
      val = decodeURIComponent(rawVal);
    } catch {
      // 非法 percent-encoding：保留原值
    }
    out[key] = val;
  }
  return out;
}

export interface AssembleOptions {
  config: ServiceConfig;
  /** 起假 Anthropic 端点并把 env 指过去（零 key 跑通整条链路） */
  mock?: boolean;
  /** 额外 trace sink（测试用内存 sink） */
  sinks?: TraceSink[];
  /**
   * 注入现成的 stores（缺省按配置新建）。
   *
   * 存在的理由是**可测性**：`resumePending` / 保留期巡检这类「在某个存储状态上才会
   * 发生」的行为，必须能先往 store 里放一条记录再装配 —— 否则只能起 PG 才能测，
   * 而 CI 没有 PG。生产调用方不传。
   */
  stores?: Stores;
}

export interface Assembled {
  app: FastifyInstance;
  ctx: ServiceContext;
  /**
   * **当前**默认 agent 的引擎 handler。是函数而不是值：重载会把默认 agent 的
   * app/runner 整个换掉，持有旧值的一方（停机流程）会对一个已经不接单的实例喊排空。
   */
  engineHandler(): HttpHandler;
  /**
   * 排空：当前 handler + **重载换下来的旧 runner**。
   *
   * 只排当前那个是不够的：重载时正在跑的任务还挂在旧 runner 上，它们的 `drain` 没人等，
   * 进程就退了 —— 表现是「重启后少了几条任务」，而日志写着 `drained:true`。
   */
  drain(opts: { timeoutMs: number }): Promise<boolean>;
  /** 标 draining（`/readyz` 立刻 503），供停机与测试用 */
  markDraining(): void;
  /** 关干净的顺序：Fastify → store → 假模型 */
  close(): Promise<void>;
}

/**
 * 运维旋钮：读非负整数 env。
 *
 * 坏值**响亮失败**而不是回退到缺省：`AGENTIA_RESUME_SCAN_MS=30s` 被静默读成 30 秒或
 * 直接忽略，都违反「配置说了就该按说的做」—— 这一个旋钮还决定「重启后任务能不能续跑」。
 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${name} 必须是非负整数（毫秒），收到 ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * 内部凭据：显式配置优先，否则每进程随机。
 *
 * 随机值只够「单副本 + dispatch 回打自己」用。多副本时 dispatch 会经 LB 落到**别的**
 * 副本上，而每个副本的随机 token 不同 ⇒ 必然 401。跨副本部署必须设同一个
 * `AGENTIA_INTERNAL_TOKEN`（见 deploy/README.md「多副本」一节）。
 */
function resolveInternalToken(): string {
  const configured = process.env.AGENTIA_INTERNAL_TOKEN?.trim();
  if (configured === undefined || configured === '') return randomBytes(32).toString('hex');
  if (configured.length < 16) {
    throw new Error(
      'AGENTIA_INTERNAL_TOKEN 至少 16 个字符 —— 它能绕过用户凭据（以内部身份调用 A2A），太短等于没有',
    );
  }
  return configured;
}

export async function assembleService(opts: AssembleOptions): Promise<Assembled> {
  const { config } = opts;
  // 先校验内部凭据，再建任何资源：它的坏值（太短）必须在启动期失败，
  // 而且不能在「已起了 PG 连接池 / 假模型端点」之后才炸（那会留下没人关的句柄）。
  const internalToken = resolveInternalToken();
  const stores = opts.stores ?? (await createStores(config));

  const sinks: TraceSink[] = [...(opts.sinks ?? [])];
  const tracePath = process.env.TRACE_PATH;
  if (tracePath && tracePath.length > 0) sinks.push(jsonlTraceSink({ path: tracePath }));
  // OTLP：引擎有导出器，但 service 一直没有接线（生产只能落 JSONL 再人工搬）。
  // 端点走标准 env，缺省不开；导出失败由引擎的 flushSinks 吞掉，不击穿业务。
  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (otlpEndpoint !== undefined && otlpEndpoint !== '') {
    // 鉴权走标准 `OTEL_EXPORTER_OTLP_HEADERS`（`k=v,k2=v2`）：harness 的 `/v1/traces`
    // 走控制面鉴权，没有它就只能裸奔或永远 401。空/坏项跳过，观测失败不击穿业务
    const headers = parseOtlpHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS);
    sinks.push(
      createOtlpExporter({
        endpoint: otlpEndpoint,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      }),
    );
  }

  // 假模型必须在建 registry 之前：client 是在 createApp / new AsyncRunner 时
  // 读 env 建出来的，晚了就只有一部分走了假端点（于是「一半通一半不通」）
  let mockServer: { close(): Promise<void> } | undefined;
  /**
   * 假端点把 env 指过去之后，**关掉时必须指回来**。
   *
   * 这是踩过的坑：同一进程里起第二个服务（测试就是这么干的），它把 env 改到自己的
   * 假端点，关掉之后 env 就指向一个死端口 —— 于是**先前那个服务**的后续 run 全部失败，
   * 而报错发生在第一个服务上，看起来像「第一个服务坏了」。
   */
  const prevBaseUrl = process.env.ANTHROPIC_BASE_URL;
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  if (opts.mock === true) {
    const started = await startMockAnthropic();
    process.env.ANTHROPIC_BASE_URL = started.url;
    process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY ?? 'mock-key';
    mockServer = started;
  }
  const restoreEnv = (): void => {
    if (mockServer === undefined) return;
    if (prevBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = prevBaseUrl;
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
  };

  /**
   * 指标：**既是记账的 trace sink，也是 `/metrics` 的出口**。
   *
   * 只把它交给 `createHttpHandler({ metrics })` 是不够的 —— 那个选项只决定「谁来渲染
   * 文本」，记账必须让 trace 真的流过 `sinks`。2026-11-28 实测到的形状就是这个：
   * `/metrics` 打得开、格式正确、所有计数器恒为 0 —— 一个永远不会报错的空面板。
   */
  const metrics = excludeTenantPrefix(
    metricsSink(),
    config.limits?.evalTenantPrefix ?? DEFAULT_EVAL_PREFIX,
  );
  sinks.push(metrics);

  const registry = new Registry({
    config,
    store: stores.taskStore,
    sessionStore: stores.sessionStore,
    ...(sinks.length > 0 ? { sinks } : {}),
  });

  const authenticate = createAuthenticator(config.auth, { internalToken });
  const queue = new ContextQueue();
  let draining = false;
  const readiness = async (): Promise<{ ok: boolean; detail?: string }> => {
    try {
      await stores.ping();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        detail: `store 不可用：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  /**
   * 服务级**同步 run** 账本（OpenAI 兼容端点、意图层 router）。
   *
   * 这两条路径直接 `app.run()`，不经过 `AsyncRunner` —— `runner.drain()` 不知道它们存在，
   * 停机时会被进程退出直接掐断，而日志只会写「引擎已排空」。这里记一笔，`drain()` 等它们。
   * 只存「已定型」的 promise（吞掉结果），避免把业务异常变成 unhandled rejection。
   */
  const syncRuns = new Set<Promise<unknown>>();
  const trackRun = <T>(fn: () => Promise<T>): Promise<T> => {
    const running = Promise.resolve().then(fn);
    const marker = running.then(
      () => undefined,
      () => undefined,
    );
    syncRuns.add(marker);
    void marker.finally(() => syncRuns.delete(marker));
    return running;
  };

  const ctx: ServiceContext = {
    config,
    registry,
    stores,
    authenticate,
    internalToken,
    queue,
    readiness,
    isDraining: () => draining,
    trackRun,
    get syncInFlight() {
      return syncRuns.size;
    },
    reload: () => {
      // 含变体：影子表里的 entry 也会被整表换掉（各自有 app/runner），只回收已发布那份
      // 会让「影子在飞的任务」在停机时被进程退出掐断，而日志写着「已排空」
      const before = registry.allEntries();
      const summary = registry.reload();
      // 变了的那一版才回收：key 带变体前缀，否则 `shadow/report` 与 `report` 会撞在一起，
      // 结果是「影子改了、线上的在飞任务被一起扔进 retired」
      const changed = new Set(
        summary.changed.map((c) => (c.variant === undefined ? c.agent : `${c.variant}/${c.agent}`)),
      );
      for (const entry of before) {
        if (!changed.has(entry.variant === undefined ? entry.id : `${entry.variant}/${entry.id}`)) {
          continue;
        }
        if (entry.runner.inFlight > 0) retired.push(entry);
      }
      engineHandler = buildEngineHandler();
      return summary;
    },
    sinks,
  };

  // 引擎 handler 只绑 default agent（`serve` 一个 handler 只能一个 app）。
  // 其它 agent 由 A2A 直连路由各自走 `runner.submit` —— 见 routes-a2a.ts。
  /**
   * 造一个绑当前默认 agent 的引擎 handler。重载后要重造 —— 它把 app 与 runner 绑死了。
   *
   * `promptVersion` 标签取**提示词 digest**（没有文件时是 `inline`）。它原来放的是模型名，
   * 那是个纯粹的错标：一个叫 promptVersion 的字段里放着 `claude-sonnet-4-5`，
   * 于是「换了提示词」在 trace 里根本看不出来，而「换了模型」看起来像换了提示词。
   */
  const buildEngineHandler = (): HttpHandler => {
    const entry = registry.defaultEntry();
    return createHttpHandler(entry.app, {
      runner: entry.runner,
      ...(config.server.maxBodyBytes !== undefined
        ? { maxBodyBytes: config.server.maxBodyBytes }
        : {}),
      ...(config.limits?.maxConcurrentRuns !== undefined
        ? { maxConcurrentRuns: config.limits.maxConcurrentRuns }
        : {}),
      authenticate: (req) => authenticate(req),
      resolveRunOptions: makeResolveRunOptions({
        defaultAgentId: entry.id,
        defaultPromptVersion: entry.prompt.digest ?? 'inline',
        // 配额以前只有类型、没有接线（`TenantContext.quota` 从没被赋值）—— 那是
        // 最坏的一种配置：字段存在、文档写着、实际不生效。这里把它接上。
        ...(config.limits?.tenantQuotas !== undefined
          ? { tenantQuotas: config.limits.tenantQuotas }
          : {}),
        ...(config.limits?.evalTenantPrefix !== undefined
          ? { evalTenantPrefix: config.limits.evalTenantPrefix }
          : {}),
      }),
      authorizeTask: makeAuthorizeTask(),
      resolveApprovalActor: makeApprovalActor(),
      // 出口：把同一个 sink 交给 handler 渲染（记账走上面那次 `sinks.push`）
      metrics,
      // 内部异常原文不回给调用方（内部拓扑不外泄）
      exposeErrors: false,
    });
  };
  let engineHandler = buildEngineHandler();
  /**
   * 重载换下来的、**当时还有在飞任务**的 entry。停机时要一起排空。
   * 没有在飞任务的不留：留一堆空 runner 只会让排空循环变长，且迟早有人问「这些是干嘛的」。
   */
  const retired: AgentEntry[] = [];

  const app = buildFastify({
    bodyLimitBytes: config.server.maxBodyBytes ?? 2 * 1024 * 1024,
    quiet: process.env.NODE_ENV === 'test',
  });

  /**
   * 周期定时器登记处：`close()` 统一清掉（否则测试进程会被 unref 之前的 interval 拖住，
   * 生产里则是停机后还在扫库）。全部 unref —— 它们不该成为进程存活的理由。
   */
  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => void): void => {
    const t = setInterval(fn, ms);
    t.unref();
    timers.push(t);
  };

  /**
   * 重启收敛：对**每个** agent 的 runner 调一次 `resumePending()`。
   *
   * 为什么必须有（2026-11-29 审计 P0）：引擎的 `resumePending` 只做「认领他能捡的
   * 孤儿记录 + 催到期唤醒 + 审批超时」，而它**不会自己跑**——没有人调，崩溃/滚动发布后
   * 落在 PG 里的 `queued/running` 任务就永远停在那个状态；审批超时也只在有人 `poll`
   * 时才判定。service 此前全仓没有一处调用它，`store.dsn=memory` 之外那条「重启续跑」
   * 的承诺实际不成立（`deploy/README.md` 写着它能接管）。
   *
   * 跨 agent 各扫各的：`resumePending` 是 runner 级动作（它按 `ownerId` 判他我），
   * 同一个 runner 扫全部任务，但每个 agent 的 runner 只认领自己写下的记录。
   */
  const resumeScanMs = envInt('AGENTIA_RESUME_SCAN_MS', 30_000);
  let scanning = false;
  const scanPending = async (): Promise<number> => {
    if (scanning || draining) return 0;
    scanning = true;
    let resumed = 0;
    try {
      for (const entry of registry.list()) {
        try {
          resumed += await entry.runner.resumePending();
        } catch (err) {
          // 单个 runner 扫不动不该拖垮其它 agent：记录并继续（下一拍还会再试）
          app.log.warn({ err, agent: entry.id }, '恢复扫描失败');
        }
      }
    } finally {
      scanning = false;
    }
    if (resumed > 0) app.log.info({ resumed }, '已认领未完成任务');
    return resumed;
  };
  // 启动时先扫一次（这一步是「重启即续跑」的全部实现；周期扫描负责定时器醒来）
  await scanPending();
  if (resumeScanMs > 0) every(resumeScanMs, () => void scanPending());

  /**
   * 保留期巡检：`intent_session` / `task_context` / 会话历史都是只增不减的表。
   *
   * 引擎与宿主都只提供了 `prune()` 实现，没人调用 —— 跑几个月后意图绑定与历史会话
   * 会把库撑大，而没有任何报错。缺省**关闭**（不擅自删数据），设
   * `AGENTIA_RETENTION_DAYS` 才启用；删除粒度是「最后更新早于 N 天」。
   */
  const retentionDays = envInt('AGENTIA_RETENTION_DAYS', 0);
  const retentionSweepMs = envInt('AGENTIA_RETENTION_SWEEP_MS', 6 * 60 * 60_000);
  if (retentionDays > 0 && retentionSweepMs > 0) {
    const olderThanMs = retentionDays * 24 * 60 * 60_000;
    every(retentionSweepMs, () => {
      if (draining) return;
      void (async () => {
        try {
          const [intent, sessions] = await Promise.all([
            stores.pruneIntent(olderThanMs),
            stores.pruneSessions(olderThanMs),
          ]);
          if (intent > 0 || sessions > 0) {
            app.log.info({ intent, sessions, days: retentionDays }, '保留期巡检已清理');
          }
        } catch (err) {
          app.log.warn({ err }, '保留期巡检失败');
        }
      })();
    });
  }

  // ① 鉴权钩子。引擎路径跳过 —— 那条路由自己有一套，且它要先于读 body
  //    （`createHttpHandler` 鉴权在拿 body 之前，这里再拦一次会把 body 读完才拒）
  app.addHook('onRequest', async (req) => {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    const engineOwned =
      pathname === '/run' ||
      pathname.startsWith('/run/') ||
      pathname === '/tasks' ||
      pathname.startsWith('/tasks/') ||
      pathname === '/healthz' ||
      pathname === '/metrics';
    if (engineOwned) return;
    req.principal = await authenticate(req.raw);
  });

  // ② 引擎路由挂载（onRequest 里 hijack —— 不能用 all('/*')，见 engine-mount.ts）
  mountEngine(app, {
    getHandler: () => engineHandler,
    onError: (err) => {
      app.log.error({ err }, '引擎 handler 抛错');
    },
  });

  registerDiscoveryRoutes(app, ctx);
  // 管理面（提示词查看 / 重载）：非引擎路径，所以上面那个 onRequest 鉴权钩子已经覆盖
  registerAdminRoutes(app, ctx);
  registerA2ARoutes(app, ctx);
  registerOpenAIRoutes(app, ctx);

  return {
    app,
    ctx,
    engineHandler: () => engineHandler,
    drain: async ({ timeoutMs }) => {
      const deadline = Date.now() + timeoutMs;
      const current = await engineHandler.drain({ timeoutMs });
      // 非默认 agent 的 runner：`engineHandler.drain()` 只排它自己绑的那一个。
      // 漏掉它们的症状是「停机日志写着 drained:true，但 billing 的在飞任务没了」。
      for (const entry of registry.list()) {
        if (entry.id === registry.defaultId) continue;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        if (!(await entry.runner.drain({ timeoutMs: left }))) return false;
      }
      for (const entry of retired) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        if (!(await entry.runner.drain({ timeoutMs: left }))) return false;
      }
      retired.length = 0;
      // 同步 run（OpenAI 端点 / 意图层 router）：不经过 runner，只能靠服务级账本等
      if (syncRuns.size > 0) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        let timeout: NodeJS.Timeout | undefined;
        const settled = await Promise.race([
          Promise.allSettled([...syncRuns]).then(() => true),
          new Promise<boolean>((resolve) => {
            timeout = setTimeout(() => resolve(false), left);
          }),
        ]);
        if (timeout !== undefined) clearTimeout(timeout);
        if (!settled) return false;
      }
      return current;
    },
    markDraining: () => {
      draining = true;
    },
    close: async () => {
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      metrics.stop();
      await app.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      await mockServer?.close().catch(() => undefined);
      restoreEnv();
    },
  };
}
