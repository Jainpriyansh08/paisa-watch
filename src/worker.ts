import { cron, handle, type Env as AppEnv } from "./app";
import { d1Db } from "./db";

interface Env extends AppEnv { DB: D1Database }

/** Normally plain fetch. For local end-to-end tests, Telegram calls can be redirected to a fake server. */
function fetchFor(env: Env): typeof fetch {
  const base = env.TELEGRAM_API_BASE;
  if (!base) return fetch.bind(globalThis);
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return fetch(url.startsWith("https://api.telegram.org/") ? base.replace(/\/$/, "") + url.slice("https://api.telegram.org".length) : input, init);
  }) as typeof fetch;
}

const deps = (env: Env) => ({ db: d1Db(env.DB), env, fetchFn: fetchFor(env), now: () => new Date(), newId: () => crypto.randomUUID() });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handle(req, deps(env));
    } catch (e) {
      console.error("unhandled", (e as Error).stack ?? e);
      return new Response(JSON.stringify({ error: "internal" }), { status: 500, headers: { "content-type": "application/json" } });
    }
  },
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(cron(deps(env), event.cron));
  },
} satisfies ExportedHandler<Env>;
