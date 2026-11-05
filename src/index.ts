import { logEnvInvalid, makeApp } from "./app.js";
import { checkBalances } from "./core/credit-alerts.js";
import { checkEnv, type Env } from "./env.js";

/**
 * Worker entry point. Cloudflare invokes `fetch(req, env, ctx)` per request;
 * we delegate to a shared Hono instance created once per isolate. `scheduled`
 * runs the production-only provider-credit check (#272).
 */
const app = makeApp();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    const check = checkEnv(env);
    if (!check.ok) {
      logEnvInvalid("scheduled", check.problems);
      return;
    }
    ctx.waitUntil(checkBalances(env));
  },
} satisfies ExportedHandler<Env>;

export { makeApp };

export { CallCoordinator } from "./core/call/coordinator.js";
