// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A streamed Response body goes out with its own length or chunked, as on
// workerd (fork patch: streamed Content-Length): a FixedLengthStream, a
// ReadableStream `expectedLength` and an untouched fetch() body keep their
// length; a Content-Length the Worker set on any other stream (a plain one, an
// HTMLRewriter output, a pipeThrough(), a DecompressionStream) is ignored and
// the body goes out chunked and whole. A HEAD answer keeps the Worker's value.
// With WORKERD set, every route also runs on workerd and must frame the same.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { boot, freePort, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const html = "<html><body><p>one</p><p>two</p></body></html>";
const rewritten = "<html><body><p>one and more</p><p>two and more</p></body></html>";
const inflated = "x".repeat(5000);
const gz = zlib.gzipSync(Buffer.from(inflated));

let origin, oport, node;
before(async () => {
  origin = http.createServer((req, res) => {
    if (req.url === "/sized") {
      res.writeHead(200, { "content-length": "20", "content-type": "application/octet-stream" });
      res.write("0123456789"); setTimeout(() => res.end("abcdefghij"), 100);
    } else if (req.url === "/html") {
      res.writeHead(200, { "content-length": String(html.length), "content-type": "text/html" }); res.end(html);
    } else if (req.url === "/gz") {
      res.writeHead(200, { "content-length": String(gz.length), "content-type": "application/gzip" }); res.end(gz);
    } else { res.writeHead(404); res.end(); }
  });
  oport = await freePort();
  await new Promise((r) => origin.listen(oport, "127.0.0.1", r));
  node = await boot("streamed-length", { replace: { ORIGIN_PORT: oport } });
});
after(async () => { await node?.stop(); origin?.close(); });

// The framing a client sees: the declared length, chunked or not, the body, and whether it arrived whole.
const frame = async (port, path, method = "GET") => {
  const r = await request(port, { path, method });
  return {
    status: r.status,
    length: r.headers["content-length"],
    chunked: r.headers["transfer-encoding"] === "chunked",
    body: r.body.toString(),
    complete: r.complete,
  };
};
const sized = (f, body) => assert.deepEqual(f, { status: 200, length: String(Buffer.byteLength(body)), chunked: false, body, complete: true });
const chunked = (f, body) => assert.deepEqual(f, { status: 200, length: undefined, chunked: true, body, complete: true });
const at = (path, method) => frame(node.port, path, method);

test("a Worker's Content-Length on a plain stream is ignored: the body goes out chunked and whole", async () => {
  chunked(await at("/explicit"), "hello streamed world");
  chunked(await at("/explicit-short"), "hello streamed world");   // a value shorter than the body: not cut short
  chunked(await at("/explicit-long"), "hello streamed world");    // a longer one: not aborted
  chunked(await at("/identity"), "hello streamed world");
});
test("HTMLRewriter output of a page with a Content-Length goes out whole and chunked", async () => {
  chunked(await at("/rewrite"), rewritten);
  chunked(await at("/rewrite-local"), "<p>local and more</p>");
});
test("HTMLRewriter output keeps the source's headers object, as on workerd", async () => {
  const r = await request(node.port, { path: "/rewrite-headers" });
  assert.deepEqual(JSON.parse(r.body.toString()), { contentLength: String(html.length) });
});
test("pipeThrough() and DecompressionStream with the original headers go out whole and chunked", async () => {
  chunked(await at("/pipe"), "0123456789abcdefghij");
  chunked(await at("/pipe-upper"), "0123456789!ABCDEFGHIJ!");
  chunked(await at("/decompress"), inflated);
});
test("a FixedLengthStream body goes out sized, whatever header the Worker set", async () => {
  sized(await at("/fixed"), "hello streamed world");
  sized(await at("/fixed-header"), "hello streamed world");
});
test("an expectedLength source goes out sized", async () => sized(await at("/source-expected"), "hello streamed world"));
test("a fetch() body passed through keeps the origin's length", async () => {
  sized(await at("/passthrough"), "0123456789abcdefghij");
  sized(await at("/passthrough-direct"), "0123456789abcdefghij");
  sized(await at("/passthrough-header"), "0123456789abcdefghij");   // a Worker-set value does not replace it
  sized(await at("/tee"), "0123456789abcdefghij");
});
test("a stream with no declared length, or an invalid one, stays chunked", async () => {
  chunked(await at("/unsized"), "hello streamed world");
  chunked(await at("/bad"), "hello streamed world");
});
test("a buffered body is sized by the host", async () => {
  sized(await at("/buffered"), "0123456789");
  sized(await at("/rewrap"), "0123456789");
});
test("a HEAD answer keeps the Worker's own Content-Length, else the body's", async () => {
  const head = async (path) => { const f = await at(path, "HEAD"); assert.equal(f.body, ""); return f.length; };
  assert.equal(await head("/explicit"), "20");
  assert.equal(await head("/explicit-short"), "5");
  assert.equal(await head("/fixed"), "20");
  assert.equal(await head("/fixed-header"), "99");
  assert.equal(await head("/unsized"), undefined);
  assert.equal(await head("/passthrough"), "20");
});
test("the connection stays usable after each streamed answer", async () => {
  // Every request above used a fresh connection; a sized answer that ran short would also have shown complete=false.
  for (const p of ["/explicit-long", "/rewrite", "/decompress"]) assert.equal((await at(p)).complete, true, p);
});

const routes = ["/explicit", "/explicit-short", "/explicit-long", "/identity", "/rewrite", "/rewrite-local",
  "/rewrite-headers", "/pipe", "/pipe-upper", "/decompress", "/fixed", "/fixed-header", "/source-expected",
  "/passthrough", "/passthrough-direct", "/passthrough-header", "/tee", "/unsized", "/bad", "/buffered", "/rewrap"];
test("workerd frames every route the same", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const wd = await bootWorkerd("streamed-length", { replace: { ORIGIN_PORT: oport }, network: true });
  try {
    for (const p of routes) assert.deepEqual(await at(p), await frame(wd.port, p), `GET ${p}`);
    // HEAD /bad is left out: both send the Worker's invalid value ("abc"), which no client can parse.
    for (const p of routes.filter((p) => p !== "/bad")) assert.deepEqual(await at(p, "HEAD"), await frame(wd.port, p, "HEAD"), `HEAD ${p}`);
  } finally { await wd.stop(); }
});
