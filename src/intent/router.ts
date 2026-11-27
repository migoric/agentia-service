/**
 * 意图层 agent：一个普通 `AgentApp`，只挂 `list_capabilities` + `dispatch`。
 *
 * **每次请求新建一个实例**，因为两个工具要闭包拿本次请求的 `contextId` / `principal`
 * 之类的东西（`@Tool` 只收 input，拿不到 run 上下文）。`createApp` 是纯内存装配，
 * 没有 IO，每请求建一次是几百微秒 —— 换来的是「工具天然知道自己在谁的会话里」，
 * 比把 contextId 塞进 system prompt 让模型转述可靠得多。
 *
 * system prompt 里最要紧的三条，都是防同一个失败模式：**意图层自己把活干了**。
 * 它一旦开始「顺手回答」，dispatch 就形同虚设，而 trace 里一切正常。
 */

import type { AgentApp, ModelClient, TraceSink } from '@migor/agentia';
import { createApp } from '@migor/agentia';
import type { DispatchDeps } from './dispatch.js';
import { createDispatchTools } from './dispatch.js';

export interface RouterAppOptions {
  deps: DispatchDeps;
  maxClarifyTurns: number;
  client?: ModelClient;
  sinks?: TraceSink[];
}

function systemPrompt(maxClarifyTurns: number): string {
  return [
    '你是请求调度器。你的**唯一**职责是：判断用户这句话该由哪个 agent 办，然后用 dispatch 派出去。',
    '',
    '硬规则：',
    '1. 先调 list_capabilities 看有哪些 agent，再决定派给谁。不要在没看清单时猜 agentId。',
    '2. **你不许自己回答业务问题**。哪怕你知道答案，也必须派给对应的 agent。',
    '   你手里没有业务数据，凭记忆回答等于编造。',
    '3. task 要写成自包含的任务说明：对方看不到这段对话，缺的参数要写进去（票号、主题、时间范围）。',
    '4. dispatch 返回 needs_input 时，把对方的 question **原样**转给用户，不要改写、不要替你猜答案。',
    '5. dispatch 返回 failed 时如实转述，**不要换一个 agent 重试** —— 换人会让回答来自不该被问的一方。',
    '6. dispatch 返回 accepted 时，把 taskId 告诉用户，说明还在跑。',
    `7. 信息不足时先问清楚，但**最多问 ${maxClarifyTurns} 轮**；问不出来就给候选让用户挑，不要再猜。`,
    '8. 没有任何 agent 覆盖用户的需求时，直接说「这件事我这边办不了」，不要硬派。',
  ].join('\n');
}

export function createRouterApp(opts: RouterAppOptions): AgentApp {
  return createApp({
    name: 'intent-router',
    providers: [{ provide: 'dispatch', useValue: createDispatchTools(opts.deps) }],
    system: systemPrompt(opts.maxClarifyTurns),
    ...(opts.sinks ? { sinks: opts.sinks } : {}),
    maxIterations: 6,
    // 外侧兜底：dispatch 内部会在 timeoutMs 处主动返回 accepted，
    // 所以这里放得比它宽 —— 不是两个计时器竞争同一件事，是「内层负责降级、外层负责兜命」
    toolTimeoutMs: opts.deps.timeoutMs + 5_000,
  });
}
