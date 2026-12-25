// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A CryptoKey is not serializable: storing or sending one throws, as on workerd (johnhenry/celld#2). Before, storage and
// RPC wrote its four attributes as a plain object, which succeeded and came back as something that is not a key.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request } from "./lib.mjs";

let node;
before(async () => { node = await boot("cryptokey-clone"); });
after(async () => { await node?.stop(); });

const get = async (path, params = {}) => {
  const r = await request(node.port, { path: `${path}?${new URLSearchParams(params)}` });
  assert.equal(r.status, 200, `${path}: ${r.body}`);
  return JSON.parse(r.body.toString());
};
const REFUSAL = /Could not serialize object of type "CryptoKey"/;

test("storage refuses a key in any shape, by every way to write, and stores nothing", async () => {
  for (const shape of await get("/shapes")) {
    for (const how of ["put", "put many", "kv.put", "transaction"]) {
      const r = await get("/storage", { shape, how });
      assert.equal(r.ok, false, `${how} of ${shape} was accepted`);
      assert.match(r.message, REFUSAL, `${how} of ${shape}`);
      assert.equal(r.name, "DataCloneError", `${how} of ${shape}`);
      assert.deepEqual(r.left, [], `${how} of ${shape} left rows`);
    }
  }
});

test("RPC refuses a key as an argument in any shape, and as a reply", async () => {
  for (const shape of await get("/shapes")) {
    const r = await get("/argument", { shape });
    assert.equal(r.ok, false, `${shape} was accepted`);
    assert.match(r.message, REFUSAL, shape);
  }
  const r = await get("/reply");
  assert.equal(r.ok, false);
  assert.match(r.message, REFUSAL);
});

test("a key beside a stub is refused too", async () => {
  for (const how of ["storage", "rpc"]) {
    const r = await get("/beside-stub", { how });
    assert.equal(r.ok, false, how);
    assert.match(r.message, REFUSAL, how);
    assert.deepEqual(r.left, []);
  }
});

test("a v8 queue message refuses a key", async () => {   // with the queue's own message for any value it cannot clone
  const r = await get("/queue");
  assert.equal(r.ok, false);
  assert.match(r.message, /the message body cannot be cloned/);
});

test("structuredClone() refuses a key", async () => {
  const r = await get("/clone", { shape: "in an object" });
  assert.equal(r.ok, false);
  assert.equal(r.name, "DataCloneError");
});

test("other values still round-trip, also one that only looks like a key", async () => {
  const row = [5, [1, 2], ["x"], [1, 2, 3], "10", "RangeError", "/a/g", ["encrypt"], null];
  assert.deepEqual(await get("/plain"), { stored: [row, row], echoed: [["a", 1]] });
});
