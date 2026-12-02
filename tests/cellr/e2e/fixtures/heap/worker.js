// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
let kept = [];
export default {
  async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p === "/health" || p === "/ok") return new Response("ok");
    if (p === "/up") {   // fork patch: heap-exhaustion termination, step 1: read a 24 MiB upload and hash it
      const buf = await req.arrayBuffer();
      const d = await crypto.subtle.digest("SHA-256", buf);
      return Response.json({ bytes: buf.byteLength, digest: new Uint8Array(d)[0] });
    }
    if (p === "/big") {   // step 2: a 24 MiB array plus a second copy to return
      const a = new Uint8Array(24 * 1024 * 1024).fill(7);
      const b = a.slice();
      return new Response(b);
    }
    if (p === "/burst") {   // a moment over the limit: about 1.5x the 128 MiB heap is live at once, then it is all garbage
      const parts = [];
      for (let i = 0; i < 24; i++) parts.push(new Array(1_000_000).fill(i + 0.5));   // 24 arrays of 8 MB (unboxed doubles)
      let sum = 0;
      for (const a of parts) sum += a[a.length - 1];
      return Response.json({ parts: parts.length, sum });
    }
    if (p === "/exhaust") {   // allocate until the heap limit
      const hold = [];
      for (;;) hold.push(new Array(250_000).fill(hold.length));
    }
    if (p === "/leak") {   // retain 20 MiB of heap per call in this isolate
      kept.push(new Array(2_500_000).fill(1));
      return Response.json({ retained: kept.length });
    }
    if (p === "/release") { kept = []; return new Response("released"); }
    return new Response("unknown", { status: 404 });
  },
};
