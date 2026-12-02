// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Web Crypto robustness (fork patch: Web Crypto robustness). A Worker that
// replaces or wraps built-ins (JSON, WeakMap and Array methods, typed-array
// accessors, Object.prototype getters, the Boolean global,
// crypto.getRandomValues, SubtleCrypto methods) sees no key bytes through
// them, gains no usage or extractability, and keeps working; RSA-PSS
// saltLength, out-of-range lengths and RSA-OAEP failures answer as workerd
// does and never take the process down; structuredClone() of a CryptoKey
// throws DataCloneError; SubtleCrypto methods check their receiver; and
// node:crypto key objects keep a key non-extractable. The expected answers
// are workerd's (fixtures/crypto-robust/workerd.json, recorded on workerd
// 2026-10-23); with WORKERD set, the fixture also runs on workerd.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const expected = JSON.parse(fs.readFileSync(path.join(here, "fixtures/crypto-robust/workerd.json"), "utf8"));

const json = async (node, p) => {
  const r = await request(node.port, { path: p });
  assert.equal(r.status, 200, `GET ${p}: ${r.body.toString().slice(0, 2000)}`);
  return JSON.parse(r.body.toString());
};

// RSA-OAEP decryption failures: workerd appends its library's reason to some;
// celld answers the same error without it.
const NAME_ONLY = new Set(["oaepShortCiphertext", "oaepLongCiphertext"]);
const comparable = (route, answers) => {
  if (route !== "limits") return answers;
  const out = {};
  for (const [name, value] of Object.entries(answers)) {
    out[name] = NAME_ONLY.has(name) ? { ok: value.ok, name: value.name } : value;
  }
  return out;
};

let celld;
before(async () => { celld = await boot("crypto-robust"); });
after(async () => { await celld?.stop(); });

const PROBES = [
  "json-stringify", "json-parse", "weakmap-get", "array-includes", "array-iteration",
  "typed-array-accessors", "prototype-getters", "global-boolean", "random-values", "subtle-methods",
];

for (const name of PROBES) {
  test(`with ${name} replaced, key bytes stay hidden, keys keep their limits, and crypto keeps working`, async () => {
    const got = await json(celld, `/probe?name=${name}`);
    assert.deepEqual(got, { keyBytesSeen: false, keyWidened: false, normal: true });
  });
}

for (const route of ["pss", "limits", "clone", "invocation", "keyobject"]) {
  test(`/${route} answers as workerd does`, async () => {
    const got = await json(celld, `/${route}`);
    assert.deepEqual(comparable(route, got), comparable(route, expected[route]));
    assert.equal(celld.exited, null, celld.log().slice(-1500));
  });
}

test("key properties are non-configurable accessors over the slots", async () => {
  const got = await json(celld, "/key-properties");
  assert.deepEqual(got.descriptor, { accessor: true, enumerable: true, configurable: false });
  assert.equal(got.redefine.ok, false);
  assert.equal(got.redefine.name, "TypeError");
  assert.equal(got.extractableAfter.ok, false);
  assert.deepEqual(got.exportAfter, {
    ok: false, name: "InvalidAccessError", message: "Attempt to export non-extractable HMAC key.",
  });
});

test("workerd parity", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const node = await bootWorkerd("crypto-robust");
  try {
    for (const name of PROBES) {
      assert.deepEqual(await json(node, `/probe?name=${name}`), await json(celld, `/probe?name=${name}`), name);
    }
    for (const route of ["pss", "limits", "clone", "invocation", "keyobject"]) {
      const live = await json(node, `/${route}`);
      assert.deepEqual(comparable(route, await json(celld, `/${route}`)), comparable(route, live), route);
      assert.deepEqual(live, expected[route], `workerd's /${route} answers changed; re-record fixtures/crypto-robust/workerd.json`);
    }
  } finally { await node.stop(); }
});
