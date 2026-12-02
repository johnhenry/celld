// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// node:crypto KeyObject over Web Crypto keys: export() refuses a
// non-extractable key and still exports an extractable one.
import { KeyObject, createSecretKey } from "node:crypto";
const hex = (b) => Buffer.from(b).toString("hex");
const attempt = async (fn) => { try { return { ok: true, v: await fn() }; } catch (e) { return { ok: false, name: e?.name, message: e?.message }; } };
export default {
  async fetch(req) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    const raw = Uint8Array.from({ length: 32 }, (_, i) => i);
    const key = (extractable) => crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, extractable, ["sign"]);
    return Response.json({
      nonExtractable: await attempt(async () => hex(KeyObject.from(await key(false)).export())),
      extractable: await attempt(async () => hex(KeyObject.from(await key(true)).export())),
      secretKey: await attempt(async () => hex(createSecretKey(raw).export())),
      keyObjectType: await attempt(async () => KeyObject.from(await key(false)).type),
    });
  },
};
