// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
const ORIGIN = "http://127.0.0.1:__ORIGIN_PORT__";
const enc = new TextEncoder();
const parts = ["hello", " ", "streamed", " ", "world"];   // 20 bytes
const body = () => new ReadableStream({
  async start(c) { for (const p of parts) { c.enqueue(enc.encode(p)); await new Promise((r) => setTimeout(r, 20)); } c.close(); },
});
export default {
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return new Response("ok");
    if (p === "/explicit") return new Response(body(), { headers: { "content-length": "20", "content-type": "text/plain" } });
    if (p === "/fixed") {
      const { readable, writable } = new FixedLengthStream(20);
      (async () => { const w = writable.getWriter(); for (const x of parts) { await w.write(enc.encode(x)); await new Promise((r) => setTimeout(r, 20)); } await w.close(); })();
      return new Response(readable, { headers: { "content-type": "text/plain" } });
    }
    if (p === "/passthrough") { const res = await fetch(ORIGIN + "/sized"); return new Response(res.body, { status: res.status, headers: res.headers }); }
    if (p === "/unsized") return new Response(body(), { headers: { "content-type": "text/plain" } });
    if (p === "/bad") return new Response(body(), { headers: { "content-length": "abc" } });
    if (p === "/buffered") return new Response("0123456789");
    return new Response("unknown", { status: 404 });
  },
};
