// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
import { DurableObject } from "cloudflare:workers";

const REFUSED = {
  key: async () => ({ k: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]) }),
  function: async () => ({ f() {} }),
};

export class Room extends DurableObject {
  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(ws, message) {
    const { attach, refuse } = JSON.parse(message);
    let error = null;
    if (attach) ws.serializeAttachment(attach);
    if (refuse) {
      const value = await REFUSED[refuse]();
      try { ws.serializeAttachment(value); } catch (e) { error = e.name; }
    }
    ws.send(JSON.stringify({ error, attached: ws.deserializeAttachment() ?? null }));
  }
}

export default {
  async fetch(req, env) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    return env.D.get(env.D.idFromName("a")).fetch(req);
  },
};
