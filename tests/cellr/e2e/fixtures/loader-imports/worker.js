// A loaded Worker whose sibling module imports names from cloudflare:workers
// that the main module does not (denoland/celld#304).
const MAIN = `import { WorkerEntrypoint } from "cloudflare:workers";
import { probe, names } from "./lib.js";
export default class extends WorkerEntrypoint {
  fetch(req) { return Response.json(new URL(req.url).pathname === "/names" ? names() : probe()); }
}`;
const LIB = `import { RpcTarget, waitUntil, env } from "cloudflare:workers";
import * as W from "cloudflare:workers";
export const probe = () => ({ RpcTarget: typeof RpcTarget, waitUntil: typeof waitUntil, env: typeof env });
export const names = () => Object.keys(W).sort();`;

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    const w = env.LOADER.get("x", () => ({
      compatibilityDate: "2026-01-01",
      mainModule: "main.js",
      modules: { "main.js": MAIN, "lib.js": LIB },
    }));
    try {
      return await w.getEntrypoint().fetch(req);
    } catch (e) {
      return new Response(String(e) + "\n", { status: 500 });
    }
  },
};
