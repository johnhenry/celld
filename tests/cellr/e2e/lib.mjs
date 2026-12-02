// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// A tiny black-box harness: copy a fixture, boot `celld dev` on it, talk HTTP.
// Run with `CELLD=/path/to/celld node --test tests/cellr/e2e/*.test.mjs` (the
// directory form fails on Node 24; needs esbuild on PATH, e.g.
// `nix shell nixpkgs#esbuild nixpkgs#nodejs`).
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CELLD = process.env.CELLD || "celld";
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// GET/POST/HEAD with the raw response head kept (status, headers as sent).
export function request(port, { method = "GET", path: p = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: res.complete }));
      res.on("error", reject);
      res.on("aborted", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), complete: false }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// Copy fixtures/<name> into a fresh dir, replacing __KEY__ placeholders, and boot celld dev.
// `args` are extra `celld dev` arguments; `dir` reuses a project directory from an
// earlier boot (restart tests); `keep` leaves the directory in place on stop.
export async function boot(name, { env = {}, replace = {}, args = [], dir: reuse, keep = false } = {}) {
  const dir = reuse ?? fs.mkdtempSync(path.join(os.tmpdir(), `cellr-e2e-${name}-`));
  const src = path.join(here, "fixtures", name);
  for (const f of reuse ? [] : fs.readdirSync(src)) {
    let text = fs.readFileSync(path.join(src, f), "utf8");
    for (const [k, v] of Object.entries(replace)) text = text.replaceAll(`__${k}__`, String(v));
    fs.writeFileSync(path.join(dir, f), text);
  }
  const port = await freePort();
  const log = fs.openSync(path.join(dir, "celld.log"), "a");
  const child = spawn(CELLD, ["dev", path.join(dir, "wrangler.json"), "--port", String(port), "--no-watch", "--logs", ...args], {
    cwd: dir, env: { ...process.env, CELLD_TTL_MS: "60000", ...env }, stdio: ["ignore", log, log],
  });
  const node = { dir, port, child, exited: null, log: () => fs.readFileSync(path.join(dir, "celld.log"), "utf8") };
  child.on("exit", (code, signal) => { node.exited = { code, signal }; });
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (node.exited) throw new Error(`celld exited during boot ${JSON.stringify(node.exited)}:\n${node.log().slice(-2000)}`);
    if (Date.now() > deadline) throw new Error("celld did not become ready");
    try { const r = await request(port, { path: "/health" }); if (r.status === 200) break; } catch {}
    await sleep(300);
  }
  node.stop = async () => {
    if (!node.exited) { child.kill("SIGTERM"); for (let i = 0; i < 50 && !node.exited; i++) await sleep(100); if (!node.exited) child.kill("SIGKILL"); }
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  };
  return node;
}
