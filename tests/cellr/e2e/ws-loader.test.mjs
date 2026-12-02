// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// A 101 WebSocket response from a loaded (Worker Loader) Worker keeps its
// webSocket across the loader fetch (denoland/celld#305): the caller can hand it
// to its own client or accept it and relay, the socket keeps the loaded Worker
// resident while it is open, and nothing is left behind after it closes.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request, sleep } from "./lib.mjs";

let node;
before(async () => { node = await boot("ws-loader", { env: { CELLD_IDLE_EVICT_S: "2" } }); });
after(async () => { await node?.stop(); });

// Open a socket, send each message in turn and collect one reply per message;
// resolves with { open, replies, close } when the socket has closed (or after `hold`).
function session(path, messages, { closeAfter = true, hold = 0 } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${node.port}${path}`);
    const out = { opened: false, replies: [], close: null, error: false };
    const t = setTimeout(() => { out.timeout = true; try { ws.close(); } catch {} resolve(out); }, 15000);
    const next = () => { if (messages.length) ws.send(messages.shift()); else if (closeAfter) ws.close(1000, "done"); };
    ws.onopen = () => { out.opened = true; setTimeout(next, hold); };
    ws.onmessage = (e) => { out.replies.push(e.data); next(); };
    ws.onerror = () => { out.error = true; };
    ws.onclose = (e) => { clearTimeout(t); out.close = { code: e.code, reason: e.reason }; resolve(out); };
  });
}

// The loaded-socket counters celld logs when a socket opens and when it is released.
const counts = () => {
  const log = node.log();
  const opened = (log.match(/state="?opened"?/g) || []).length;
  const releasedLines = log.split("\n").filter((l) => /loaded_websocket/.test(l) && /state="?released"?/.test(l));
  const last = releasedLines.at(-1) || "";
  return { opened, released: releasedLines.length, stashed: +(last.match(/stashed=(\d+)/)?.[1] ?? -1) };
};
const settled = async () => {
  for (let i = 0; i < 60; i++) { const c = counts(); if (c.opened === c.released) return c; await sleep(250); }
  return counts();
};

for (const path of ["/direct", "/do", "/loaded", "/loaded-do", "/loaded-relay"]) {
  test(`${path} echoes`, async () => {
    const r = await session(path, ["hi", "again"]);
    assert.deepEqual(r.replies, ["echo:hi", "echo:again"], JSON.stringify(r));
  });
}

test("a loaded Worker's close reaches the client with its code and reason, directly and through a relay", async () => {
  for (const path of ["/loaded", "/loaded-relay"]) {
    const r = await session(path, ["hi", "close"], { closeAfter: false });
    assert.deepEqual(r.replies, ["echo:hi"], path);
    assert.equal(r.close?.code, 4001, `${path}: ${JSON.stringify(r)}`);
    assert.equal(r.close?.reason, "bye", path);
  }
});

test("a client close ends the loaded socket and releases it", async () => {
  await settled();
  const before = counts();
  const r = await session("/loaded", ["hi"]);
  assert.deepEqual(r.replies, ["echo:hi"]);
  const after = await settled();
  assert.equal(after.opened, before.opened + 1);
  assert.equal(after.released, after.opened, "the loaded socket is released after the client closes");
  assert.equal(after.stashed, 0);
});

test("the loaded socket keeps its Worker resident past the idle-evict time and the loader's own release", async () => {
  // CELLD_IDLE_EVICT_S=2, and the parent disposes of the loader stub at once.
  for (const path of ["/loaded-dispose", "/loaded-relay-dispose"]) {
    const r = await session(path, ["one", "two"], { hold: 6000 });
    assert.deepEqual(r.replies, ["echo:one", "echo:two"], `${path}: ${JSON.stringify(r)}`);
  }
  const c = await settled();
  assert.equal(c.opened, c.released, "everything is released once the sockets have closed");
});

test("a loaded Worker that throws in a message handler does not take the node down, and its socket is released", async () => {
  await settled();
  const ws = new WebSocket(`ws://127.0.0.1:${node.port}/loaded`);
  const closed = new Promise((resolve) => { ws.onclose = () => resolve(true); });
  await new Promise((resolve) => { ws.onopen = () => { ws.send("boom"); setTimeout(resolve, 1000); }; });
  ws.close(1000, "done");
  await Promise.race([closed, sleep(5000)]);
  assert.equal(node.exited, null, node.log().slice(-1500));
  const ok = await session("/loaded", ["hi"]);
  assert.deepEqual(ok.replies, ["echo:hi"]);
  const after = await settled();
  assert.equal(after.released, after.opened);
});

test("a loaded Worker that accepts and then throws gives the caller an error and leaves nothing behind", async () => {
  await settled();
  const before = counts();
  const res = await request(node.port, { path: "/loaded-throws", headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } });
  assert.ok(res.status >= 500, `answered ${res.status}: ${res.body}`);
  const after = await settled();
  assert.equal(after.opened, before.opened, "no socket was handed out");
  assert.equal(node.exited, null);
});

test("many sockets at once: all echo, and the stash and the registry are empty afterwards", async () => {
  await settled();
  const before = counts();
  const N = 24;
  const runs = await Promise.all(Array.from({ length: N }, (_, i) => session(i % 2 ? "/loaded" : "/loaded-relay", [`m${i}`, `n${i}`])));
  runs.forEach((r, i) => assert.deepEqual(r.replies, [`echo:m${i}`, `echo:n${i}`], `socket ${i}: ${JSON.stringify(r)}`));
  const after = await settled();
  assert.equal(after.opened - before.opened, N);
  assert.equal(after.released, after.opened, "every socket is released");
  assert.equal(after.stashed, 0, "nothing is left in the stash");
});
