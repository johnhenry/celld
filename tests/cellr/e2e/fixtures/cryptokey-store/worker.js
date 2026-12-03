// A CryptoKey must not be stored or transferred as an inert husk: state.storage.put
// and RPC (arg and return) refuse it with DataCloneError, as workerd does. A normal
// value still serializes, and a refused put persists nothing.
import { DurableObject } from "cloudflare:workers";

const makeKey = () =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);

async function capture(fn) {
  try {
    return { ok: true, v: await fn() };
  } catch (e) {
    return { ok: false, name: e && e.name != null ? e.name : null, dom: e instanceof DOMException };
  }
}

export class Store extends DurableObject {
  async storageCases() {
    const key = await makeKey();
    const out = {};
    out["storage.put(cryptoKey)"] =
      await capture(async () => { await this.ctx.storage.put("k", key); return "stored"; });
    out["storage.put(nested cryptoKey)"] =
      await capture(async () => { await this.ctx.storage.put("nested", { inner: { key } }); return "stored"; });
    out["storage.put(normal)"] =
      await capture(async () => { await this.ctx.storage.put("n", { a: 1, b: [1, 2, 3], s: "x" }); return await this.ctx.storage.get("n"); });
    out["key absent after refusal"] =
      await capture(async () => ((await this.ctx.storage.get("k")) === undefined ? "absent" : "present"));
    return out;
  }
  async takesKey(key) { return { received: true, isCryptoKey: key instanceof CryptoKey }; }
  async returnsKey() { return await makeKey(); }
  async echo(v) { return v; }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/cases") return new Response("not found", { status: 404 });
    const stub = env.S.get(env.S.idFromName("store"));
    const out = {};
    Object.assign(out, await stub.storageCases());
    const key = await makeKey();
    out["rpc arg cryptoKey"] = await capture(async () => await stub.takesKey(key));
    out["rpc return cryptoKey"] = await capture(async () => await stub.returnsKey());
    out["rpc normal round trip"] = await capture(async () => await stub.echo({ hello: "world", n: 42 }));
    return new Response(JSON.stringify(out), { headers: { "content-type": "application/json" } });
  },
};
