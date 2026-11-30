import { expect, test } from "bun:test";
import { subscribeSlackDesktop } from "../src/slack-desktop.js";
import { openStore, handle, listChats, setChatEnabled, chatKey } from "../src/store.js";

test("Slack desktop gates conversations and routes a participant's request back to its original scope", async () => {
  const db = openStore(":memory:", "codex");
  const workspace = { id: "test-space", label: "Zo Test" };
  let watch, closed = false;
  const sent = [], runs = [], health = [];
  let disposition = "confirmed";
  const provider = {
    qualify: async () => ({ status: "ready" }),
    subscribe: async options => { watch = options; return { terminated: new Promise(() => {}) }; },
    close: async () => { closed = true; },
    reply: async (scope, text) => { sent.push({ scope, text }); return { disposition }; },
  };
  const sub = await subscribeSlackDesktop(provider, workspace, db,
    event => handle(db, event, async (...args) => { runs.push(args); return "MyCloud"; }),
    state => health.push(state));
  const observe = (id, scope, extra = {}) => watch.onObservation({
    ownerParticipated: true, origin: "live", messageId: id, scope,
    message: { conversation: "C123", ts: String(Date.now() / 1000), text: "@zo hello" },
    ...extra,
  });
  try {
    expect(watch.tags()).toEqual(["@zo"]);
    expect(watch.isRequest("hello")).toBe(false);
    expect(watch.isRequest("Zo Tags · @zo\n@zo hello")).toBe(false);
    expect(watch.isRequest("@zo hello")).toBe(true);
    await observe("discovery", { id: "one" });
    const [chat] = listChats(db);
    expect(chat.enabled).toBe(0);
    expect(chat.id).not.toBe(chatKey("slack-desktop", "other-space", "C123"));
    expect(runs).toBeEmpty();
    setChatEnabled(db, chat.id, true);
    const scope = { id: "two", token: "scope-for-this-thread" };
    await observe("m2", scope);
    await observe("m2", scope);
    await observe("other", scope, { ownerParticipated: false });
    expect(runs).toEqual([["codex", "@zo hello"]]);
    expect(sent).toEqual([{ scope, text: "Zo Tags · @zo\nMyCloud" }]);
    disposition = "ambiguous";
    await expect(observe("m3", scope)).rejects.toThrow("ambiguous");
    await observe("m3", scope);
    expect(sent).toHaveLength(2);
    watch.onHealth({state:"connected"});
    watch.onRecovery({status:"degraded"});
    expect(health).toEqual(["connected"]);
  } finally { await sub.close(); db.close(); }
  expect(closed).toBe(true);
});
