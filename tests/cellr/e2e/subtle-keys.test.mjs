// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Web Crypto key checks (fork patch: Web Crypto key checks): every keyed
// operation checks the key's algorithm and usages first, importKey,
// generateKey, deriveKey and unwrapKey refuse usages the key cannot have,
// and each operation still works with a key that allows it. The expected
// answers are workerd's (fixtures/subtle-keys/workerd.json, recorded on
// workerd 2026-10-23); with WORKERD set, the same fixture also runs on
// workerd and must answer the same.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const expected = JSON.parse(fs.readFileSync(path.join(here, "fixtures/subtle-keys/workerd.json"), "utf8"));

const cases = async (node) => {
  const r = await request(node.port, { path: "/cases" });
  assert.equal(r.status, 200, r.body.toString().slice(0, 2000));
  return JSON.parse(r.body.toString());
};

let celld;
before(async () => { celld = await boot("subtle-keys"); });
after(async () => { await celld?.stop(); });

test("celld answers every case as workerd does", async () => {
  const got = await cases(celld);
  assert.deepEqual(Object.keys(got).sort(), Object.keys(expected).sort());
  for (const name of Object.keys(expected)) {
    assert.deepEqual(got[name], expected[name], name);
  }
});

test("a key is refused for a usage it lacks and for another algorithm", async () => {
  const got = await cases(celld);
  const usage = (u) => ({ ok: false, name: "InvalidAccessError", message: `Requested key usage "${u}" does not match any usage listed in this CryptoKey.` });
  assert.deepEqual(got["hmac sign with a verify-only key"], usage("sign"));
  assert.deepEqual(got["aes-gcm encrypt with a decrypt-only key"], usage("encrypt"));
  assert.deepEqual(got["aes-gcm decrypt with an encrypt-only key"], usage("decrypt"));
  assert.deepEqual(got["hkdf deriveBits with a deriveKey-only key"], usage("deriveBits"));
  assert.deepEqual(got["hmac sign with an ECDSA private key"], {
    ok: false, name: "InvalidAccessError",
    message: "Requested algorithm \"HMAC\" does not match this CryptoKey's algorithm \"ECDSA\".",
  });
  assert.deepEqual(got["a key reports the usages it was made with"], { ok: true, v: ["verify"] });
});

test("workerd parity", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const node = await bootWorkerd("subtle-keys");
  try {
    const live = await cases(node);
    const got = await cases(celld);
    for (const name of Object.keys(live)) assert.deepEqual(got[name], live[name], name);
    assert.deepEqual(live, expected, "workerd's answers changed; re-record fixtures/subtle-keys/workerd.json");
  } finally { await node.stop(); }
});
