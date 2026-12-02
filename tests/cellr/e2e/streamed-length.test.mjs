// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A streamed Response body keeps its Content-Length on the wire (fork patch: streamed Content-Length).
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { boot, freePort, request } from "./lib.mjs";

let origin, node;
before(async () => {
  origin = http.createServer((req, res) => {
    res.writeHead(200, { "content-length": "20", "content-type": "application/octet-stream" });
    res.write("0123456789"); setTimeout(() => res.end("abcdefghij"), 100);
  });
  const port = await freePort();
  await new Promise((r) => origin.listen(port, "127.0.0.1", r));
  node = await boot("streamed-length", { replace: { ORIGIN_PORT: port } });
});
after(async () => { await node?.stop(); origin?.close(); });

const sized = (r, n) => { assert.equal(r.status, 200); assert.equal(r.headers["content-length"], String(n), JSON.stringify(r.headers)); assert.equal(r.headers["transfer-encoding"], undefined, JSON.stringify(r.headers)); assert.equal(r.body.length, n); assert.equal(r.complete, true); };

test("an explicit Content-Length on a streamed body goes out sized", async () => {
  const r = await request(node.port, { path: "/explicit" });
  sized(r, 20);
  assert.equal(r.body.toString(), "hello streamed world");
});
test("a FixedLengthStream body goes out sized", async () => sized(await request(node.port, { path: "/fixed" }), 20));
test("a fetch() body passed through keeps its length", async () => sized(await request(node.port, { path: "/passthrough" }), 20));
test("a streamed body with no declared length stays chunked", async () => {
  const r = await request(node.port, { path: "/unsized" });
  assert.equal(r.headers["transfer-encoding"], "chunked");
  assert.equal(r.headers["content-length"], undefined);
  assert.equal(r.body.toString(), "hello streamed world");
});
test("an invalid declared length is dropped and the body is chunked", async () => {
  const r = await request(node.port, { path: "/bad" });
  assert.equal(r.headers["transfer-encoding"], "chunked");
  assert.equal(r.body.toString(), "hello streamed world");
});
test("a buffered body is still sized by the host", async () => sized(await request(node.port, { path: "/buffered" }), 10));
