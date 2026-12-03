// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Web Crypto key checks (fork patch): a CryptoKey does not serialize for
// storage or RPC. state.storage.put(key) and an RPC arg or return of a key
// throw DataCloneError, as workerd does, instead of storing or transferring an
// inert husk of the key's public accessors; a normal value still serializes
// and a refused put persists nothing. With WORKERD set, the same fixture runs
// on workerd and must answer the same.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const cases = async (node) => {
  const r = await request(node.port, { path: "/cases" });
  assert.equal(r.status, 200, r.body.toString().slice(0, 2000));
  return JSON.parse(r.body.toString());
};

let celld;
before(async () => { celld = await boot("cryptokey-store"); });
after(async () => { await celld?.stop(); });

test("storage.put refuses a CryptoKey with DataCloneError and persists nothing", async () => {
  const got = await cases(celld);
  assert.deepEqual(got["storage.put(cryptoKey)"], { ok: false, name: "DataCloneError", dom: true });
  assert.deepEqual(got["storage.put(nested cryptoKey)"], { ok: false, name: "DataCloneError", dom: true });
  assert.deepEqual(got["key absent after refusal"], { ok: true, v: "absent" });
});

test("a normal value still serializes for storage", async () => {
  const got = await cases(celld);
  assert.deepEqual(got["storage.put(normal)"], { ok: true, v: { a: 1, b: [1, 2, 3], s: "x" } });
});

test("RPC refuses a CryptoKey argument and return value with DataCloneError", async () => {
  const got = await cases(celld);
  assert.equal(got["rpc arg cryptoKey"].ok, false, JSON.stringify(got["rpc arg cryptoKey"]));
  assert.equal(got["rpc arg cryptoKey"].name, "DataCloneError");
  assert.equal(got["rpc return cryptoKey"].ok, false, JSON.stringify(got["rpc return cryptoKey"]));
  assert.equal(got["rpc return cryptoKey"].name, "DataCloneError");
  assert.deepEqual(got["rpc normal round trip"], { ok: true, v: { hello: "world", n: 42 } });
});

test("workerd parity", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const node = await bootWorkerd("cryptokey-store");
  try {
    const live = await cases(node);
    const got = await cases(celld);
    const refusals = ["storage.put(cryptoKey)", "storage.put(nested cryptoKey)", "rpc arg cryptoKey", "rpc return cryptoKey"];
    for (const name of refusals) {
      assert.equal(live[name].ok, false, `workerd ${name}: ${JSON.stringify(live[name])}`);
      assert.equal(live[name].name, "DataCloneError", `workerd ${name}`);
      assert.equal(got[name].ok, live[name].ok, name);
      assert.equal(got[name].name, live[name].name, name);
    }
    for (const name of ["storage.put(normal)", "rpc normal round trip", "key absent after refusal"]) {
      assert.deepEqual(got[name], live[name], name);
    }
  } finally { await node.stop(); }
});
