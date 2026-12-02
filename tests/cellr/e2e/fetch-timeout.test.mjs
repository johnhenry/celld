// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// CELLD_FETCH_TIMEOUT_S bounds the connect and the wait for the response head,
// not the response body (fork patch: head-only fetch timeout): a body that keeps sending outlives it.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { boot, freePort, request } from "./lib.mjs";

const BUDGET_S = 3;
const CHUNKS = 16, INTERVAL_MS = 500, CHUNK = "data: x\n\n";   // 8 s of body
let origin, node;
const sockets = new Set();

before(async () => {
  origin = http.createServer((req, res) => {
    if (req.url === "/head") return;   // never answers
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.flushHeaders();
    let n = 0;
    const t = setInterval(() => { res.write(CHUNK); if (++n === CHUNKS) { clearInterval(t); res.end(); } }, INTERVAL_MS);
    res.on("close", () => clearInterval(t));
  });
  origin.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  const port = await freePort();
  await new Promise((r) => origin.listen(port, "127.0.0.1", r));
  node = await boot("fetch-timeout", { env: { CELLD_FETCH_TIMEOUT_S: String(BUDGET_S) }, replace: { ORIGIN_PORT: port } });
});
after(async () => { await node?.stop(); for (const s of sockets) s.destroy(); origin?.close(); });

test("a body that streams past the fetch budget completes", async () => {
  const r = await request(node.port, { path: "/stream" });
  const out = JSON.parse(r.body.toString());
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.bytes, CHUNKS * CHUNK.length);
  assert.ok(out.ms > (BUDGET_S + 2) * 1000, `finished in ${out.ms} ms: the body was cut short or buffered`);
});

test("a proxied body streams to the client past the fetch budget", async () => {
  const r = await request(node.port, { path: "/proxy" });
  assert.equal(r.complete, true);
  assert.equal(r.body.length, CHUNKS * CHUNK.length);
});

test("a response head that never arrives still times out at the budget", async () => {
  const r = await request(node.port, { path: "/head" });
  const out = JSON.parse(r.body.toString());
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.ok(out.ms >= (BUDGET_S - 0.5) * 1000 && out.ms < (BUDGET_S + 6) * 1000, `timed out after ${out.ms} ms`);
});
