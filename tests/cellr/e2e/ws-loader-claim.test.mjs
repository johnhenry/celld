// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0. See FORK.md.
// Loaded WebSocket handoff bound to its caller (fork patch: loaded WebSocket
// handoff). A loaded Worker's 101 socket is parked for the request that made
// the loader fetch. Another request of the same Worker, and another loaded
// Worker, that name it with any handle guest code has -- a Response init
// member, a WebSocket constructor argument, a guest-set property, a bind on
// accept() -- with ids guessed from a fresh pair's `_id`, get nothing; the
// parked socket stays claimable by its own caller, and no property of that
// caller's response exposes the target. A Durable Object's socket, whose
// target a guest could spell from the object's id, is out of reach the same
// way.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot, request, sleep } from "./lib.mjs";

let node;
before(async () => {
  node = await boot("ws-loader-claim");
});
after(async () => { await node?.stop(); });

// Open a socket and send each message once the previous reply arrived (or,
// with `hold`, after a pause); resolves when it closes or after `timeout`.
function session(path, messages, { timeout = 10000, hold = 0 } = {}) {
  return new Promise((resolve) => {
    const out = { opened: false, replies: [], close: null };
    let ws;
    try { ws = new WebSocket(`ws://127.0.0.1:${node.port}${path}`); } catch { resolve(out); return; }
    const done = () => { clearTimeout(timer); try { ws.close(); } catch {} resolve(out); };
    const timer = setTimeout(done, timeout);
    const next = () => {
      if (messages.length) setTimeout(() => { try { ws.send(messages.shift()); } catch {} }, hold);
      else done();
    };
    ws.onopen = () => { out.opened = true; next(); };
    ws.onmessage = (e) => { out.replies.push(String(e.data)); next(); };
    ws.onerror = () => {};
    ws.onclose = (e) => { out.close = { code: e.code, reason: e.reason }; done(); };
  });
}

const UPGRADE_VECTORS = new Set(["init", "init-underscore", "property"]);

// One forged claim; answers what the caller got back from the socket.
async function forge(where, vector, id, claim = false) {
  const path = `/${where}?vector=${vector}&id=${id}${claim ? "&claim" : ""}`;
  if (UPGRADE_VECTORS.has(vector)) {
    const r = await session(path, ["hello?"], { timeout: 3000 });
    return r.replies;
  }
  const r = await request(node.port, { path });
  try { return JSON.parse(r.body.toString()).got ?? []; } catch { return [`status ${r.status}`]; }
}

before(async () => {
  // Warm the isolate and the loader, so the parked window below is all wait.
  await session("/owner", ["warm"]);
});

for (const where of ["same", "other"]) {
  for (const vector of ["init", "init-underscore", "property", "constructor", "accept-property"]) {
    test(`a ${vector} target forged by ${where === "same" ? "the same Worker" : "another Worker"} claims nothing, and the owner still gets its socket`, async () => {
      // The owner parks its socket and answers 9 s later.
      const owner = session("/owner?hold=9000", ["mine"], { timeout: 25000 });
      await sleep(600);
      // Socket ids come from one counter, which a fresh pair shows; the
      // parked socket's is just below it.
      const top = JSON.parse((await request(node.port, { path: "/peek" })).body.toString());
      const claimed = [];
      // Each id as a bare target and with a claim field naming it.
      for (let id = top - 1; id >= Math.max(1, top - 8); id--) {
        for (const claim of [false, true]) {
          const got = await forge(where, vector, id, claim);
          if (got.some((reply) => reply.startsWith("owned:"))) claimed.push({ id, claim, got });
        }
      }
      const mine = await owner;
      assert.deepEqual(claimed, [], "a forged target reached the parked socket");
      assert.deepEqual(mine.replies, ["owned:mine"], `the owner lost its socket: ${JSON.stringify(mine)}`);
      assert.equal(node.exited, null, node.log().slice(-1500));
    });
  }
}

for (const vector of ["init", "init-underscore", "property", "constructor", "accept-property"]) {
  test(`a ${vector} target forged for a Durable Object's socket claims nothing, and its client keeps it`, async () => {
    // The client's messages go out 5 s and 10 s after it connects, after
    // the attempts below.
    const owner = session("/room", ["a", "b"], { hold: 5000, timeout: 20000 });
    await sleep(800);
    const top = JSON.parse((await request(node.port, { path: "/peek" })).body.toString());
    const claimed = [];
    for (let id = top - 1; id >= Math.max(1, top - 8); id--) {
      const got = await forge("same-do", vector, id);
      if (got.some((reply) => reply.startsWith("room:"))) claimed.push({ id, got });
    }
    const mine = await owner;
    assert.deepEqual(claimed, [], "a forged target reached the Durable Object's socket");
    assert.deepEqual(mine.replies, ["room:a", "room:b"], `the client lost its socket: ${JSON.stringify(mine)}`);
  });
}

test("no property of the owner's response or its client end holds the join target", async () => {
  // /owner?check answers 500 when one does; otherwise it hands the socket on.
  const r = await session("/owner?check", ["check"]);
  assert.deepEqual(r.replies, ["owned:check"], JSON.stringify(r));
});
