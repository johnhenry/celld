// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// Runs unchanged on celld and workerd (tests/cellr/e2e/streamed-length.test.mjs).
const ORIGIN = "http://127.0.0.1:__ORIGIN_PORT__";
const enc = new TextEncoder();
const parts = ["hello", " ", "streamed", " ", "world"];   // 20 bytes
const tick = () => new Promise((r) => setTimeout(r, 20));
const body = () => new ReadableStream({
  async start(c) { for (const p of parts) { c.enqueue(enc.encode(p)); await tick(); } c.close(); },
});
const fixed = (n) => {
  const { readable, writable } = new FixedLengthStream(n);
  (async () => { const w = writable.getWriter(); for (const x of parts) { await w.write(enc.encode(x)); await tick(); } await w.close(); })();
  return readable;
};
const rewriter = () => new HTMLRewriter().on("p", { element(e) { e.append(" and more", { html: false }); } });
export default {
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return new Response("ok");
    // A Worker's own Content-Length on a plain stream is not the body's length.
    if (p === "/explicit") return new Response(body(), { headers: { "content-length": "20", "content-type": "text/plain" } });
    if (p === "/explicit-short") return new Response(body(), { headers: { "content-length": "5" } });
    if (p === "/explicit-long") return new Response(body(), { headers: { "content-length": "99" } });
    if (p === "/fixed") return new Response(fixed(20), { headers: { "content-type": "text/plain" } });
    if (p === "/fixed-header") return new Response(fixed(20), { headers: { "content-length": "99" } });
    if (p === "/passthrough") { const res = await fetch(ORIGIN + "/sized"); return new Response(res.body, { status: res.status, headers: res.headers }); }
    if (p === "/passthrough-direct") return fetch(ORIGIN + "/sized");
    if (p === "/passthrough-header") {
      const res = await fetch(ORIGIN + "/sized");
      const headers = new Headers(res.headers); headers.set("content-length", "7");
      return new Response(res.body, { status: res.status, headers });
    }
    if (p === "/pipe") { const res = await fetch(ORIGIN + "/sized"); return new Response(res.body.pipeThrough(new TransformStream()), res); }
    if (p === "/pipe-upper") {
      const res = await fetch(ORIGIN + "/sized");
      const upper = new TransformStream({ transform(chunk, c) { c.enqueue(enc.encode(new TextDecoder().decode(chunk).toUpperCase() + "!")); } });
      return new Response(res.body.pipeThrough(upper), res);
    }
    if (p === "/decompress") { const res = await fetch(ORIGIN + "/gz"); return new Response(res.body.pipeThrough(new DecompressionStream("gzip")), res); }
    if (p === "/rewrite") return rewriter().transform(await fetch(ORIGIN + "/html"));
    if (p === "/rewrite-local") return rewriter().transform(new Response("<p>local</p>", { headers: { "content-type": "text/html", "content-length": "12" } }));
    if (p === "/rewrite-headers") {
      const out = rewriter().transform(await fetch(ORIGIN + "/html"));
      const h = out.headers.get("content-length"); await out.arrayBuffer();
      return Response.json({ contentLength: h });
    }
    if (p === "/source-expected") return new Response(new ReadableStream({ expectedLength: 20, async start(c) { for (const x of parts) { c.enqueue(enc.encode(x)); await tick(); } c.close(); } }));
    if (p === "/identity") { const t = new IdentityTransformStream(); (async () => { const w = t.writable.getWriter(); for (const x of parts) { await w.write(enc.encode(x)); await tick(); } await w.close(); })(); return new Response(t.readable, { headers: { "content-length": "20" } }); }
    if (p === "/tee") { const res = await fetch(ORIGIN + "/sized"); const [a, b] = res.body.tee(); b.cancel(); return new Response(a); }
    if (p === "/rewrap") return new Response(new Response("0123456789").body);
    if (p === "/echo") return new Response(req.body, { headers: { "content-length": "3" } });
    if (p === "/unsized") return new Response(body(), { headers: { "content-type": "text/plain" } });
    if (p === "/bad") return new Response(body(), { headers: { "content-length": "abc" } });
    if (p === "/buffered") return new Response("0123456789");
    return new Response("unknown", { status: 404 });
  },
};
