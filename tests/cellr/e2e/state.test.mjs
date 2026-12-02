// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// `celld dev --state DIR` / CELLD_DEV_STATE keep the local state outside the
// project (denoland/celld#302). The default PROJECT/.celld/dev is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, request, freePort, CELLD } from "./lib.mjs";

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `cellr-e2e-${p}-`));
const hit = async (port) => Number((await request(port, { path: "/a" })).body.toString());

test("--state keeps the store outside the project and a restart resumes from it", async () => {
  const state = path.join(tmp("state"), "elsewhere");
  let node = await boot("counter", { args: ["--state", state], keep: true });
  const dir = node.dir;
  try {
    assert.equal(await hit(node.port), 1);
    assert.equal(await hit(node.port), 2);
    await node.stop();
    assert.ok(fs.existsSync(path.join(state, "objects.sqlite3")), "the store is in the --state directory");
    assert.ok(fs.existsSync(path.join(state, ".celld-dev-state")), "an explicit state directory carries the marker");
    assert.ok(!fs.existsSync(path.join(dir, ".celld")), "nothing is written under the project");
    node = await boot("counter", { args: ["--state", state], dir, keep: true });
    assert.equal(await hit(node.port), 3, "the counter resumes from the explicit state");
  } finally {
    await node.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.dirname(state), { recursive: true, force: true });
  }
});

test("CELLD_DEV_STATE names the same directory, and --state wins over it", async () => {
  const root = tmp("state-env");
  const viaEnv = path.join(root, "env");
  const viaFlag = path.join(root, "flag");
  let node = await boot("counter", { env: { CELLD_DEV_STATE: viaEnv } });
  try {
    await hit(node.port);
    await node.stop();
    assert.ok(fs.existsSync(path.join(viaEnv, "objects.sqlite3")));
    node = await boot("counter", { env: { CELLD_DEV_STATE: viaEnv }, args: ["--state", viaFlag] });
    await hit(node.port);
    await node.stop();
    assert.ok(fs.existsSync(path.join(viaFlag, "objects.sqlite3")));
  } finally {
    await node.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the default state is PROJECT/.celld/dev and gets no marker file", async () => {
  const node = await boot("counter", { keep: true });
  try {
    await hit(node.port);
    await node.stop();
    const dev = path.join(node.dir, ".celld/dev");
    assert.ok(fs.existsSync(path.join(dev, "objects.sqlite3")));
    assert.ok(!fs.existsSync(path.join(dev, ".celld-dev-state")), "the default directory is exactly what celld 0.6.3 made");
  } finally {
    fs.rmSync(node.dir, { recursive: true, force: true });
  }
});

test("--clean over an explicit state removes only what celld created", async () => {
  const project = tmp("state-clean");
  for (const f of ["wrangler.json", "worker.js"]) fs.copyFileSync(new URL(`./fixtures/counter/${f}`, import.meta.url), path.join(project, f));
  const foreign = tmp("state-foreign");
  fs.writeFileSync(path.join(foreign, "precious.txt"), "keep\n");
  try {
    // A foreign, non-empty directory is neither adopted nor cleaned.
    for (const extra of [[], ["--clean"]]) {
      const run = spawnSync(CELLD, ["dev", path.join(project, "wrangler.json"), "--port", String(await freePort()), "--no-watch", "--state", foreign, ...extra], { encoding: "utf8", timeout: 120_000, env: { ...process.env, CELLD_TTL_MS: "60000" } });
      assert.notEqual(run.status, 0, `celld ${extra} should refuse a foreign directory:\n${run.stdout}${run.stderr}`);
      assert.match(`${run.stdout}${run.stderr}`, /refusing to (adopt|discard)/);
      assert.equal(fs.readFileSync(path.join(foreign, "precious.txt"), "utf8"), "keep\n");
      assert.ok(!fs.existsSync(path.join(foreign, ".celld-dev-state")), "no marker is planted in a foreign directory");
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(foreign, { recursive: true, force: true });
  }
});

const devRun = async (project, args) => spawnSync(CELLD, ["dev", path.join(project, "wrangler.json"), "--port", String(await freePort()), "--no-watch", ...args],
  { encoding: "utf8", timeout: 120_000, env: { ...process.env, CELLD_TTL_MS: "60000" } });
const counterProject = (name) => {
  const project = tmp(name);
  for (const f of ["wrangler.json", "worker.js"]) fs.copyFileSync(new URL(`./fixtures/counter/${f}`, import.meta.url), path.join(project, f));
  return project;
};

test("a file only named objects.sqlite3 does not make a foreign directory adoptable or cleanable", async () => {
  const project = counterProject("state-touch");
  const foreign = tmp("state-touched");
  fs.writeFileSync(path.join(foreign, "precious.txt"), "keep\n");
  fs.writeFileSync(path.join(foreign, "objects.sqlite3"), "");   // touch
  try {
    for (const extra of [[], ["--clean"]]) {
      const run = await devRun(project, ["--state", foreign, ...extra]);
      assert.notEqual(run.status, 0, `celld ${extra} should refuse:\n${run.stdout}${run.stderr}`);
      assert.match(`${run.stdout}${run.stderr}`, /refusing to (adopt|discard)/);
      assert.doesNotMatch(`${run.stdout}${run.stderr}`, /discarded the existing/);
      assert.equal(fs.readFileSync(path.join(foreign, "precious.txt"), "utf8"), "keep\n");
      assert.ok(!fs.existsSync(path.join(foreign, ".celld-dev-state")), "no marker is planted");
    }
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(foreign, { recursive: true, force: true });
  }
});

test("--clean refuses a symlinked state directory and keeps the data behind it", async () => {
  const project = counterProject("state-link");
  const root = tmp("state-link-root");
  const target = path.join(root, "target");
  const link = path.join(root, "link");
  let node;
  try {
    node = await boot("counter", { args: ["--state", target], dir: project, keep: true });
    assert.equal(await hit(node.port), 1);
    await node.stop();
    fs.symlinkSync(target, link);
    const run = await devRun(project, ["--state", link, "--clean"]);
    assert.notEqual(run.status, 0, `--clean through a link should refuse:\n${run.stdout}${run.stderr}`);
    assert.match(`${run.stdout}${run.stderr}`, /symbolic link/);
    assert.doesNotMatch(`${run.stdout}${run.stderr}`, /discarded the existing/);
    assert.ok(fs.lstatSync(link).isSymbolicLink(), "the link is kept");
    // The state behind the link is intact: a run through the link resumes it.
    node = await boot("counter", { args: ["--state", link], dir: project, keep: true });
    assert.equal(await hit(node.port), 2);
  } finally {
    await node?.stop();
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
