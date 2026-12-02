// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Adapted from Cello (github.com/ryuzcorp/cello) commit 703b088,
// crates/cello/tests/crypto_key_isolation_conformance.rs, Copyright Ryuz Corp,
// Apache-2.0: the same assertions as a node:test over the same fixture
// (fixtures/cello-crypto, Cello's workerd-diff crypto corpus).
//
// A CryptoKey's usages, algorithm, extractability and material live only in
// internal slots: the material is not reachable from guest code, guest
// `new CryptoKey()` throws, an object that merely inherits from
// CryptoKey.prototype is not a key, the properties are frozen copies read
// through non-configurable accessors, and a key does not structured-clone
// (DataCloneError, as on workerd). With WORKERD set, /isolation and
// /usages (key usages each algorithm accepts on import and generate) also run
// on workerd and must answer the same.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request } from "./lib.mjs";
import { WORKERD, bootWorkerd } from "./workerd.mjs";

const json = async (node, p) => {
  const r = await request(node.port, { path: p });
  assert.equal(r.status, 200, `GET ${p}: ${r.body.toString().slice(0, 2000)}`);
  return JSON.parse(r.body.toString());
};
const error = (v) => [v?.name ?? "<missing>", v?.message ?? "<missing>"];

let node;
before(async () => { node = await boot("cello-crypto"); });
after(async () => { await node?.stop(); });

test("CryptoKey state lives in internal slots", async () => {
  const isolation = await json(node, "/isolation");
  assert.equal(isolation.materialType, "undefined", "key material is reachable from guest code");
  assert.deepEqual(isolation.ownNames, ["algorithm", "extractable", "type", "usages"]);
  assert.equal(isolation.constructor.ok, false, "guest `new CryptoKey()` returned a key");
  assert.deepEqual(error(isolation.constructor.error), ["TypeError", "Illegal constructor"]);
  for (const [probe, method] of [["forgedSign", "sign"], ["forgedWrap", "wrapKey"]]) {
    assert.equal(isolation[probe].ok, false, probe);
    assert.deepEqual(error(isolation[probe].error),
      ["TypeError", `Failed to execute '${method}' on 'SubtleCrypto': parameter 2 is not of type 'CryptoKey'.`], probe);
  }
  assert.deepEqual(error(isolation.exportNonExtractable.error),
    ["InvalidAccessError", "Attempt to export non-extractable HMAC key."]);
  assert.deepEqual(error(isolation.verifyOnlySign.error),
    ["InvalidAccessError", "Requested key usage \"sign\" does not match any usage listed in this CryptoKey."]);
});

test("key properties are frozen copies, keys keep their slots, and a key does not clone", async () => {
  const strict = await json(node, "/isolation-strict");
  assert.equal(strict.mutation.same, true, "mutating key.algorithm changed the HMAC hash");
  assert.equal(strict.mutation.reported, "SHA-256", "the key reported the mutated hash");
  assert.equal(strict.mutateThrew, true, "the algorithm copy is not frozen");
  assert.equal(strict.pushThrew, true, "the usages copy is not frozen");
  assert.deepEqual(strict.usernameAfterPush, ["sign"], "usages changed");
  assert.equal(strict.algorithmFrozen, true);
  assert.equal(strict.usagesFrozen, true);
  assert.deepEqual(strict.descriptor, { accessor: true, enumerable: true, configurable: false });
  assert.equal(strict.clone.ok, false, "a CryptoKey cloned");
  assert.deepEqual(error(strict.clone.error),
    ["DataCloneError", "Could not serialize object of type \"CryptoKey\". This type does not support serialization."]);
});

// celld has no AES-KW, so the fixture's AES-KW rows (import and generate)
// are left out of the comparison; every other algorithm's row must match.
const withoutAesKw = (usages) => {
  const out = structuredClone(usages);
  for (const part of Object.values(out)) if (part && typeof part === "object") delete part["AES-KW"];
  return out;
};

test("workerd parity: /isolation and /usages", { skip: !WORKERD && "set WORKERD to a workerd binary" }, async () => {
  const wd = await bootWorkerd("cello-crypto", { readyPath: "/" });
  try {
    assert.deepEqual(await json(node, "/isolation"), await json(wd, "/isolation"));
    const [mine, theirs] = [withoutAesKw(await json(node, "/usages")), withoutAesKw(await json(wd, "/usages"))];
    for (const [part, rows] of Object.entries(theirs)) {
      for (const [alg, row] of Object.entries(rows ?? {})) assert.deepEqual(mine[part]?.[alg], row, `/usages ${part} ${alg}`);
    }
    assert.deepEqual(mine, theirs);
  } finally { await wd.stop(); }
});
