// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A handler that exhausts the JS heap fails that request and the node keeps
// serving (fork patch: heap-exhaustion termination). celld 0.6.3 exited with SIGTRAP or hung for minutes.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request, sleep } from "./lib.mjs";

let node;
before(async () => { node = await boot("heap"); });
after(async () => { await node?.stop(); });

const alive = async (label) => {
  assert.equal(node.exited, null, `${label}: celld exited ${JSON.stringify(node.exited)}\n${node.log().slice(-1500)}`);
  const r = await request(node.port, { path: "/ok" });
  assert.equal(r.status, 200, label);
  assert.equal(r.body.toString(), "ok");
};

test("a 24 MiB upload then a 24 MiB array and copy: the node stays up", async () => {
  const up = await request(node.port, { method: "POST", path: "/up", headers: { "content-type": "application/octet-stream" }, body: Buffer.alloc(24 * 1024 * 1024, 1) });
  assert.ok(up.status === 200 || up.status >= 500, `upload answered ${up.status}`);
  for (let i = 0; i < 3; i++) {
    const big = await request(node.port, { path: "/big" });
    assert.ok(big.status === 200 || big.status >= 500, `big answered ${big.status}`);
  }
  await alive("after the upload and the big copy");
});

// The limit is soft: a handler that needs more than it for a moment finishes, as on celld 0.6.3 (the first near-limit
// call condemns and extends); only one that goes past the extension is ended. Ending it at the first call failed ordinary
// requests of a Worker whose resident heap sits near the limit.
test("a handler that needs about 1.5x the limit for a moment finishes with 200, and the node keeps serving", async () => {
  for (let i = 0; i < 3; i++) {
    const r = await request(node.port, { path: "/burst" });
    assert.equal(r.status, 200, `burst ${i} answered ${r.status}: ${r.body.toString().slice(0, 200)}`);
    assert.equal(JSON.parse(r.body.toString()).parts, 24);
    let ok = false;
    for (let j = 0; j < 30 && !ok; j++) { const o = await request(node.port, { path: "/ok" }); ok = o.status === 200; if (!ok) await sleep(300); }
    assert.ok(ok, `the isolate did not serve again after burst ${i}`);
  }
  await alive("after the bursts");
});

test("a handler that exhausts the heap fails with 500 and the node keeps serving", async () => {
  const t0 = Date.now();
  const r = await request(node.port, { path: "/exhaust" });
  assert.equal(r.status, 500, `exhaust answered ${r.status} after ${Date.now() - t0} ms`);
  assert.ok(Date.now() - t0 < 60_000, `took ${Date.now() - t0} ms`);
  await alive("after /exhaust");
  // and it recovers: ordinary requests keep working after the isolate drained
  for (let i = 0; i < 5; i++) { await alive(`recovery ${i}`); await sleep(200); }
});

// johnhenry/celld#1: this loop grew until the machine was out of memory. Run this file under a memory cap.
test("a loop that keeps large JSON.parse results fails with 500 and the node keeps serving", async () => {
  const t0 = Date.now();
  const r = await Promise.race([request(node.port, { path: "/parse" }), sleep(30_000).then(() => null)]);
  assert.ok(r, "the loop was still running after 30 s");
  assert.equal(r.status, 500, `parse answered ${r.status} after ${Date.now() - t0} ms`);
  assert.match(r.body.toString(), /memory limit/);
  await alive("after /parse");
});

test("JSON.parse still looks and behaves like the built-in", async () => {
  const r = await request(node.port, { path: "/parse-shape" });
  assert.deepEqual(JSON.parse(r.body.toString()), {
    name: "parse", length: 2, source: "function () { [native code] }", prototype: false, flags: [true, false, true],
    construct: "TypeError", syntax: "SyntaxError", none: "SyntaxError", revived: { a: [2, 4] }, detached: [1], proto: true,
  });
});

test("retained heap past the limit fails the requests that need more, then recovers", async () => {
  // 20 MiB a call: past the soft limit (128 MiB) the isolate is condemned and still serves; past the hard one (twice that) a call is ended.
  let failed = 0;
  for (let i = 0; i < 20; i++) { const r = await request(node.port, { path: "/leak" }); if (r.status >= 500) failed++; }
  assert.ok(failed > 0, "the isolate never hit its hard limit");
  assert.equal(node.exited, null, node.log().slice(-1500));
  await request(node.port, { path: "/release" });
  let ok = false;
  for (let i = 0; i < 30 && !ok; i++) { const r = await request(node.port, { path: "/ok" }); ok = r.status === 200; if (!ok) await sleep(500); }
  assert.ok(ok, "the isolate did not serve again after its heap drained");
});
