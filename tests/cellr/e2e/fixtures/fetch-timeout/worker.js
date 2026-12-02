// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
const ORIGIN = "http://127.0.0.1:__ORIGIN_PORT__";
const message = (error) => String(error && (error.message || error));
export default {
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return new Response("ok");
    const started = Date.now();
    if (p === "/head") {   // a head that never arrives must still time out
      try { const res = await fetch(ORIGIN + "/head"); return Response.json({ ok: true, status: res.status, ms: Date.now() - started }); }
      catch (error) { return Response.json({ ok: false, ms: Date.now() - started, error: message(error) }); }
    }
    if (p === "/stream") {   // headers at once, the body trickles for longer than the fetch budget
      let bytes = 0, reads = 0;
      try {
        const res = await fetch(ORIGIN + "/stream");
        const reader = res.body.getReader();
        for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.length; reads += 1; }
        return Response.json({ ok: true, bytes, reads, ms: Date.now() - started });
      } catch (error) { return Response.json({ ok: false, bytes, reads, ms: Date.now() - started, error: message(error) }); }
    }
    if (p === "/proxy") {   // pass the upstream body straight through to the client
      const res = await fetch(ORIGIN + "/stream");
      return new Response(res.body, { status: res.status });
    }
    return new Response("unknown", { status: 404 });
  },
};
