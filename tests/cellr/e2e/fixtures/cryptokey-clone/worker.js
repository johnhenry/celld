// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
import { DurableObject } from "cloudflare:workers";

const make = (extractable = true) => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
const pair = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
const outcome = async (f) => {
  try { const v = await f(); return { ok: true, value: v === undefined ? null : v }; } catch (e) { return { ok: false, name: e?.name, message: String(e?.message) }; }
};

// Every way a key can sit in a value.
const SHAPES = {
  key: () => make(),
  unextractable: () => make(false),
  "key pair": () => pair(),
  "in an object": async () => ({ a: 1, k: await make() }),
  "in an array": async () => [1, [await make()]],
  "in a Map": async () => new Map([["k", await make()]]),
  "in a Set": async () => new Set([await make()]),
  "other prototype": async () => Object.setPrototypeOf(await make(), Object.prototype),
  "null prototype": async () => Object.setPrototypeOf(await make(), null),
};

export class Store extends DurableObject {
  echo(v) { return v; }
  async giveKey() { return make(); }
  async storage(shape, how) {
    const v = await SHAPES[shape]();
    const s = this.ctx.storage;
    const r = await outcome(async () => {
      if (how === "put") await s.put("x", v);
      else if (how === "put many") await s.put({ before: 1, x: v });
      else if (how === "kv.put") s.kv.put("x", v);
      else if (how === "transaction") await s.transaction((t) => t.put("x", v));
      await s.sync();
    });
    return { ...r, left: [...(await s.list()).keys()] };
  }
  async besideStub(how) {   // a stub sends the value through a second encoder, in storage and in RPC
    const key = Object.setPrototypeOf(await make(), Object.prototype);
    const stub = this.env.D.get(this.env.D.idFromName("b"));
    const r = await outcome(async () => { if (how === "storage") await this.ctx.storage.put("x", { stub, key }); else await stub.echo({ stub, key }); });
    return { ...r, left: [...(await this.ctx.storage.list()).keys()] };
  }
  async plain() {
    const values = {
      date: new Date(5), map: new Map([[1, { a: [1, 2] }]]), set: new Set(["x"]), bytes: new Uint8Array([1, 2, 3]), big: 10n, error: new RangeError("r"), regexp: /a/g,
      lookalike: { type: "secret", extractable: true, algorithm: { name: "AES-GCM" }, usages: ["encrypt"] }, nested: { deep: [{ er: null }, undefined] },
    };
    await this.ctx.storage.put("plain", values);
    this.ctx.storage.kv.put("plain2", values);
    const out = [];
    for (const v of [await this.ctx.storage.get("plain"), this.ctx.storage.kv.get("plain2")]) {
      out.push([v.date.getTime(), v.map.get(1).a, [...v.set], [...v.bytes], String(v.big), v.error.name, String(v.regexp), v.lookalike.usages, v.nested.deep[0].er]);
    }
    await this.ctx.storage.deleteAll();
    return out;
  }
  async time(n) {   // the cost of asking about every object
    const v = Array.from({ length: n }, (_, i) => ({ i, s: "x" }));
    const t = Date.now();
    for (let k = 0; k < 20; k++) this.ctx.storage.kv.put(`t${k}`, v);
    return Date.now() - t;
  }
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === "/health") return new Response("ok");
    const stub = env.D.get(env.D.idFromName("a"));
    const shape = u.searchParams.get("shape");
    if (u.pathname === "/shapes") return Response.json(Object.keys(SHAPES));
    if (u.pathname === "/clone") return Response.json(await outcome(async () => { structuredClone(await SHAPES[shape]()); }));
    if (u.pathname === "/storage") return Response.json(await stub.storage(shape, u.searchParams.get("how")));
    if (u.pathname === "/argument") return Response.json(await outcome(async () => { await stub.echo(await SHAPES[shape]()); }));
    if (u.pathname === "/reply") return Response.json(await outcome(async () => { await stub.giveKey(); }));
    if (u.pathname === "/beside-stub") return Response.json(await stub.besideStub(u.searchParams.get("how")));
    if (u.pathname === "/queue") return Response.json(await outcome(async () => { await env.Q.send({ k: await make() }, { contentType: "v8" }); }));
    if (u.pathname === "/plain") return Response.json({ stored: await stub.plain(), echoed: [...(await stub.echo(new Map([["a", 1]]))).entries()] });
    if (u.pathname === "/time") return Response.json(await stub.time(Number(u.searchParams.get("n"))));
    return new Response("unknown", { status: 404 });
  },
  async queue() {},
};
