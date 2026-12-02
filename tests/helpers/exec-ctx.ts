/** Fake ExecutionContext that collects `waitUntil` promises so tests can await them. */
export function makeExecCtx(): {
  ctx: ExecutionContext;
  drain: () => Promise<void>;
  count: () => number;
} {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    // Like workerd: a detached call (`const w = ctx.waitUntil; w(p)`) throws.
    waitUntil(this: unknown, p: Promise<unknown>) {
      if (this !== ctx) throw new TypeError("Illegal invocation");
      tasks.push(p);
    },
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    drain: async () => {
      await Promise.all(tasks);
    },
    count: () => tasks.length,
  };
}
