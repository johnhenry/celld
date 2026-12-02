// A Durable Object that keeps one counter key: every request is one committed write.
import { DurableObject } from "cloudflare:workers";
export class Counter extends DurableObject {
  async fetch() {
    const n = ((await this.ctx.storage.get("n")) ?? 0) + 1;
    await this.ctx.storage.put("n", n);
    return new Response(String(n));
  }
}
export default {
  fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === "/health") return new Response("ok");
    return env.C.get(env.C.idFromName(path)).fetch(req);
  },
};
