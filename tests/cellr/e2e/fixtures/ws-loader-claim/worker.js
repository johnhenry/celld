// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// The loaded WebSocket handoff is bound to its caller. A loaded Worker's 101
// socket waits for the request that made the loader fetch (/owner, which
// holds it for a while before answering). Meanwhile other requests -- this
// Worker's own (/same) and a second loaded Worker's (/other) -- try to name
// that socket with every handle guest code has: a Response init member, a
// WebSocket constructor argument, a guest-set property, a bind on accept().
// None may get it, and /owner must still get its socket afterwards. The
// same holds for a Durable Object's socket (/room), whose target a guest
// could otherwise spell from the object's id (/same-do).
import { DurableObject } from "cloudflare:workers";

export class Room extends DurableObject {
  fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, message) { ws.send("room:" + message); }
}

// The loaded Worker that owns the socket: it echoes with a marker, so a
// client that ends up on its socket is recognisable.
const OWNED = `export default { fetch() {
  const [client, server] = Object.values(new WebSocketPair());
  server.accept();
  server.addEventListener("message", (e) => server.send("owned:" + e.data));
  return new Response(null, { status: 101, webSocket: client });
} };`;

// A target for the loaded socket, as a guest would guess it: socket ids are
// allocated in sequence and a fresh pair's `_id` shows the counter (/peek),
// so the owned socket's id is a little below it. Every spelling a target has
// had.
function guesses(id, scope, claim) {
  return claim ? { id, scope, loaded: String(id) } : { id, scope };
}

// One attempt. Upgrade vectors answer the upgrade with the forged target;
// bind vectors accept a socket made from it and report what came back.
async function attempt(vector, id, scope = "", claim = false) {
  const target = guesses(id, scope, claim);
  if (vector === "init") return new Response(null, { status: 101, __wsTarget: target });
  if (vector === "init-underscore") return new Response(null, { status: 101, _wsTarget: target });
  if (vector === "property") {
    const [client, server] = Object.values(new WebSocketPair());
    client._target = target;
    server._target = target;
    return new Response(null, { status: 101, webSocket: client });
  }
  let socket;
  if (vector === "constructor") {
    socket = new WebSocket(undefined, [], target);
  } else if (vector === "accept-property") {
    socket = new WebSocketPair()[1];
    socket._boundTarget = target;
    socket._outbound = true;
    socket._polled = true;
    socket.readyState = 0;
  } else {
    return new Response("unknown vector " + vector, { status: 400 });
  }
  const got = [];
  socket.addEventListener("message", (e) => got.push(String(e.data)));
  try {
    socket.accept();
    socket.send("hello");
  } catch (e) {
    got.push("threw " + e.name);
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  try { socket.close(1000, "done"); } catch {}
  return Response.json({ got });
}

// The second Worker: the same attempts, from another isolate.
const SECOND = `
${guesses.toString()}
${attempt.toString()}
export default { async fetch(req) {
  const url = new URL(req.url);
  return attempt(url.searchParams.get("vector"), Number(url.searchParams.get("id")), "",
    url.searchParams.has("claim"));
} };`;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/owner") {
      const w = env.LOADER.get("owned" + Math.random(), () => ({
        compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": OWNED },
      }));
      const res = await w.getEntrypoint().fetch(req);
      // Nothing reachable from the response names the parked socket: no
      // property of the response or of its client end holds a join target
      // (an object with an id and a scope, or a claim).
      const exposed = [];
      for (const [where, object] of [["response", res], ["webSocket", res.webSocket]]) {
        for (const name of Object.getOwnPropertyNames(object ?? {})) {
          const value = object[name];
          if (value !== null && typeof value === "object" &&
              ("loaded" in value || ("id" in value && "scope" in value))) {
            exposed.push(`${where}.${name}`);
          }
        }
      }
      const hold = Number(url.searchParams.get("hold") ?? 0);
      if (hold) await new Promise((resolve) => setTimeout(resolve, hold));
      if (url.searchParams.has("check") && exposed.length) {
        return new Response("exposed: " + exposed.join(","), { status: 500 });
      }
      return res;
    }
    if (url.pathname === "/peek") return Response.json(new WebSocketPair()[1]._id);
    if (url.pathname === "/room") return env.ROOM.get(env.ROOM.idFromName("r")).fetch(req);
    if (url.pathname === "/same-do") {
      // A Durable Object socket's target is its id and "Class:" + object id.
      const scope = "Room:" + env.ROOM.idFromName("r").toString();
      return attempt(url.searchParams.get("vector"), Number(url.searchParams.get("id")), scope);
    }
    if (url.pathname === "/same") {
      return attempt(url.searchParams.get("vector"), Number(url.searchParams.get("id")), "",
        url.searchParams.has("claim"));
    }
    if (url.pathname === "/other") {
      const w = env.LOADER.get("second", () => ({
        compatibilityDate: "2026-01-01", mainModule: "m.js", modules: { "m.js": SECOND },
      }));
      return w.getEntrypoint().fetch(req);
    }
    return new Response("not found", { status: 404 });
  },
};
