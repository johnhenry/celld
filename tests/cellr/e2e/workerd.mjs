// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Boots a fixture on workerd for parity tests. Set WORKERD to a workerd
// binary (e.g. node_modules/@cloudflare/workerd-linux-64/bin/workerd);
// without it the parity tests skip.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, request, sleep } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const WORKERD = process.env.WORKERD || "";

// `replace` fills __KEY__ placeholders as lib.mjs boot() does; `network`
// lets the Worker fetch() loopback and private addresses (workerd allows only
// public ones by default).
export async function bootWorkerd(name, { readyPath = "/health", replace = {}, network = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cellr-workerd-${name}-`));
  const src = path.join(here, "fixtures", name);
  for (const f of fs.readdirSync(src)) {
    let text = fs.readFileSync(path.join(src, f), "utf8");
    for (const [k, v] of Object.entries(replace)) text = text.replaceAll(`__${k}__`, String(v));
    fs.writeFileSync(path.join(dir, f), text);
  }
  const wrangler = JSON.parse(fs.readFileSync(path.join(dir, "wrangler.json"), "utf8"));
  const port = await freePort();
  // Translate wrangler's Durable Object bindings + migrations into workerd
  // config, so a DO fixture (storage, DO RPC) runs on workerd too; a stateless
  // fixture has no `durable_objects` and these stay empty.
  const dos = wrangler.durable_objects?.bindings ?? [];
  const sqliteClasses = new Set((wrangler.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? []));
  const doNamespaces = dos.map((b) => `(className = "${b.class_name}", uniqueKey = "${b.class_name}"${sqliteClasses.has(b.class_name) ? ", enableSql = true" : ""})`);
  const doBindings = dos.map((b) => `(name = "${b.name}", durableObjectNamespace = "${b.class_name}")`);
  const doConfig = dos.length ? `
    durableObjectNamespaces = [${doNamespaces.join(", ")}],
    durableObjectStorage = (inMemory = void),
    bindings = [${doBindings.join(", ")}],` : "";
  fs.writeFileSync(path.join(dir, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    modules = [(name = "${wrangler.main}", esModule = embed "${wrangler.main}")],
    compatibilityDate = "${wrangler.compatibility_date}",
    compatibilityFlags = ${JSON.stringify(wrangler.compatibility_flags ?? [])},${network ? `
    globalOutbound = "net",` : ""}${doConfig}
  ))${network ? `, (name = "net", network = (allow = ["public", "private", "local"]))` : ""}],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
`);
  const log = fs.openSync(path.join(dir, "workerd.log"), "a");
  const child = spawn(WORKERD, ["serve", path.join(dir, "config.capnp")], { cwd: dir, stdio: ["ignore", log, log] });
  const node = { dir, port, child, exited: null, log: () => fs.readFileSync(path.join(dir, "workerd.log"), "utf8") };
  child.on("exit", (code, signal) => { node.exited = { code, signal }; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (node.exited) throw new Error(`workerd exited during boot ${JSON.stringify(node.exited)}:\n${node.log().slice(-2000)}`);
    if (Date.now() > deadline) throw new Error("workerd did not become ready");
    try { const r = await request(port, { path: readyPath }); if (r.status === 200) break; } catch {}
    await sleep(200);
  }
  node.stop = async () => {
    if (!node.exited) { child.kill("SIGTERM"); for (let i = 0; i < 50 && !node.exited; i++) await sleep(100); if (!node.exited) child.kill("SIGKILL"); }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return node;
}
