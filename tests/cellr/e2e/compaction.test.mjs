// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// `celld dev` deletes a Durable Object's L0 segments once compaction has merged
// them into L1 (denoland/celld#303). celld 0.6.3 kept every one of them, so the
// store grew by one object per committed write.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { boot, request, sleep } from "./lib.mjs";

const countLevels = (dir) => {
  const db = new DatabaseSync(path.join(dir, ".celld/dev/objects.sqlite3"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT key FROM objects WHERE key LIKE 'cells/%/ltx/e%'").all().map((r) => r.key);
    const level = (n) => rows.filter((k) => k.includes(`/${String(n).padStart(4, "0")}/`)).length;
    return { total: rows.length, l0: level(0), l1: level(1) };
  } finally { db.close(); }
};

const hit = async (port, p = "/a") => Number((await request(port, { path: p })).body.toString());

test("compaction trims merged L0 segments and the cell restores from the trimmed chain", async () => {
  const env = { CELLD_LTX_COMPACTION_MIN_TXIDS: "10" };
  const WRITES = 120;
  let node = await boot("counter", { env, keep: true });
  const dir = node.dir;
  try {
    for (let i = 1; i <= WRITES; i++) assert.equal(await hit(node.port), i);
    // Compaction runs in the background; wait for it to merge and trim.
    let seen;
    for (let i = 0; i < 120; i++) {
      seen = countLevels(dir);
      if (seen.l1 > 0 && seen.l0 < 40) break;
      await sleep(500);
    }
    assert.ok(seen.l1 > 0, `no L1 object was written: ${JSON.stringify(seen)}`);
    assert.ok(seen.l0 < 40, `L0 segments were not trimmed after ${WRITES} writes: ${JSON.stringify(seen)}`);

    // The counter survives a restart with the local cell database discarded, so
    // the cell must come back from L1 plus the remaining L0 tail.
    await node.stop();
    const runtime = path.join(dir, ".celld/dev/runtime");
    for (const entry of fs.existsSync(runtime) ? fs.readdirSync(runtime) : []) fs.rmSync(path.join(runtime, entry), { recursive: true, force: true });
    node = await boot("counter", { env, dir, keep: true });
    assert.equal(await hit(node.port), WRITES + 1, "the counter did not resume after the restart");
  } finally {
    await node.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
