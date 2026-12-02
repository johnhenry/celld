// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// node:crypto KeyObject.export() refuses a non-extractable Web Crypto key, as
// workerd does (fork patch: Web Crypto key checks); with WORKERD set, the
// fixture also runs on workerd and must answer the same.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const answers = async (node) => {
  const r = await request(node.port, { path: "/" });
  assert.equal(r.status, 200, r.body.toString().slice(0, 2000));
  return JSON.parse(r.body.toString());
};
const RAW = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");

let celld;
before(async () => { celld = await boot("node-keyobject"); });
after(async () => { await celld?.stop(); });

test("KeyObject.export() refuses a non-extractable key and exports an extractable one", async () => {
  const got = await answers(celld);
  assert.deepEqual(got.nonExtractable, { ok: false, name: "TypeError", message: "Unable to export non-extractable key" });
  assert.deepEqual(got.extractable, { ok: true, v: RAW });
  assert.deepEqual(got.secretKey, { ok: true, v: RAW });
  assert.deepEqual(got.keyObjectType, { ok: true, v: "secret" });
});

test("workerd parity", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const node = await bootWorkerd("node-keyobject");
  try { assert.deepEqual(await answers(celld), await answers(node)); } finally { await node.stop(); }
});
