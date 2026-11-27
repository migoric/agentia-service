/**
 * 每个 context 一条串行队列。
 *
 * 为什么必须有它（不是性能优化）：引擎 `SessionStore` 的注释写死了一条边界 ——
 * 两个并发 run 共用同一个 `sessionId` 时，各自收尾 append 的 `[user, ..., assistant]`
 * 可能交错成「连续两条 user」，**下一轮** load 出来撞模型厂商的角色交替校验（400）。
 *
 * 也就是说：不做队列的后果不是「乱序」，而是**下一轮才硬失败，且历史已经脏了**。
 * 这是全套设计里归因难度最高的一类失败，所以它在第一版就得有。
 *
 * 实现是链式锁（tail chain）：同 key 的调用排在一条 promise 链上，天然 FIFO，
 * 没有「唤醒谁」的问题。完成后把表项删掉（只在它仍是链尾时删，避免删掉后来者的链）。
 */

export class ContextQueue {
  readonly #tails = new Map<string, Promise<unknown>>();

  /** 当前在排队的 key 数（诊断 / 测试用） */
  get size(): number {
    return this.#tails.size;
  }

  /**
   * 在 `key` 的串行段里执行 `fn`。
   *
   * `fn` 抛错不会污染队列：链上挂的是「已消化错误」的 promise，
   * 后来者照常执行（否则一次失败会把这个 session 永久锁死）。
   */
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#tails.get(key) ?? Promise.resolve();
    const current = prev.then(fn, fn);
    // 链尾只记「已定型」的版本，避免把 rejection 传下去
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(key, tail);
    try {
      return await current;
    } finally {
      // 只有自己还是链尾时才清理 —— 否则会删掉后来者的链
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
    }
  }
}
