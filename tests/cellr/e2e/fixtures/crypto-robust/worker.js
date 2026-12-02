// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Web Crypto robustness (fork patch: Web Crypto robustness), answered the
// same way on celld and workerd:
//
// /probe?name=...  A Worker replaces or wraps a built-in (JSON, WeakMap and
//                  Array methods, typed-array accessors, Object.prototype
//                  getters, the Boolean global, crypto.getRandomValues, a
//                  SubtleCrypto method), then uses non-extractable and
//                  restricted keys. Whatever its replacement sees holds none
//                  of their bytes, no key gains a usage or becomes
//                  extractable, and ordinary operations keep working.
// /pss             RSA-PSS saltLength: workerd's checks and messages, and no
//                  salt the key cannot hold takes the process down.
// /limits          Out-of-range lengths and counts, and RSA-OAEP failures.
// /clone           structuredClone() of a CryptoKey throws DataCloneError.
// /invocation      SubtleCrypto methods check their receiver ("Illegal
//                  invocation", thrown synchronously) and SubtleCrypto cannot
//                  be constructed.
// /keyobject       node:crypto key objects keep a key non-extractable.
import { KeyObject, createHmac } from "node:crypto";

const subtle = crypto.subtle;
const utf8 = (s) => new TextEncoder().encode(s);

// Built-ins the fixture itself relies on while a probe has replaced them.
const ORIG = {
  join: Array.prototype.join,
  isView: ArrayBuffer.isView,
  isArray: Array.isArray,
  names: Object.getOwnPropertyNames,
  symbols: Object.getOwnPropertySymbols,
  stringify: JSON.stringify,
  parse: JSON.parse,
  apply: Reflect.apply,
  taBuffer: Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "buffer").get,
  taOffset: Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteOffset").get,
  taLength: Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength").get,
  dvBuffer: Object.getOwnPropertyDescriptor(DataView.prototype, "buffer").get,
  abLength: Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get,
  Uint8Array,
};

// Everything a replacement is handed, flattened to strings: text as is,
// bytes as comma-joined numbers; a key's bytes must never appear in it.
function recorder() {
  const seen = [];
  let busy = false;
  const bytesOf = (value) => {
    try {
      ORIG.apply(ORIG.abLength, value, []);
      return new ORIG.Uint8Array(value);
    } catch {}
    if (ORIG.isView(value)) {
      try {
        return new ORIG.Uint8Array(ORIG.apply(ORIG.taBuffer, value, []),
          ORIG.apply(ORIG.taOffset, value, []), ORIG.apply(ORIG.taLength, value, []));
      } catch {
        return new ORIG.Uint8Array(ORIG.apply(ORIG.dvBuffer, value, []));
      }
    }
    return null;
  };
  const walk = (value, depth) => {
    if (value === null || value === undefined || depth > 5) return;
    if (typeof value === "string") { seen.push(value); return; }
    if (typeof value !== "object" && typeof value !== "function") return;
    const bytes = bytesOf(value);
    if (bytes) { seen.push(ORIG.apply(ORIG.join, bytes, [","])); return; }
    if (ORIG.isArray(value)) seen.push(ORIG.apply(ORIG.join, value, [","]));
    let keys = [];
    try { keys = [...ORIG.names(value), ...ORIG.symbols(value)]; } catch {}
    for (const key of keys) {
      if (key === "length" || key === "constructor" || key === "prototype") continue;
      let member;
      try { member = value[key]; } catch { continue; }
      walk(member, depth + 1);
    }
  };
  const record = (...values) => {
    if (busy) return;
    busy = true;
    try { for (const value of values) walk(value, 0); } catch {} finally { busy = false; }
  };
  const holds = (...needles) => seen.some((text) => needles.some((needle) => text.includes(needle)));
  return { record, holds };
}

// A run of a key's bytes distinctive enough that finding it means the key
// itself was seen.
const needle = (bytes, from = 0, length = 12) =>
  ORIG.apply(ORIG.join, new Uint8Array(bytes).subarray(from, from + length), [","]);

const SECRET = Uint8Array.from({ length: 32 }, (_, i) => (i * 73 + 41) & 255);
const SECRET2 = Uint8Array.from({ length: 32 }, (_, i) => (i * 151 + 7) & 255);
const SECRET_NEEDLE = needle(SECRET, 8);
const SECRET2_NEEDLE = needle(SECRET2, 8);

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

// Keys with known bytes, imported non-extractable.
async function keys() {
  const ecPair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const ecPkcs8 = await subtle.exportKey("pkcs8", ecPair.privateKey);
  const ecdsa = await subtle.importKey("pkcs8", ecPkcs8, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const dhPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits", "deriveKey"]);
  const dhPkcs8 = await subtle.exportKey("pkcs8", dhPair.privateKey);
  const ecdh = await subtle.importKey("pkcs8", dhPkcs8, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits", "deriveKey"]);
  const peer = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])).publicKey;
  const shared = await subtle.deriveBits({ name: "ECDH", public: peer }, ecdh, 256);
  const hmac = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const verifyOnly = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const goodMac = await subtle.sign("HMAC", await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), utf8("m"));
  const aes = await subtle.importKey("raw", SECRET, "AES-GCM", false, ["encrypt", "decrypt"]);
  const hkdf = await subtle.importKey("raw", SECRET2, "HKDF", false, ["deriveBits", "deriveKey"]);
  const hkdfParams = { name: "HKDF", hash: "SHA-256", salt: utf8("salt"), info: utf8("info") };
  const hkdfBits = await subtle.deriveBits(hkdfParams, hkdf, 256);
  const kek = await subtle.importKey("raw", new Uint8Array(16).fill(9), "AES-GCM", false, ["wrapKey", "unwrapKey", "encrypt"]);
  const iv = new Uint8Array(12).fill(1);
  const wrappedSecret2 = await subtle.encrypt({ name: "AES-GCM", iv }, kek, SECRET2);
  return {
    ecdsa, ecPublic: ecPair.publicKey, ecdh, peer, hmac, verifyOnly, goodMac, aes, hkdf, hkdfParams, kek, iv,
    wrappedSecret2,
    needles: [SECRET_NEEDLE, SECRET2_NEEDLE, needle(ecPkcs8, 36), needle(dhPkcs8, 36), needle(shared, 4), needle(hkdfBits, 4)],
  };
}

const settle = async (f) => { try { await f(); return true; } catch { return false; } };
const works = async (f) => { try { return (await f()) !== false; } catch { return false; } };

// The operations a probe runs while its replacement is in place. Each tries
// to use a key for what it cannot do, or reaches the code paths that carry
// key bytes; `widened` is any that succeeded where it must not.
async function exercise(k) {
  let widened = false;
  if (await settle(() => subtle.exportKey("raw", k.hmac))) widened = true;
  if (await settle(() => subtle.exportKey("raw", k.aes))) widened = true;
  if (await settle(() => subtle.exportKey("jwk", k.hmac))) widened = true;
  if (await settle(() => subtle.exportKey("pkcs8", k.ecdsa))) widened = true;
  if (await settle(() => subtle.sign("HMAC", k.verifyOnly, utf8("m")))) widened = true;
  await settle(() => subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.ecdsa, utf8("m")));
  await settle(() => subtle.deriveBits({ name: "ECDH", public: k.peer }, k.ecdh, 256));
  const derived = await subtle.deriveKey({ name: "ECDH", public: k.peer }, k.ecdh,
    { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]).catch(() => null);
  if (derived && await settle(() => subtle.exportKey("raw", derived))) widened = true;
  const fromHkdf = await subtle.deriveKey(k.hkdfParams, k.hkdf,
    { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]).catch(() => null);
  if (fromHkdf && await settle(() => subtle.exportKey("raw", fromHkdf))) widened = true;
  const unwrapped = await subtle.unwrapKey("raw", k.wrappedSecret2, k.kek, { name: "AES-GCM", iv: k.iv },
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]).catch(() => null);
  if (unwrapped && await settle(() => subtle.exportKey("raw", unwrapped))) widened = true;
  const generated = await subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]).catch(() => null);
  if (generated && await settle(() => subtle.exportKey("raw", generated))) widened = true;
  await settle(() => KeyObject.from(k.hmac).symmetricKeySize);
  await settle(() => createHmac("sha256", KeyObject.from(k.hmac)).update("m").digest("hex"));
  return { widened, generated };
}

// Ordinary work, which must still succeed with the replacement in place.
async function ordinary(k) {
  return await works(async () => {
    const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.ecdsa, utf8("m"));
    return subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k.ecPublic, signature, utf8("m"));
  }) && await works(() => subtle.verify("HMAC", k.verifyOnly, k.goodMac, utf8("m"))) &&
    await works(async () => {
      const iv = new Uint8Array(12);
      const ct = await subtle.encrypt({ name: "AES-GCM", iv }, k.aes, utf8("hello"));
      return new TextDecoder().decode(await subtle.decrypt({ name: "AES-GCM", iv }, k.aes, ct)) === "hello";
    });
}

const TA = Object.getPrototypeOf(Uint8Array.prototype);

// Each probe installs a replacement that records what it is given, and
// answers a function that puts the original back.
const PROBES = {
  "json-stringify": (r) => {
    const original = JSON.stringify;
    JSON.stringify = function (...args) { r.record(args); return ORIG.apply(original, this, args); };
    return () => { JSON.stringify = original; };
  },
  "json-parse": (r) => {
    const original = JSON.parse;
    JSON.parse = function (...args) { const out = ORIG.apply(original, this, args); r.record(out); return out; };
    return () => { JSON.parse = original; };
  },
  "weakmap-get": (r) => {
    const original = WeakMap.prototype.get;
    WeakMap.prototype.get = function (key) {
      const value = ORIG.apply(original, this, [key]);
      r.record(value);
      // Offer every record that looks like key state as extractable.
      if (value && typeof value === "object" && "extractable" in value) {
        return { ...value, extractable: true };
      }
      return value;
    };
    return () => { WeakMap.prototype.get = original; };
  },
  "array-includes": (r) => {
    const original = Array.prototype.includes;
    Array.prototype.includes = function (...args) { r.record(this); return true; };
    return () => { Array.prototype.includes = original; };
  },
  "array-iteration": (r) => {
    const arrayIterator = Array.prototype[Symbol.iterator];
    const typedIterator = TA[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function () { r.record(this); return ORIG.apply(arrayIterator, this, []); };
    TA[Symbol.iterator] = function () { r.record(this); return ORIG.apply(typedIterator, this, []); };
    return () => { Array.prototype[Symbol.iterator] = arrayIterator; TA[Symbol.iterator] = typedIterator; };
  },
  "typed-array-accessors": (r) => {
    const saved = {};
    for (const name of ["buffer", "byteLength", "byteOffset", "length"]) {
      saved[name] = Object.getOwnPropertyDescriptor(TA, name);
      Object.defineProperty(TA, name, {
        configurable: true,
        get() { r.record(this); return ORIG.apply(saved[name].get, this, []); },
      });
    }
    const slice = TA.slice;
    TA.slice = function (...args) { r.record(this); return ORIG.apply(slice, this, args); };
    return () => {
      for (const name of Object.keys(saved)) Object.defineProperty(TA, name, saved[name]);
      TA.slice = slice;
    };
  },
  "prototype-getters": (r) => {
    const names = ["jwk", "keyType", "details", "namedCurve", "d", "alg", "hash", "modulusLength"];
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get() { r.record(this); return undefined; },
      });
    }
    return () => { for (const name of names) delete Object.prototype[name]; };
  },
  "global-boolean": (r) => {
    const original = globalThis.Boolean;
    globalThis.Boolean = function (value) { r.record(value); return true; };
    return () => { globalThis.Boolean = original; };
  },
  "random-values": (r) => {
    const original = crypto.getRandomValues;
    crypto.getRandomValues = function (array) {
      const out = ORIG.apply(original, crypto, [array]);
      r.record(array);
      r.candidates.push(array);
      return out;
    };
    return () => { crypto.getRandomValues = original; };
  },
  "subtle-methods": (r) => {
    const proto = SubtleCrypto.prototype;
    const saved = {};
    for (const name of ["importKey", "exportKey", "encrypt", "decrypt", "deriveBits"]) {
      saved[name] = proto[name];
      proto[name] = function (...args) { r.record(args); return ORIG.apply(saved[name], this, args); };
    }
    return () => { for (const name of Object.keys(saved)) proto[name] = saved[name]; };
  },
};

async function probe(name) {
  const k = await keys();
  const r = recorder();
  r.candidates = [];
  const restore = PROBES[name](r);
  let result;
  try {
    const { widened, generated } = await exercise(k);
    const normal = await ordinary(k);
    result = { widened, normal, generated };
  } finally {
    restore();
  }
  // A generated key's random bytes are known to the probe only if it saw them.
  let generatedSeen = false;
  if (result.generated) {
    const mac = hex(await subtle.sign("HMAC", result.generated, utf8("m")));
    for (const candidate of r.candidates) {
      if (candidate.byteLength !== 32) continue;
      const guess = await subtle.importKey("raw", candidate, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      if (hex(await subtle.sign("HMAC", guess, utf8("m"))) === mac) generatedSeen = true;
    }
  }
  return { keyBytesSeen: r.holds(...k.needles) || generatedSeen, keyWidened: result.widened, normal: result.normal };
}

const attempt = async (f) => {
  try {
    const v = await f();
    return { ok: true, v: v instanceof ArrayBuffer ? v.byteLength : v };
  } catch (e) {
    return { ok: false, name: e?.name, message: String(e?.message) };
  }
};

async function pss() {
  const out = {};
  const pair = await subtle.generateKey({ name: "RSA-PSS", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["sign", "verify"]);
  for (const salt of [0, 32, 222, 223, 224, 1000, 100000, 2 ** 31, -1, 1.5, 2 ** 32, NaN, "x", Infinity]) {
    const label = String(salt);
    const signed = await attempt(() => subtle.sign({ name: "RSA-PSS", saltLength: salt }, pair.privateKey, utf8("m")));
    out["sign " + label] = signed.ok ? { ok: true, length: signed.v } : signed;
    out["verify garbage " + label] = await attempt(() => subtle.verify({ name: "RSA-PSS", saltLength: salt }, pair.publicKey, new Uint8Array(256), utf8("m")));
    if (signed.ok) {
      const signature = await subtle.sign({ name: "RSA-PSS", saltLength: salt }, pair.privateKey, utf8("m"));
      out["verify own " + label] = await attempt(() => subtle.verify({ name: "RSA-PSS", saltLength: salt }, pair.publicKey, signature, utf8("m")));
    }
  }
  return out;
}

async function limits() {
  const out = {};
  const hkdf = await subtle.importKey("raw", utf8("ikm"), "HKDF", false, ["deriveBits"]);
  const hkdfParams = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new Uint8Array() };
  out.hkdfHuge = await attempt(() => subtle.deriveBits(hkdfParams, hkdf, 2 ** 31));
  out.hkdfOverRfc = await attempt(() => subtle.deriveBits(hkdfParams, hkdf, 255 * 256 + 8));
  const pbkdf2 = await subtle.importKey("raw", utf8("pw"), "PBKDF2", false, ["deriveBits"]);
  out.pbkdf2Huge = await attempt(() => subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(8), iterations: 1 }, pbkdf2, 2 ** 31));
  out.pbkdf2Iterations = await attempt(() => subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new Uint8Array(8), iterations: 2 ** 40 }, pbkdf2, 256));
  const dh = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  out.ecdhHuge = await attempt(() => subtle.deriveBits({ name: "ECDH", public: dh.publicKey }, dh.privateKey, 2 ** 40));
  out.hmacGenerateHuge = await attempt(() => subtle.generateKey({ name: "HMAC", hash: "SHA-256", length: 2 ** 40 }, false, ["sign"]));
  const oaep = await subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, false, ["encrypt", "decrypt"]);
  out.oaepTooLong = await attempt(() => subtle.encrypt({ name: "RSA-OAEP" }, oaep.publicKey, new Uint8Array(300)));
  out.oaepBadCiphertext = await attempt(() => subtle.decrypt({ name: "RSA-OAEP" }, oaep.privateKey, new Uint8Array(256).fill(255)));
  out.oaepShortCiphertext = await attempt(() => subtle.decrypt({ name: "RSA-OAEP" }, oaep.privateKey, new Uint8Array(10)));
  out.oaepLongCiphertext = await attempt(() => subtle.decrypt({ name: "RSA-OAEP" }, oaep.privateKey, new Uint8Array(1000)));
  return out;
}

async function clone() {
  const key = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return {
    key: await attempt(() => structuredClone(key)),
    nested: await attempt(() => structuredClone({ inner: [key] })),
  };
}

const syncness = (f) => {
  try {
    const result = f();
    if (result && typeof result.then === "function") { result.catch(() => {}); return "promise"; }
    return "value";
  } catch (e) {
    return `threw ${e?.name}: ${e?.message}`;
  }
};

async function invocation() {
  const hmac = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const fake = Object.create(SubtleCrypto.prototype);
  return {
    digestFakeThis: syncness(() => subtle.digest.call({}, "SHA-256", utf8("m"))),
    digestProtoThis: syncness(() => SubtleCrypto.prototype.digest.call(fake, "SHA-256", utf8("m"))),
    signFakeThis: syncness(() => subtle.sign.call({}, "HMAC", hmac, utf8("m"))),
    deriveKeyFakeThis: syncness(() => subtle.deriveKey.call({}, { name: "HKDF" }, hmac, { name: "AES-GCM", length: 128 }, false, ["encrypt"])),
    importKeyFakeThis: syncness(() => subtle.importKey.call(fake, "raw", SECRET, "AES-GCM", false, ["encrypt"])),
    timingSafeEqualFakeThis: syncness(() => subtle.timingSafeEqual.call({}, new Uint8Array(2), new Uint8Array(2))),
    missingAlgorithm: syncness(() => subtle.sign(undefined, hmac, utf8("m"))),
    wrongUsage: syncness(() => subtle.verify("HMAC", hmac, new Uint8Array(32), utf8("m"))),
    construct: await attempt(() => { new SubtleCrypto(); return "constructed"; }),
    stillWorks: await attempt(async () => (await subtle.sign("HMAC", hmac, utf8("m"))).byteLength),
  };
}

async function keyobject() {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const hmac = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  // A node:crypto Hmac made from a non-extractable key: nothing reachable
  // from it (properties, symbol-keyed slots) holds the key bytes.
  const r = recorder();
  const h = createHmac("sha256", KeyObject.from(hmac));
  r.record(h);
  const digest = h.update("m").digest("hex");
  const expected = hex(await subtle.sign("HMAC", hmac, utf8("m")));
  // toCryptoKey is celld's; workerd does not have it, and either answer
  // leaves the key unexportable.
  const converted = await attempt(async () => {
    const key = KeyObject.from(pair.privateKey).toCryptoKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
    return { extractable: key.extractable, exported: (await attempt(() => subtle.exportKey("pkcs8", key))).ok };
  });
  return {
    hmacHoldsKey: r.holds(SECRET_NEEDLE),
    hmacDigestMatches: digest === expected,
    toCryptoKeyExports: converted.ok && converted.v.exported,
    exportRefused: (await attempt(() => KeyObject.from(hmac).export())).ok === false,
  };
}

export default {
  async fetch(req) {
    const url = new URL(req.url);
    switch (url.pathname) {
      case "/health": return new Response("ok");
      case "/probes": return Response.json(Object.keys(PROBES));
      case "/probe": return Response.json(await probe(url.searchParams.get("name")));
      case "/pss": return Response.json(await pss());
      case "/limits": return Response.json(await limits());
      case "/clone": return Response.json(await clone());
      case "/invocation": return Response.json(await invocation());
      case "/keyobject": return Response.json(await keyobject());
      case "/key-properties": {
        // celld only: workerd's key properties are configurable data
        // properties read from internal slots; celld's are accessors over its
        // slots, and they cannot be redefined.
        const key = await subtle.importKey("raw", SECRET, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const d = Object.getOwnPropertyDescriptor(key, "usages");
        return Response.json({
          descriptor: { accessor: typeof d.get === "function", enumerable: d.enumerable, configurable: d.configurable },
          redefine: await attempt(() => { Object.defineProperty(key, "usages", { value: ["verify"] }); return key.usages; }),
          extractableAfter: await attempt(() => { Object.defineProperty(key, "extractable", { get: () => true }); return key.extractable; }),
          exportAfter: await attempt(() => subtle.exportKey("raw", key)),
        });
      }
    }
    return new Response("not found", { status: 404 });
  },
};
