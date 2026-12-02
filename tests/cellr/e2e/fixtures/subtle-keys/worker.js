// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// Web Crypto key checks: every operation is run with a key that allows it
// (round trips) and with keys that do not (wrong usage, wrong algorithm,
// wrong key type). GET /cases answers { case: { ok, v } | { ok: false, name,
// message } }; the same file runs on workerd for the parity test.
const subtle = crypto.subtle;
const enc = new TextEncoder();
const MSG = enc.encode("the quick brown fox");
const bytes = (n, start = 0) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 255);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const eq = (a, b) => hex(a) === hex(b);
const K32 = bytes(32), IV12 = bytes(12, 7), IV16 = bytes(16, 9);
const GCM = { name: "AES-GCM", iv: IV12 };
const CBC = { name: "AES-CBC", iv: IV16 };
const CTR = { name: "AES-CTR", counter: IV16, length: 64 };
const HKDF = { name: "HKDF", hash: "SHA-256", salt: bytes(16, 50), info: enc.encode("info") };
const PBKDF2 = { name: "PBKDF2", hash: "SHA-256", salt: bytes(16, 60), iterations: 1000 };
const hmac = (usages, hash = "SHA-256") =>
  subtle.importKey("raw", K32, { name: "HMAC", hash }, true, usages);
const aes = (name, usages, extractable = true) =>
  subtle.importKey("raw", K32, { name }, extractable, usages);
const kdf = (name, usages) => subtle.importKey("raw", enc.encode("password"), { name }, false, usages);

const cache = new Map();
const once = (k, f) => { if (!cache.has(k)) cache.set(k, f()); return cache.get(k); };
const RSA = (name, hash = "SHA-256") => ({ name, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash });
const pair = (k, alg, usages) => once(k, () => subtle.generateKey(alg, true, usages));
const ecdsa = () => pair("ecdsa", { name: "ECDSA", namedCurve: "P-256" }, ["sign", "verify"]);
const ecdh = (n = 1) => pair("ecdh" + n, { name: "ECDH", namedCurve: "P-256" }, ["deriveBits", "deriveKey"]);
const ecdhBitsOnly = () => pair("ecdh-bits", { name: "ECDH", namedCurve: "P-256" }, ["deriveBits"]);
const ecdhKeyOnly = () => pair("ecdh-key", { name: "ECDH", namedCurve: "P-256" }, ["deriveKey"]);
const ed = () => pair("ed", { name: "Ed25519" }, ["sign", "verify"]);
const x25519 = (n = 1) => pair("x" + n, { name: "X25519" }, ["deriveBits", "deriveKey"]);
const pkcs1 = () => pair("pkcs1", RSA("RSASSA-PKCS1-v1_5"), ["sign", "verify"]);
const pss = () => pair("pss", RSA("RSA-PSS"), ["sign", "verify"]);
const oaep = () => pair("oaep", RSA("RSA-OAEP"), ["encrypt", "decrypt", "wrapKey", "unwrapKey"]);
const oaepEncOnly = () => pair("oaep-enc", RSA("RSA-OAEP"), ["encrypt", "decrypt"]);

const cases = {
  // --- a usage the key lacks, or another algorithm's key -----------------------
  "hmac sign with a verify-only key": async () => subtle.sign("HMAC", await hmac(["verify"]), MSG),
  "aes-gcm encrypt with a decrypt-only key": async () => subtle.encrypt(GCM, await aes("AES-GCM", ["decrypt"]), MSG),
  "aes-gcm decrypt with an encrypt-only key": async () => {
    const ct = await subtle.encrypt(GCM, await aes("AES-GCM", ["encrypt"]), MSG);
    return subtle.decrypt(GCM, await aes("AES-GCM", ["encrypt"]), ct);
  },
  "hkdf deriveBits with a deriveKey-only key": async () => subtle.deriveBits(HKDF, await kdf("HKDF", ["deriveKey"]), 256),
  "hmac sign with an ECDSA private key": async () => subtle.sign("HMAC", (await ecdsa()).privateKey, MSG),

  // --- other operations with a usage the key lacks --------------------------
  "hmac verify with a sign-only key": async () => subtle.verify("HMAC", await hmac(["sign"]), new Uint8Array(32), MSG),
  "aes-cbc encrypt with a decrypt-only key": async () => subtle.encrypt(CBC, await aes("AES-CBC", ["decrypt"]), MSG),
  "aes-ctr decrypt with an encrypt-only key": async () => subtle.decrypt(CTR, await aes("AES-CTR", ["encrypt"]), MSG),
  "aes-gcm encrypt with a wrapKey-only key": async () => subtle.encrypt(GCM, await aes("AES-GCM", ["wrapKey"]), MSG),
  "ecdsa sign with the public key": async () => subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (await ecdsa()).publicKey, MSG),
  "ecdsa verify with the private key": async () => subtle.verify({ name: "ECDSA", hash: "SHA-256" }, (await ecdsa()).privateKey, new Uint8Array(64), MSG),
  "ed25519 sign with the public key": async () => subtle.sign("Ed25519", (await ed()).publicKey, MSG),
  "rsassa sign with the public key": async () => subtle.sign("RSASSA-PKCS1-v1_5", (await pkcs1()).publicKey, MSG),
  "rsa-pss verify with the private key": async () => subtle.verify({ name: "RSA-PSS", saltLength: 32 }, (await pss()).privateKey, new Uint8Array(256), MSG),
  "rsa-oaep encrypt with the private key": async () => subtle.encrypt("RSA-OAEP", (await oaep()).privateKey, MSG),
  "rsa-oaep decrypt with the public key": async () => subtle.decrypt("RSA-OAEP", (await oaep()).publicKey, new Uint8Array(256)),
  "pbkdf2 deriveBits with a deriveKey-only key": async () => subtle.deriveBits(PBKDF2, await kdf("PBKDF2", ["deriveKey"]), 256),
  "hkdf deriveKey with a deriveBits-only key": async () => subtle.deriveKey(HKDF, await kdf("HKDF", ["deriveBits"]), { name: "AES-GCM", length: 256 }, true, ["encrypt"]),
  "ecdh deriveBits with a deriveKey-only key": async () => subtle.deriveBits({ name: "ECDH", public: (await ecdh(2)).publicKey }, (await ecdhKeyOnly()).privateKey, 256),
  "ecdh deriveKey with a deriveBits-only key": async () => subtle.deriveKey({ name: "ECDH", public: (await ecdh(2)).publicKey }, (await ecdhBitsOnly()).privateKey, { name: "AES-GCM", length: 256 }, true, ["encrypt"]),
  "aes-gcm wrapKey with an encrypt-only wrapping key": async () => subtle.wrapKey("raw", await aes("AES-GCM", ["encrypt"]), await aes("AES-GCM", ["encrypt"]), GCM),
  "aes-gcm unwrapKey with a decrypt-only key": async () => {
    const wrapped = await subtle.wrapKey("raw", await hmac(["sign"]), await aes("AES-GCM", ["wrapKey"]), GCM);
    return subtle.unwrapKey("raw", wrapped, await aes("AES-GCM", ["decrypt"]), GCM, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
  },
  "rsa-oaep wrapKey with an encrypt-only public key": async () => subtle.wrapKey("raw", await aes("AES-GCM", ["encrypt"]), (await oaepEncOnly()).publicKey, "RSA-OAEP"),
  "wrapKey of a non-extractable key": async () => subtle.wrapKey("raw", await aes("AES-GCM", ["encrypt"], false), await aes("AES-GCM", ["wrapKey"]), GCM),

  // --- an algorithm other than the key's ------------------------------------
  "aes-cbc encrypt with an AES-GCM key": async () => subtle.encrypt(CBC, await aes("AES-GCM", ["encrypt"]), MSG),
  "aes-gcm decrypt with an AES-CTR key": async () => subtle.decrypt(GCM, await aes("AES-CTR", ["decrypt"]), MSG),
  "rsa-pss sign with an RSASSA key": async () => subtle.sign({ name: "RSA-PSS", saltLength: 32 }, (await pkcs1()).privateKey, MSG),
  "ecdsa verify with an Ed25519 key": async () => subtle.verify({ name: "ECDSA", hash: "SHA-256" }, (await ed()).publicKey, new Uint8Array(64), MSG),
  "pbkdf2 deriveBits with an HKDF key": async () => subtle.deriveBits(PBKDF2, await kdf("HKDF", ["deriveBits"]), 256),
  "hkdf deriveBits with an HMAC key": async () => subtle.deriveBits(HKDF, await hmac(["sign"]), 256),
  "ecdh deriveBits with an X25519 private key": async () => subtle.deriveBits({ name: "ECDH", public: (await ecdh(2)).publicKey }, (await x25519()).privateKey, 256),
  "aes-gcm encrypt with an HMAC key": async () => subtle.encrypt(GCM, await hmac(["sign"]), MSG),
  "a wrong algorithm is reported before a missing usage": async () => subtle.sign("HMAC", (await ecdsa()).publicKey, MSG),

  // --- the ECDH/X25519 peer key ---------------------------------------------
  "ecdh deriveBits with an ECDSA public key": async () => subtle.deriveBits({ name: "ECDH", public: (await ecdsa()).publicKey }, (await ecdh()).privateKey, 256),
  "ecdh deriveBits with a private key as the peer": async () => subtle.deriveBits({ name: "ECDH", public: (await ecdh(2)).privateKey }, (await ecdh()).privateKey, 256),
  "x25519 deriveBits with an ECDH public key": async () => subtle.deriveBits({ name: "X25519", public: (await ecdh(2)).publicKey }, (await x25519()).privateKey, 256),
  "ecdh deriveBits with a P-384 peer": async () => {
    const p384 = await pair("p384", { name: "ECDH", namedCurve: "P-384" }, ["deriveBits"]);
    return subtle.deriveBits({ name: "ECDH", public: p384.publicKey }, (await ecdh()).privateKey, 256);
  },

  // --- usages that are not valid for the key at all -------------------------
  "importKey HMAC with encrypt": async () => hmac(["encrypt"]),
  "importKey HMAC with no usages": async () => hmac([]),
  "importKey AES-GCM with sign": async () => aes("AES-GCM", ["sign"]),
  "importKey AES-CBC with no usages": async () => aes("AES-CBC", []),
  "importKey HKDF with encrypt": async () => kdf("HKDF", ["encrypt"]),
  "importKey PBKDF2 with no usages": async () => kdf("PBKDF2", []),
  "importKey ECDSA spki with sign": async () => subtle.importKey("spki", await subtle.exportKey("spki", (await ecdsa()).publicKey), { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]),
  "importKey ECDSA pkcs8 with verify": async () => subtle.importKey("pkcs8", await subtle.exportKey("pkcs8", (await ecdsa()).privateKey), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
  "importKey ECDSA pkcs8 with no usages": async () => subtle.importKey("pkcs8", await subtle.exportKey("pkcs8", (await ecdsa()).privateKey), { name: "ECDSA", namedCurve: "P-256" }, true, []),
  "importKey ECDH spki with deriveBits": async () => subtle.importKey("spki", await subtle.exportKey("spki", (await ecdh()).publicKey), { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]),
  "importKey Ed25519 raw with sign": async () => subtle.importKey("raw", await subtle.exportKey("raw", (await ed()).publicKey), { name: "Ed25519" }, true, ["sign"]),
  "importKey RSA-OAEP spki with decrypt": async () => subtle.importKey("spki", await subtle.exportKey("spki", (await oaep()).publicKey), RSA("RSA-OAEP"), true, ["decrypt"]),
  "importKey RSA-PSS jwk private with verify": async () => subtle.importKey("jwk", await subtle.exportKey("jwk", (await pss()).privateKey), RSA("RSA-PSS"), true, ["verify"]),
  "generateKey HMAC with no usages": async () => subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, true, []),
  "generateKey AES-GCM with sign": async () => subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["sign"]),
  "generateKey ECDSA with deriveBits": async () => subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify", "deriveBits"]),
  "generateKey ECDSA with verify only": async () => subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]),
  "generateKey ECDH with sign": async () => subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["sign"]),
  "generateKey Ed25519 with encrypt": async () => subtle.generateKey({ name: "Ed25519" }, true, ["sign", "encrypt"]),
  "generateKey X25519 with no usages": async () => subtle.generateKey({ name: "X25519" }, true, []),
  "deriveKey into AES-GCM with sign": async () => subtle.deriveKey(HKDF, await kdf("HKDF", ["deriveKey"]), { name: "AES-GCM", length: 256 }, true, ["sign"]),
  "deriveKey into HMAC with no usages": async () => subtle.deriveKey(PBKDF2, await kdf("PBKDF2", ["deriveKey"]), { name: "HMAC", hash: "SHA-256" }, true, []),
  "unwrapKey into HMAC with encrypt": async () => {
    const w = await aes("AES-GCM", ["wrapKey", "unwrapKey"]);
    const wrapped = await subtle.wrapKey("raw", await hmac(["sign"]), w, GCM);
    return subtle.unwrapKey("raw", wrapped, w, GCM, { name: "HMAC", hash: "SHA-256" }, true, ["encrypt"]);
  },

  // --- each operation with the usage it needs still works -------------------
  "hmac round trip": async () => {
    const sig = await subtle.sign("HMAC", await hmac(["sign"]), MSG);
    return { sig: hex(sig), ok: await subtle.verify("HMAC", await hmac(["verify"]), sig, MSG) };
  },
  "hmac SHA-512 with both usages": async () => {
    const k = await hmac(["sign", "verify"], "SHA-512");
    const sig = await subtle.sign({ name: "HMAC" }, k, MSG);
    return { sig: hex(sig), ok: await subtle.verify("HMAC", k, sig, MSG) };
  },
  "algorithm names match case-insensitively": async () => hex(await subtle.sign({ name: "hmac" }, await hmac(["sign"]), MSG)),
  "aes-gcm round trip": async () => {
    const ct = await subtle.encrypt({ ...GCM, additionalData: bytes(5) }, await aes("AES-GCM", ["encrypt"]), MSG);
    const pt = await subtle.decrypt({ ...GCM, additionalData: bytes(5) }, await aes("AES-GCM", ["decrypt"]), ct);
    return { ct: hex(ct), ok: eq(pt, MSG) };
  },
  "aes-cbc round trip": async () => {
    const ct = await subtle.encrypt(CBC, await aes("AES-CBC", ["encrypt"]), MSG);
    const pt = await subtle.decrypt(CBC, await aes("AES-CBC", ["decrypt"]), ct);
    return { ct: hex(ct), ok: eq(pt, MSG) };
  },
  "aes-ctr round trip": async () => {
    const k = await aes("AES-CTR", ["encrypt", "decrypt"]);
    const ct = await subtle.encrypt(CTR, k, MSG);
    return { ct: hex(ct), ok: eq(await subtle.decrypt(CTR, k, ct), MSG) };
  },
  "aes-128-gcm generated key round trip": async () => {
    const k = await subtle.generateKey({ name: "AES-GCM", length: 128 }, true, ["encrypt", "decrypt"]);
    return { usages: k.usages, ok: eq(await subtle.decrypt(GCM, k, await subtle.encrypt(GCM, k, MSG)), MSG) };
  },
  "hkdf deriveBits": async () => hex(await subtle.deriveBits(HKDF, await kdf("HKDF", ["deriveBits"]), 256)),
  "hkdf deriveKey into AES-GCM": async () => {
    const k = await subtle.deriveKey(HKDF, await kdf("HKDF", ["deriveKey"]), { name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
    return { alg: k.algorithm, usages: k.usages, raw: hex(await subtle.exportKey("raw", k)), ct: hex(await subtle.encrypt(GCM, k, MSG)) };
  },
  "pbkdf2 deriveBits": async () => hex(await subtle.deriveBits(PBKDF2, await kdf("PBKDF2", ["deriveBits"]), 256)),
  "pbkdf2 deriveKey into HMAC": async () => {
    const k = await subtle.deriveKey(PBKDF2, await kdf("PBKDF2", ["deriveKey"]), { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
    return { type: k.type, usages: k.usages, sig: hex(await subtle.sign("HMAC", k, MSG)) };
  },
  "ecdsa round trip": async () => {
    const { publicKey, privateKey } = await ecdsa();
    const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, MSG);
    return { pub: publicKey.usages, priv: privateKey.usages, ok: await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, sig, MSG) };
  },
  "ecdsa public key re-imported for verify": async () => {
    const { publicKey, privateKey } = await ecdsa();
    const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, MSG);
    const raw = await subtle.exportKey("spki", publicKey);
    const pub = await subtle.importKey("spki", raw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, sig, MSG);
  },
  "ecdh deriveBits both ways": async () => {
    const a = await ecdh(1), b = await ecdh(2);
    const ab = await subtle.deriveBits({ name: "ECDH", public: b.publicKey }, a.privateKey, 256);
    const ba = await subtle.deriveBits({ name: "ECDH", public: a.publicKey }, b.privateKey, 256);
    return { pub: a.publicKey.usages, priv: a.privateKey.usages, ok: eq(ab, ba), len: ab.byteLength };
  },
  "ecdh deriveKey both ways": async () => {
    const a = await ecdh(1), b = await ecdh(2);
    const alg = { name: "AES-GCM", length: 256 };
    const ka = await subtle.deriveKey({ name: "ECDH", public: b.publicKey }, a.privateKey, alg, true, ["encrypt"]);
    const kb = await subtle.deriveKey({ name: "ECDH", public: a.publicKey }, b.privateKey, alg, true, ["decrypt"]);
    return eq(await subtle.decrypt(GCM, kb, await subtle.encrypt(GCM, ka, MSG)), MSG);
  },
  "ecdh peer imported with no usages": async () => {
    const a = await ecdh(1), b = await ecdh(2);
    const pub = await subtle.importKey("spki", await subtle.exportKey("spki", b.publicKey), { name: "ECDH", namedCurve: "P-256" }, true, []);
    return eq(await subtle.deriveBits({ name: "ECDH", public: pub }, a.privateKey, 256),
      await subtle.deriveBits({ name: "ECDH", public: a.publicKey }, b.privateKey, 256));
  },
  "ed25519 round trip": async () => {
    const { publicKey, privateKey } = await ed();
    const sig = await subtle.sign("Ed25519", privateKey, MSG);
    return { pub: publicKey.usages, priv: privateKey.usages, ok: await subtle.verify({ name: "Ed25519" }, publicKey, sig, MSG) };
  },
  "x25519 deriveBits both ways": async () => {
    const a = await x25519(1), b = await x25519(2);
    const ab = await subtle.deriveBits({ name: "X25519", public: b.publicKey }, a.privateKey, 256);
    const ba = await subtle.deriveBits({ name: "X25519", public: a.publicKey }, b.privateKey, 256);
    return { pub: a.publicKey.usages, priv: a.privateKey.usages, ok: eq(ab, ba) };
  },
  "rsassa round trip": async () => {
    const { publicKey, privateKey } = await pkcs1();
    const sig = await subtle.sign("RSASSA-PKCS1-v1_5", privateKey, MSG);
    return { pub: publicKey.usages, priv: privateKey.usages, ok: await subtle.verify("RSASSA-PKCS1-v1_5", publicKey, sig, MSG) };
  },
  "rsa-pss round trip": async () => {
    const { publicKey, privateKey } = await pss();
    const sig = await subtle.sign({ name: "RSA-PSS", saltLength: 32 }, privateKey, MSG);
    return await subtle.verify({ name: "RSA-PSS", saltLength: 32 }, publicKey, sig, MSG);
  },
  "rsa-oaep round trip and generated usages": async () => {
    const { publicKey, privateKey } = await oaep();
    const ct = await subtle.encrypt("RSA-OAEP", publicKey, MSG);
    return { pub: publicKey.usages, priv: privateKey.usages, ok: eq(await subtle.decrypt({ name: "RSA-OAEP" }, privateKey, ct), MSG) };
  },
  "aes-gcm wrapKey/unwrapKey": async () => {
    const w = await aes("AES-GCM", ["wrapKey"]), u = await aes("AES-GCM", ["unwrapKey"]);
    const wrapped = await subtle.wrapKey("raw", await hmac(["sign"]), w, GCM);
    const k = await subtle.unwrapKey("raw", wrapped, u, GCM, { name: "HMAC", hash: "SHA-256" }, true, ["sign"]);
    return { wrapped: hex(wrapped), usages: k.usages, sig: hex(await subtle.sign("HMAC", k, MSG)) };
  },
  "aes-cbc wrapKey/unwrapKey": async () => {
    const k = await aes("AES-CBC", ["wrapKey", "unwrapKey"]);
    const wrapped = await subtle.wrapKey("raw", await aes("AES-GCM", ["encrypt"]), k, CBC);
    const back = await subtle.unwrapKey("raw", wrapped, k, CBC, "AES-GCM", true, ["decrypt"]);
    return { wrapped: hex(wrapped), raw: hex(await subtle.exportKey("raw", back)) };
  },
  "rsa-oaep wrapKey/unwrapKey": async () => {
    const { publicKey, privateKey } = await oaep();
    const wrapped = await subtle.wrapKey("raw", await aes("AES-GCM", ["encrypt"]), publicKey, { name: "RSA-OAEP" });
    const back = await subtle.unwrapKey("raw", wrapped, privateKey, "RSA-OAEP", { name: "AES-GCM" }, true, ["encrypt"]);
    return hex(await subtle.exportKey("raw", back));
  },
  "rsa-pss verify with another saltLength": async () => {
    const { publicKey, privateKey } = await pss();
    const sig = await subtle.sign({ name: "RSA-PSS", saltLength: 32 }, privateKey, MSG);
    return { same: await subtle.verify({ name: "RSA-PSS", saltLength: 32 }, publicKey, sig, MSG),
      other: await subtle.verify({ name: "RSA-PSS", saltLength: 0 }, publicKey, sig, MSG) };
  },
  "rsa-pss sign without saltLength": async () => subtle.sign("RSA-PSS", (await pss()).privateKey, MSG),
  "rsa-pss verify without saltLength": async () => subtle.verify("RSA-PSS", (await pss()).publicKey, new Uint8Array(256), MSG),
  "NODE-ED25519 key used as Ed25519": async () => {
    const { publicKey, privateKey } = await pair("node-ed", { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, ["sign", "verify"]);
    const sig = await subtle.sign({ name: "NODE-ED25519" }, privateKey, MSG);
    return { alg: privateKey.algorithm.name, ok: await subtle.verify("Ed25519", publicKey, sig, MSG) };
  },
  "an algorithm mutated on a key copy does not reach the key": async () => {
    const k = await hmac(["sign"]);
    const before = hex(await subtle.sign("HMAC", k, MSG));
    try { k.algorithm.hash.name = "SHA-1"; } catch {}
    try { k.usages.push("verify"); } catch {}
    return { same: before === hex(await subtle.sign("HMAC", k, MSG)), hash: k.algorithm.hash.name, usages: k.usages };
  },
  "public keys may have no usages": async () => {
    const k = await subtle.importKey("spki", await subtle.exportKey("spki", (await ecdsa()).publicKey), { name: "ECDSA", namedCurve: "P-256" }, true, []);
    return { type: k.type, usages: k.usages };
  },
  "a key reports the usages it was made with": async () => (await hmac(["verify"])).usages,
};

export default {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname !== "/cases") return new Response("unknown", { status: 404 });
    const only = url.searchParams.get("only");
    const out = {};
    for (const [name, fn] of Object.entries(cases)) {
      if (only && name !== only) continue;
      try {
        const v = await fn();
        out[name] = { ok: true, v: v instanceof ArrayBuffer ? hex(v) : (v instanceof CryptoKey ? { type: v.type, usages: v.usages } : v) };
      } catch (e) {
        out[name] = { ok: false, name: e?.name, message: e?.message };
      }
    }
    return Response.json(out);
  },
};
