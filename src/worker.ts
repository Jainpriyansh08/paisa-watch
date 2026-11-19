import { cron, handle, type Env as AppEnv } from "./app";
import { d1Db } from "./db";

interface Env extends AppEnv { DB: D1Database }

const deps = (env: Env) => ({ db: d1Db(env.DB), env, fetchFn: fetch.bind(globalThis), now: () => new Date(), newId: () => crypto.randomUUID() });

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
