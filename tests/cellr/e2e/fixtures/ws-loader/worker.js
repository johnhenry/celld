// WebSockets through the Worker Loader (denoland/celld#305). The echo socket is
// made by whichever context answers: this Worker (/direct), a Durable Object
// (/do), a loaded Worker (/loaded), or a loaded Worker that forwards to the
// Durable Object (/loaded-do).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

function echo() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => server.send("echo:" + e.data));
  return new Response(null, { status: 101, webSocket: client });
}

export class Room extends DurableObject { fetch() { return echo(); } }

// Handed to the loaded Worker as a binding: forwards to the Room DO.
export class RoomGate extends WorkerEntrypoint {
  fetch(req) { return this.env.ROOM.get(this.env.ROOM.idFromName("r")).fetch(req); }
}

// A loaded Worker that makes the socket itself. "close" makes it close with
// 4001, "boom" throws inside its message handler.
const SELF = `export default { fetch() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => {
    if (e.data === "close") server.close(4001, "bye");
    else if (e.data === "boom") throw new Error("boom");
    else server.send("echo:" + e.data);
  });
  server.addEventListener("close", () => {});
  return new Response(null, { status: 101, webSocket: client });
} };`;
// A loaded Worker that accepts the socket and then throws.
const THROWS = `export default { fetch() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  throw new Error("after accept");
} };`;
// A loaded Worker that forwards to the DO through env.ROOM_GATE.
const VIA = `export default { fetch(req, env) { return env.ROOM_GATE.fetch(req); } };`;

// The parent accepts the loaded socket itself and relays between it and its own client.
function relay(up) {
  up.accept();
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => up.send(e.data));
  up.addEventListener("message", (e) => server.send(e.data));
  server.addEventListener("close", (e) => up.close(e.code === 1005 ? 1000 : e.code, e.reason));
  up.addEventListener("close", (e) => server.close(e.code === 1005 ? 1000 : e.code, e.reason));
  return new Response(null, { status: 101, webSocket: client });
}

// A Durable Object caller: it fetches a loaded Worker, accepts the loaded socket and relays it.
// (A stateless Worker that accepts a bound socket and relays it is closed when its request
// retires, for a Durable Object's socket as well; that is a separate limitation.)
export class Hub extends DurableObject {
  async fetch(req) {
    const w = this.env.LOADER.get(new URL(req.url).pathname + Math.random(), () => ({
      compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": SELF },
    }));
    const res = await w.getEntrypoint().fetch(req);
    if (new URL(req.url).pathname.endsWith("-dispose")) w.dispose();
    return relay(res.webSocket);
  }
}

export default {
  async fetch(req, env, ctx) {
    const p = new URL(req.url).pathname;
    if (p === "/health") return new Response("ok");
    if (p === "/direct") return echo();
    if (p === "/do") return env.ROOM.get(env.ROOM.idFromName("r")).fetch(req);
    if (p.startsWith("/loaded-relay")) return env.HUB.get(env.HUB.idFromName(p)).fetch(req);
    const code = p === "/loaded-do" ? VIA : p === "/loaded-throws" ? THROWS : SELF;
    const w = env.LOADER.get(p + Math.random(), () => ({
      compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": code },
      env: { ROOM_GATE: ctx.exports.RoomGate() },
    }));
    let res;
    try { res = await w.getEntrypoint().fetch(req); }
    catch (e) { return new Response(`threw: ${e}\n`, { status: 502 }); }
    // The loader's own reference goes at once: the socket must keep the loaded Worker alive.
    if (p === "/loaded-dispose") w.dispose();
    if (!res.webSocket) return new Response(`status=${res.status} webSocket=${res.webSocket}\n`, { status: 502 });
    return res;
  },
};
