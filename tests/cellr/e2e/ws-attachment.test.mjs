// Modified by John Henry (johnhenry/celld fork), 2026. Apache-2.0.
// serializeAttachment() of a value it refuses throws and leaves the previous attachment (johnhenry/celld#4). Before,
// deserializeAttachment() returned the refused value until the object hibernated.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { boot } from "./lib.mjs";

let node;
before(async () => { node = await boot("ws-attachment"); });
after(async () => { await node?.stop(); });

// Send each message in turn over one socket and collect the reply to each.
const talk = (messages) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://127.0.0.1:${node.port}/`);
  const replies = [];
  const t = setTimeout(() => { ws.close(); reject(new Error(`no reply to message ${replies.length + 1}`)); }, 15000);
  const next = () => {
    if (replies.length < messages.length) return ws.send(JSON.stringify(messages[replies.length]));
    clearTimeout(t); ws.close(); resolve(replies);
  };
  ws.onopen = next;
  ws.onmessage = (e) => { replies.push(JSON.parse(e.data)); next(); };
  ws.onerror = () => { clearTimeout(t); reject(new Error("socket error")); };
});

// celld throws a TypeError for a function; the name of that error is not what this test is about.
for (const [refuse, error] of [["key", "DataCloneError"], ["function", "TypeError"]]) {
  test(`a refused ${refuse} leaves the previous attachment`, async () => {
    const [good, refused, later, replaced] = await talk([{ attach: { user: "a" } }, { refuse }, {}, { attach: { user: "b" } }]);
    assert.deepEqual(good, { error: null, attached: { user: "a" } });
    assert.deepEqual(refused, { error, attached: { user: "a" } });
    assert.deepEqual(later, { error: null, attached: { user: "a" } });
    assert.deepEqual(replaced, { error: null, attached: { user: "b" } });
  });
}

test("a refused first value leaves the socket without an attachment", async () => {
  assert.deepEqual(await talk([{ refuse: "key" }]), [{ error: "DataCloneError", attached: null }]);
});
