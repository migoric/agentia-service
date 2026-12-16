/**
 * 装配清单（`service.json`）的加载与校验。
 *
 * 一句话边界（ADR D8）：
 *
 *   **装配是数据，逻辑是代码。**
 *
 * 这份配置能说的只有「装什么」——哪些 agent、用哪个模型端点、配额多严、鉴权用哪档。
 * 它**不能**说「什么时候做什么」：出现 `when` / `if` / `steps` / `onError` 这类键就拒载。
 *
 * 为什么必须机械拒绝而不是「文档里劝一句」：配置化编排一旦开口，每个新增键都是一个
 * 新的失败模式，而它不像代码那样有类型检查与测试。把逻辑挪进配置等于把编译器该报的错
 * 推迟到运行时 —— 与「稳定运行」直接冲突，不是权衡关系。
 *
 * agent 的 prompt 与工具**不在**这里，在 `src/agents/`（代码）。配置只做选择与参数。
 */

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

/** 出现即拒的键：它们是「逻辑」的语法标记，不是装配。 */
const LOGIC_KEYS = new Set([
  'when',
  'if',
  'then',
  'else',
  'steps',
  'onError',
  'onSuccess',
  'switch',
  'loop',
  'forEach',
  'retry',
  'fallback',
]);

export interface AgentSelection {
  /** agent id，必须与 `src/agents/manifest.ts` 里注册的键对上 */
  id: string;
  /** 未显式指定 agent 的请求走它；有且只能有一个 */
  default?: boolean;
  /** 覆盖 manifest 里的默认模型名 */
  model?: string;
  maxCostUsd?: number;
  maxTotalTokens?: number;
  /** 缺省 true；false = 留在 manifest 里但不对外暴露（灰度 / 下线用） */
  enabled?: boolean;
  /**
   * 系统提示词文件（相对 `promptsDir`，没配 `promptsDir` 时相对工程根）。
   *
   * 给了就**覆盖** manifest 里 `build()` 的内联 system。存在两个理由：
   * ① 改提示词不必重新构建镜像（业务常态）；② 与 harness 的资产目录共用同一个卷时，
   * RSI 改完文件 + 调一次重载，改的才是**远程真正生效的那份**。
   * 文件缺失 / 空文件在**启动期**就失败，不拖到第一次请求。
   */
  prompt?: string;
}

export interface ApiKeyEntry {
  /** 明文 key。生产建议用环境变量替换：`"${env:ACME_KEY}"` */
  key: string;
  tenant: string;
  /** 该 key 能访问的 agent id；缺省 = 全部 */
  agentIds?: string[];
  roles?: string[];
}

export interface AuthConfig {
  mode: 'none' | 'apikey' | 'jwt';
  apiKeys?: ApiKeyEntry[];
  jwt?: {
    issuer: string;
    audience: string;
    /** JWKS 端点（优先）或内联 JWKS */
    jwksUrl?: string;
    jwks?: JsonWebKeySet;
    /** 从 claims 里取租户的字段名，缺省 `tenant` */
    tenantClaim?: string;
    /** 从 claims 里取可用 agent 列表的字段名，缺省 `agents` */
    agentsClaim?: string;
    /** 允许的签名算法，缺省 RS256 / ES256 */
    algorithms?: string[];
  };
}

/**
 * 最小 JWK 形状。刻意不用 DOM 的 `JsonWebKey`：它在 Node 的类型里挂在 `webcrypto`
 * 命名空间下，而我们要的结构面只有几个字段 —— 自己声明一份反而更稳（不随 @types/node 变）。
 */
export interface Jwk {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  /** RSA 公钥 */
  n?: string;
  e?: string;
  /** EC 公钥 */
  crv?: string;
  x?: string;
  y?: string;
}

export interface JsonWebKeySet {
  keys: Jwk[];
}

export interface IntentConfig {
  /** 关闭后所有请求必须显式指定 agent（或落 default） */
  enabled?: boolean;
  /** 意图层 agent 的 id（在 manifest 里得有一个） */
  agentId?: string;
  /** 澄清硬上限；超过就给候选列表不再猜 */
  maxClarifyTurns?: number;
  /** 子 agent 派发的默认预算（毫秒）。实际会与工具预算取更小者 */
  dispatchTimeoutMs?: number;
  /**
   * 意图层系统提示词文件（相对 `promptsDir`，与 `agents[].prompt` 同一条解析规则）。
   *
   * 不给就用代码里的内联版本（开箱即跑）。给了之后它**随 `/admin/reload` 一起换** ——
   * 这是「router 自己答错」这类失败能被 RSI 修的**前提**：那些失败不在任何业务 agent 的
   * system 里，只在 router 的 system 里。提示词留在代码里时，闭环对它们完全无解。
   *
   * 正文里 `{{maxClarifyTurns}}` 会被替换成 `intent.maxClarifyTurns`（缺省 3）：
   * 澄清轮数是一个数，硬编码进正文就得在两处改，漏一处就是「说了 3 轮实际 5 轮」。
   */
  prompt?: string;
}

export interface ServiceConfig {
  server: {
    port: number;
    host: string;
    /** 对外可达地址，写进 agent-card 的 `url` */
    publicUrl: string;
    maxBodyBytes?: number;
  };
  auth: AuthConfig;
  store: {
    /** PG DSN；`"memory"` = 不落库（仅本地跑通，重启丢任务） */
    dsn: string;
    sessionTable?: string;
  };
  limits?: {
    maxConcurrentRuns?: number;
    concurrency?: number;
    maxQueued?: number;
    /**
     * 按租户覆盖预算上限（`tenant → { maxCostUsd, maxTotalTokens }`）。
     *
     * 评测租户（`eval-` 前缀）即使不配也有一份保守默认（见 `tenant/resolve.ts` 的
     * `EVAL_QUOTA`）：批量重跑跑飞了只有账单、没有告警，所以默认要小，要跑大规模评测
     * 就把「这条评测被允许花多少」写成配置。
     */
    tenantQuotas?: Record<string, { maxCostUsd?: number; maxTotalTokens?: number }>;
    /** 评测租户前缀，缺省 `eval-` */
    evalTenantPrefix?: string;
  };
  agents: AgentSelection[];
  /** 提示词文件根目录（`agents[].prompt` 相对它解析）；支持 `"${env:X}"` */
  promptsDir?: string;
  /**
   * 配置文件所在目录。`loadConfig` 填它，`parseConfig` 不填（后者没有文件做参照）。
   *
   * 存在的唯一理由是相对路径的解析基准：`promptsDir: "./prompts"` 在容器里必须相对
   * 「配置所在目录」而不是进程 cwd —— cwd 取决于编排器怎么起进程，那不是一个能写进
   * 文档的契约。
   */
  root?: string;
  intent?: IntentConfig;
  /**
   * 候选提示词变体 —— 「影子租户」（RSI 线上化的第一步，见 harness `docs/rsi-online.md`）。
   *
   * 每项一个名字 + 一组租户前缀：命中前缀的请求走该变体的**提示词快照**，其余请求
   * 仍然走已发布的那一份。**两个版本在同一个进程里并存**，于是 RSI 不必把候选写到
   * 线上唯一那份文件上（那样验证期间对外服务的就是候选）。
   *
   * 正文位置：`<promptsDir>/variants/<name>/<相对路径>`；**缺哪份就回落到已发布那份**
   * —— 于是「这一轮只改一个 agent」是一等公民，不需要复制整个提示词集。
   *
   * 不给 = 没有变体（现行为：服务只有一版提示词）。
   */
  variants?: Record<string, VariantConfig>;
}

export interface VariantConfig {
  /**
   * 命中这些**前缀**的租户走这个变体（`"eval-"` 命中 `eval-rsi`；写全名即精确匹配）。
   * 同一租户不能同时命中两个变体（前缀重叠直接报配置错，不做「谁优先」的猜测）。
   */
  tenants?: string[];
  /**
   * 金丝雀比例（1–100 的整数）：没命中任何前缀的租户里，按租户名稳定分桶，
   * `percent`% 走这个变体。同一租户的桶是确定的（会话不会在版本间抖动）；
   * 所有变体的 percent 之和不能超过 100。
   */
  percent?: number;
  /** 说明这个变体是干什么的 —— 只进 `/admin/prompts`，不参与行为 */
  description?: string;
}

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

/** `"${env:NAME}"` → `process.env.NAME`（没设就是空串，交给后续校验报错） */
export function expandEnv(value: string): string {
  return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const v = process.env[name];
    if (v === undefined) {
      throw new ConfigError(`配置引用了环境变量 ${name}，但它没有值`);
    }
    return v;
  });
}

function walk(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      walk(item, `${path}[${i}]`);
    });
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (LOGIC_KEYS.has(k)) {
      throw new ConfigError(
        `配置里出现 "${k}"（位置 ${path || '<root>'}）—— 这是逻辑，不是装配。` +
          '编排、条件分支、重试策略都要写成代码（ADR D8）：配置里出现它们，' +
          '等于把编译器该报的错推迟到运行时。',
      );
    }
    walk(v, path ? `${path}.${k}` : k);
  }
}

/**
 * 把配置对象校验成 `ServiceConfig`。抛 `ConfigError`，错误信息带位置。
 *
 * 这里刻意**不**用 JSON Schema：需要的是「出错时说清哪一行、为什么」，
 * 以及那条逻辑键扫描——JSON Schema 两者都做不好。
 */
export function parseConfig(raw: unknown): ServiceConfig {
  if (raw === null || typeof raw !== 'object') {
    throw new ConfigError('配置必须是一个 JSON 对象');
  }
  walk(raw, '');

  const o = raw as Record<string, unknown>;
  const server = o.server as Record<string, unknown> | undefined;
  if (!server) throw new ConfigError('缺少 server 段');

  // 端口允许用 `"${env:PORT}"`：容器编排里 PORT 是事实标准，写死端口会让
  // 「同一镜像在同一台宿主上换端口」只能靠改配置（于是配置文件和镜像不一致）。
  const rawPort = server.port;
  const port = typeof rawPort === 'string' ? Number(expandEnv(rawPort)) : rawPort;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`server.port 必须是 1..65535 的整数，收到 ${String(rawPort)}`);
  }
  const host = server.host;
  if (typeof host !== 'string' || host.length === 0) {
    throw new ConfigError('server.host 必须是非空字符串');
  }
  const publicUrl =
    typeof server.publicUrl === 'string' ? expandEnv(server.publicUrl) : `http://${host}:${port}`;
  if (typeof publicUrl !== 'string' || !/^https?:\/\//.test(publicUrl)) {
    // 走到这里 publicUrl 已经是展开后的值（可能是空串：引用的 env 没设）
    throw new ConfigError(`server.publicUrl 必须是 http(s) 地址，收到 ${String(publicUrl)}`);
  }

  const agentsRaw = o.agents;
  if (!Array.isArray(agentsRaw) || agentsRaw.length === 0) {
    throw new ConfigError('agents 必须是非空数组（至少要装一个 agent）');
  }
  const agents: AgentSelection[] = agentsRaw.map((item, i) => {
    if (item === null || typeof item !== 'object') {
      throw new ConfigError(`agents[${i}] 必须是对象`);
    }
    const a = item as Record<string, unknown>;
    if (typeof a.id !== 'string' || a.id.length === 0) {
      throw new ConfigError(`agents[${i}].id 必须是非空字符串`);
    }
    // 拼错的键必须响亮：`promts` 被静默忽略 ⇒ 人以为提示词外置生效了，
    // 而实际跑的还是代码里的内联默认 —— 这类「配了但没生效」最难查
    const AGENT_KEYS = [
      'id',
      'default',
      'model',
      'maxCostUsd',
      'maxTotalTokens',
      'enabled',
      'prompt',
    ] as const;
    for (const key of Object.keys(a)) {
      if (!(AGENT_KEYS as readonly string[]).includes(key)) {
        throw new ConfigError(`agents[${i}] 不认识 "${key}"（可用: ${AGENT_KEYS.join(', ')}）`);
      }
    }
    const sel: AgentSelection = { id: a.id };
    if (typeof a.default === 'boolean') sel.default = a.default;
    if (typeof a.model === 'string') sel.model = a.model;
    if (typeof a.maxCostUsd === 'number') sel.maxCostUsd = a.maxCostUsd;
    if (typeof a.maxTotalTokens === 'number') sel.maxTotalTokens = a.maxTotalTokens;
    if (typeof a.enabled === 'boolean') sel.enabled = a.enabled;
    if (a.prompt !== undefined) {
      if (typeof a.prompt !== 'string' || a.prompt.trim() === '') {
        throw new ConfigError(`agents[${i}].prompt 必须是非空字符串（相对路径）`);
      }
      sel.prompt = a.prompt.trim();
    }
    return sel;
  });

  const ids = new Set<string>();
  for (const a of agents) {
    if (ids.has(a.id)) throw new ConfigError(`agents 里有重复 id：${a.id}`);
    ids.add(a.id);
  }
  const defaults = agents.filter((a) => a.default === true);
  if (defaults.length > 1) {
    throw new ConfigError(
      `agents 里标了 ${defaults.length} 个 default（${defaults.map((a) => a.id).join(', ')}）—— 只能有一个`,
    );
  }

  const store = o.store as Record<string, unknown> | undefined;
  const rawDsn = store?.dsn;
  if (typeof rawDsn !== 'string' || rawDsn.length === 0) {
    throw new ConfigError('store.dsn 必须是非空字符串（PG 连接串，或 "memory"）');
  }
  // 容器里 DSN 只可能来自环境变量（口令不该进镜像）。`memory` 原样保留。
  const dsn = rawDsn === 'memory' ? rawDsn : expandEnv(rawDsn);

  const auth = parseAuth(o.auth);
  const intent = parseIntent(o.intent, ids);
  const variants = parseVariants(o.variants);

  const limitsRaw = (o.limits ?? {}) as Record<string, unknown>;
  const limits: ServiceConfig['limits'] = {};
  const LIMIT_KEYS = [
    'maxConcurrentRuns',
    'concurrency',
    'maxQueued',
    'tenantQuotas',
    'evalTenantPrefix',
  ] as const;
  for (const key of Object.keys(limitsRaw)) {
    if (!(LIMIT_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`limits 不认识 "${key}"（可用: ${LIMIT_KEYS.join(', ')}）`);
    }
  }
  for (const key of ['maxConcurrentRuns', 'concurrency', 'maxQueued'] as const) {
    const v = limitsRaw[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      throw new ConfigError(`limits.${key} 必须是 ≥ 0 的整数，收到 ${String(v)}`);
    }
    limits[key] = v;
  }
  // `maxQueued` 只在**有限** `concurrency` 下才有意义（引擎里排队深度 = 等待数 − 空槽，
  // 而缺省 concurrency=Infinity 时空槽恒为无穷 ⇒ 闸永不触发）。引擎已改为构造期抛错；
  // 这里提前给出带配置位置的错误，免得运维只看到一个 runner 构造栈。
  if ((limits.maxQueued ?? 0) > 0 && limits.concurrency === undefined) {
    throw new ConfigError(
      'limits.maxQueued 需要同时配有限的 limits.concurrency（例如 8）—— ' +
        '缺省 concurrency 不限，排队深度恒为 0，maxQueued 会静默失效',
    );
  }
  const quotasRaw = limitsRaw.tenantQuotas;
  if (quotasRaw !== undefined) {
    if (typeof quotasRaw !== 'object' || quotasRaw === null || Array.isArray(quotasRaw)) {
      throw new ConfigError(
        'limits.tenantQuotas 必须是对象（租户名 → { maxCostUsd, maxTotalTokens }）',
      );
    }
    const quotas: NonNullable<ServiceConfig['limits']>['tenantQuotas'] = {};
    for (const [tenant, v] of Object.entries(quotasRaw as Record<string, unknown>)) {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) {
        throw new ConfigError(`limits.tenantQuotas.${tenant} 必须是对象`);
      }
      const q = v as Record<string, unknown>;
      const out: { maxCostUsd?: number; maxTotalTokens?: number } = {};
      for (const k of Object.keys(q)) {
        if (k !== 'maxCostUsd' && k !== 'maxTotalTokens') {
          throw new ConfigError(
            `limits.tenantQuotas.${tenant} 不认识 "${k}"（可用: maxCostUsd, maxTotalTokens）`,
          );
        }
        const n = q[k];
        if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
          throw new ConfigError(`limits.tenantQuotas.${tenant}.${k} 必须是正数，收到 ${String(n)}`);
        }
        out[k] = n;
      }
      // 空对象等于「没配」：留着会让「这个租户被显式配过」变成一个假信号
      if (Object.keys(out).length > 0) quotas[tenant] = out;
    }
    if (Object.keys(quotas).length > 0) limits.tenantQuotas = quotas;
  }
  const evalPrefix = limitsRaw.evalTenantPrefix;
  if (evalPrefix !== undefined) {
    if (typeof evalPrefix !== 'string' || evalPrefix.trim() === '') {
      throw new ConfigError('limits.evalTenantPrefix 必须是非空字符串');
    }
    limits.evalTenantPrefix = evalPrefix;
  }

  const rawPromptsDir = o.promptsDir;
  let promptsDir: string | undefined;
  if (rawPromptsDir !== undefined) {
    if (typeof rawPromptsDir !== 'string' || rawPromptsDir.trim() === '') {
      throw new ConfigError('promptsDir 必须是非空字符串（相对工程根或绝对路径）');
    }
    promptsDir = expandEnv(rawPromptsDir).trim();
  }
  if (promptsDir === undefined && agents.some((a) => a.prompt !== undefined)) {
    // 不配 promptsDir 也能工作（相对工程根解析），但那种情况下「共享卷」不可能成立，
    // 而 agents[].prompt 的主要用途就是共享卷 —— 说清楚，别让人猜
    // （不报错：单机场景下相对根目录是合理的默认）
  }

  const maxBodyBytes = server.maxBodyBytes;
  if (maxBodyBytes !== undefined && (typeof maxBodyBytes !== 'number' || maxBodyBytes <= 0)) {
    throw new ConfigError(`server.maxBodyBytes 必须是正数，收到 ${String(maxBodyBytes)}`);
  }

  return {
    server: {
      port,
      host,
      publicUrl,
      ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
    },
    auth,
    store: {
      dsn,
      ...(typeof store?.sessionTable === 'string' ? { sessionTable: store.sessionTable } : {}),
    },
    ...(Object.keys(limits).length > 0 ? { limits } : {}),
    ...(promptsDir !== undefined ? { promptsDir } : {}),
    agents,
    ...(intent ? { intent } : {}),
    ...(variants !== undefined ? { variants } : {}),
  };
}

function parseAuth(raw: unknown): AuthConfig {
  if (raw === undefined) return { mode: 'none' };
  if (raw === null || typeof raw !== 'object') throw new ConfigError('auth 必须是对象');
  const a = raw as Record<string, unknown>;
  const mode = a.mode;
  if (mode !== 'none' && mode !== 'apikey' && mode !== 'jwt') {
    throw new ConfigError(`auth.mode 必须是 none / apikey / jwt，收到 ${String(mode)}`);
  }
  if (mode === 'none') return { mode };

  if (mode === 'apikey') {
    const keys = a.apiKeys;
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new ConfigError('auth.mode=apikey 时必须给 auth.apiKeys（非空数组）');
    }
    const apiKeys: ApiKeyEntry[] = keys.map((item, i) => {
      if (item === null || typeof item !== 'object') {
        throw new ConfigError(`auth.apiKeys[${i}] 必须是对象`);
      }
      const k = item as Record<string, unknown>;
      if (typeof k.key !== 'string' || k.key.length < 8) {
        throw new ConfigError(`auth.apiKeys[${i}].key 必须是 ≥ 8 字符的字符串`);
      }
      if (typeof k.tenant !== 'string' || k.tenant.length === 0) {
        throw new ConfigError(`auth.apiKeys[${i}].tenant 必须是非空字符串`);
      }
      const entry: ApiKeyEntry = { key: expandEnv(k.key), tenant: expandEnv(k.tenant) };
      if (Array.isArray(k.agentIds)) entry.agentIds = k.agentIds.map((x) => String(x));
      if (Array.isArray(k.roles)) entry.roles = k.roles.map((x) => String(x));
      return entry;
    });
    const seen = new Set<string>();
    for (const k of apiKeys) {
      if (seen.has(k.key)) throw new ConfigError('auth.apiKeys 里有重复的 key');
      seen.add(k.key);
    }
    return { mode, apiKeys };
  }

  const jwt = a.jwt;
  if (jwt === null || typeof jwt !== 'object') {
    throw new ConfigError('auth.mode=jwt 时必须给 auth.jwt');
  }
  const j = jwt as Record<string, unknown>;
  if (typeof j.issuer !== 'string' || j.issuer.length === 0) {
    throw new ConfigError('auth.jwt.issuer 必须是非空字符串');
  }
  if (typeof j.audience !== 'string' || j.audience.length === 0) {
    throw new ConfigError('auth.jwt.audience 必须是非空字符串');
  }
  if (j.jwksUrl === undefined && j.jwks === undefined) {
    throw new ConfigError('auth.jwt 需要 jwksUrl 或内联 jwks 之一');
  }
  const out: AuthConfig = {
    mode,
    jwt: {
      issuer: j.issuer,
      audience: j.audience,
      ...(typeof j.jwksUrl === 'string' ? { jwksUrl: j.jwksUrl } : {}),
      ...(j.jwks ? { jwks: j.jwks as JsonWebKeySet } : {}),
      ...(typeof j.tenantClaim === 'string' ? { tenantClaim: j.tenantClaim } : {}),
      ...(typeof j.agentsClaim === 'string' ? { agentsClaim: j.agentsClaim } : {}),
      ...(Array.isArray(j.algorithms) ? { algorithms: j.algorithms.map((x) => String(x)) } : {}),
    },
  };
  return out;
}

function parseIntent(raw: unknown, agentIds: Set<string>): IntentConfig | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object') throw new ConfigError('intent 必须是对象');
  const i = raw as Record<string, unknown>;
  const out: IntentConfig = {};
  if (typeof i.enabled === 'boolean') out.enabled = i.enabled;
  if (typeof i.agentId === 'string') {
    // 意图层自己的 id 不在 agents 里（它不是业务 agent，不该被派发到）
    if (agentIds.has(i.agentId)) {
      throw new ConfigError(
        `intent.agentId=${i.agentId} 与某个业务 agent 同名 —— 意图层不是可派发目标，换个名字`,
      );
    }
    out.agentId = i.agentId;
  }
  if (typeof i.maxClarifyTurns === 'number') {
    if (!Number.isInteger(i.maxClarifyTurns) || i.maxClarifyTurns < 1) {
      throw new ConfigError('intent.maxClarifyTurns 必须是 ≥ 1 的整数');
    }
    out.maxClarifyTurns = i.maxClarifyTurns;
  }
  if (typeof i.dispatchTimeoutMs === 'number') {
    if (i.dispatchTimeoutMs <= 0) throw new ConfigError('intent.dispatchTimeoutMs 必须是正数');
    out.dispatchTimeoutMs = i.dispatchTimeoutMs;
  }
  if (i.prompt !== undefined) {
    if (typeof i.prompt !== 'string' || i.prompt.trim() === '') {
      throw new ConfigError('intent.prompt 必须是非空字符串（相对 promptsDir 的文件名）');
    }
    out.prompt = i.prompt.trim();
  }
  return out;
}

/** 变体名会进路径（`variants/<name>/…`），所以字符集要窄；`published` 是保留名 */
const VARIANT_NAME = /^[a-z][a-z0-9_-]{0,31}$/i;
export const RESERVED_VARIANT = 'published';

/**
 * `variants`：候选提示词变体（影子租户）。
 *
 * 三条校验都是「早报错」而不是「运行时再说」：
 * - 名字进路径 ⇒ 限制字符集，否则 `../` 这类名字会写到 promptsDir 外面；
 * - `tenants` 非空且**不许空前缀** —— 空前缀会匹配所有租户，等于「不知不觉把线上
 *   全切到候选上」，这是这个功能唯一能捅出的事故；
 * - 两个变体的前缀重叠 ⇒ 直接报错。挑一个赢家（最长的？后写的？）会让「哪个租户
 *   走哪个版本」变成需要试才知道的规则，而这条规则一旦被误解，事故与收益都归零。
 */
function parseVariants(raw: unknown): ServiceConfig['variants'] {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConfigError('variants 必须是对象（变体名 → { tenants?, percent?, description? }）');
  }
  const src = raw as Record<string, unknown>;
  const names = Object.keys(src);
  if (names.length === 0) throw new ConfigError('variants 是空对象 —— 要么删掉它，要么配一个变体');

  const out: NonNullable<ServiceConfig['variants']> = {};
  for (const name of names) {
    if (!VARIANT_NAME.test(name)) {
      throw new ConfigError(
        `variants 的变体名 "${name}" 不合法（只认字母开头的字母/数字/下划线/连字符，≤ 32 字符）—— ` +
          '它会进文件路径 `<promptsDir>/variants/<名字>/…`',
      );
    }
    if (name === RESERVED_VARIANT) {
      throw new ConfigError(
        `variants 不能用保留名 "${RESERVED_VARIANT}"（那指的是已发布的那一份）`,
      );
    }
    const v = src[name];
    if (v === null || typeof v !== 'object') {
      throw new ConfigError(`variants.${name} 必须是对象（{ tenants?, percent?, description? }）`);
    }
    const item = v as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (key !== 'tenants' && key !== 'percent' && key !== 'description') {
        throw new ConfigError(
          `variants.${name} 不认识 "${key}"（可用: tenants, percent, description）`,
        );
      }
    }
    let list: string[] | undefined;
    if (item.tenants !== undefined) {
      const tenants = item.tenants;
      if (!Array.isArray(tenants) || tenants.length === 0) {
        throw new ConfigError(`variants.${name}.tenants 必须是非空数组（租户名前缀）`);
      }
      list = tenants.map((t) => {
        if (typeof t !== 'string' || t.trim() === '') {
          throw new ConfigError(`variants.${name}.tenants 里每项都必须是非空字符串`);
        }
        return t.trim();
      });
    }
    let percent: number | undefined;
    if (item.percent !== undefined) {
      const p = item.percent;
      if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 100) {
        throw new ConfigError(
          `variants.${name}.percent 必须是 1–100 的整数（金丝雀流量百分比，收到 ${JSON.stringify(p)}）`,
        );
      }
      percent = p;
    }
    if (list === undefined && percent === undefined) {
      throw new ConfigError(
        `variants.${name} 需要 tenants（租户前缀）或 percent（金丝雀比例）至少一个`,
      );
    }
    if (item.description !== undefined && typeof item.description !== 'string') {
      throw new ConfigError(`variants.${name}.description 必须是字符串`);
    }
    out[name] = {
      ...(list !== undefined ? { tenants: list } : {}),
      ...(percent !== undefined ? { percent } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    };
  }

  // 前缀重叠：a 是 b 的前缀（或反之）⇒ 有租户同时命中两个变体
  for (const [a, va] of Object.entries(out)) {
    for (const [b, vb] of Object.entries(out)) {
      if (a >= b) continue;
      for (const ta of va.tenants ?? []) {
        for (const tb of vb.tenants ?? []) {
          if (ta.startsWith(tb) || tb.startsWith(ta)) {
            throw new ConfigError(
              `variants.${a}.tenants 的 "${ta}" 与 variants.${b}.tenants 的 "${tb}" 重叠 —— ` +
                '同一个租户不能同时走两个变体；把前缀写得更具体一点',
            );
          }
        }
      }
    }
  }
  // 金丝雀比例之和不能超过 100：超过意味着「谁赢」取决于遍历顺序，那不可解释
  const totalPercent = Object.values(out).reduce((n, v) => n + (v.percent ?? 0), 0);
  if (totalPercent > 100) {
    throw new ConfigError(
      `variants 的 percent 之和是 ${totalPercent}（上限 100）—— 比例对不上总流量，` +
        '把它们的和压到 100 以内（剩下的流量留给已发布那份）',
    );
  }
  return out;
}

/** 读文件 + 解析 + 校验。文件不存在时的错误要说清「你该抄哪个示例」。 */
export async function loadConfig(path: string): Promise<ServiceConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOENT') {
      throw new ConfigError(
        `找不到配置文件 ${path} —— 抄一份 service.example.json 即可（` +
          '最小可用配置只要 server / store / agents 三段）',
      );
    }
    throw err;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${path} 不是合法 JSON：${(err as Error).message}`);
  }
  const cfg = parseConfig(raw);
  return { ...cfg, root: dirname(resolve(path)) };
}
