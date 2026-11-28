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
import { createHttpHandler, jsonlTraceSink, metricsSink } from '@migor/agentia';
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
import { createStores } from './store/index.js';
import { makeApprovalActor, makeAuthorizeTask, makeResolveRunOptions } from './tenant/resolve.js';

export interface AssembleOptions {
  config: ServiceConfig;
  /** 起假 Anthropic 端点并把 env 指过去（零 key 跑通整条链路） */
  mock?: boolean;
  /** 额外 trace sink（测试用内存 sink） */
  sinks?: TraceSink[];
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

export async function assembleService(opts: AssembleOptions): Promise<Assembled> {
  const { config } = opts;
  const stores = await createStores(config);

  const sinks: TraceSink[] = [...(opts.sinks ?? [])];
  const tracePath = process.env.TRACE_PATH;
  if (tracePath && tracePath.length > 0) sinks.push(jsonlTraceSink({ path: tracePath }));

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

  const internalToken = randomBytes(32).toString('hex');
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

  const ctx: ServiceContext = {
    config,
    registry,
    stores,
    authenticate,
    internalToken,
    queue,
    readiness,
    isDraining: () => draining,
    reload: () => {
      const before = registry.list();
      const summary = registry.reload();
      const changed = new Set(summary.changed.map((c) => c.agent));
      for (const entry of before) {
        if (!changed.has(entry.id)) continue;
        if (entry.runner.inFlight > 0) retired.push(entry);
      }
      engineHandler = buildEngineHandler();
      return summary;
    },
    sinks,
  };

  // 引擎 handler 只绑 default agent（`serve` 一个 handler 只能一个 app）。
  // 其它 agent 由 A2A 直连路由各自调 `app.run` —— 见 routes-a2a.ts。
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
      for (const entry of retired) {
        const left = deadline - Date.now();
        if (left <= 0) return false;
        if (!(await entry.runner.drain({ timeoutMs: left }))) return false;
      }
      retired.length = 0;
      return current;
    },
    markDraining: () => {
      draining = true;
    },
    close: async () => {
      metrics.stop();
      await app.close().catch(() => undefined);
      await stores.close().catch(() => undefined);
      await mockServer?.close().catch(() => undefined);
      restoreEnv();
    },
  };
}
