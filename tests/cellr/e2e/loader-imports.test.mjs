// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A sibling module of a Worker Loader bundle can import names from
// `cloudflare:workers` that the main module does not (denoland/celld#304).
// celld 0.6.3 built the external stub from the main module's names alone, so
// the load failed with "does not provide an export named 'RpcTarget'".
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request } from "./lib.mjs";

let node;
before(async () => { node = await boot("loader-imports"); });
after(async () => { await node?.stop(); });

test("a sibling's cloudflare:workers imports link although the main module does not import them", async () => {
  const r = await request(node.port, { path: "/" });
  assert.equal(r.status, 200, r.body.toString());
  assert.deepEqual(JSON.parse(r.body), { RpcTarget: "function", waitUntil: "function", env: "object" });
});

test("a sibling's namespace import sees the whole surface, not only the main module's names", async () => {
  const r = await request(node.port, { path: "/names" });
  assert.equal(r.status, 200, r.body.toString());
  const names = JSON.parse(r.body);
  for (const n of ["DurableObject", "RpcTarget", "WorkerEntrypoint", "env", "waitUntil"]) assert.ok(names.includes(n), `${n} missing from ${names}`);
});
