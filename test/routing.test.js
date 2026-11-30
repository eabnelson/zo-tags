import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openStore,
  administerRequest,
  setMeta,
  snapshot,
  handle,
  matchTag,
  setChatEnabled,
} from "../src/store.js";
import { agentTurn, listAgents, client } from "../src/zo.js";
import { mcpBridge } from "../src/runtime.js";

function fixture() {
  const db = openStore(":memory:", "codex"),
    calls = [],
    replies = [];
  setMeta(db, "runtimes", ["codex", "claude"]);
  setMeta(db, "channelSetup", { iMessage: true, Slack: true, WhatsApp: true });
  setMeta(db, "agents", [{ id: "res_A", name: "Editor" }]);
  const edit = (req) =>
    administerRequest(db, { ...req, revision: snapshot(db).revision });
  const event = (over = {}) => ({
    channel: "iMessage",
    id: "chat",
    label: "Friends",
    message: crypto.randomUUID(),
    text: "@zo hello",
    time: Date.now(),
    reply: async (v) => replies.push(v),
    ...over,
  });
  const run = async (...args) => {
    calls.push(args);
    return "done";
  };
  return { db, calls, replies, edit, event, run };
}
test("enabling a chat enables every participant and dispatches once per message", async () => {
  const { db, calls, replies, edit, event, run } = fixture();
  await handle(db, event(), run);
  expect(calls).toHaveLength(0);
  setChatEnabled(db, "chat", true);
  const peer = event({ sender: "anyone" });
  await Promise.all([handle(db, peer, run), handle(db, peer, run)]);
  await handle(db, event({ sender: "another participant" }), run);
  expect(calls).toEqual([
    ["codex", "@zo hello"],
    ["codex", "@zo hello"],
  ]);
  expect(replies).toHaveLength(2);
  await handle(db, event({ text: replies[0] }), run);
  await handle(db, event({ time: Date.now() - 120000 }), run);
  expect(calls).toHaveLength(2);
});
test("routing edits and chat revocation take effect before the next reply", async () => {
  const { db, edit, event, run, replies, calls } = fixture();
  await handle(db, event(), run);
  setChatEnabled(db, "chat", true);
  edit({
    op: "save",
    originalName: "zo",
    name: "zo",
    route: "agent:res_A",
    channels: ["iMessage"],
  });
  await handle(db, event(), run);
  expect(calls[0][0]).toBe("agent:res_A");
  await handle(db, event(), async () => {
    setChatEnabled(db, "chat", false);
    return "withdrawn";
  });
  expect(replies).toHaveLength(1);
  expect(() =>
    edit({ op: "save", name: "bad", route: "agent:res_wrong" }),
  ).toThrow();
  expect(() =>
    administerRequest(db, { op: "remove", name: "zo", revision: 0 }),
  ).toThrow();
  edit({ op: "remove", name: "zo" });
  expect(matchTag(db, "@zo", "iMessage")).toBeUndefined();
});
test("tag matching handles punctuation, case and word boundaries", () => {
  const { db } = fixture();
  for (const t of ["@ZO", "hey (@zo), help", "please @zo!"])
    expect(matchTag(db, t, "iMessage")?.name).toBe("zo");
  for (const t of [
    "abc@zo.example",
    "@zo-more",
    "@zoo",
    "@@zo",
    "@zo_word",
    "ü@zo",
  ])
    expect(matchTag(db, t, "iMessage")).toBeUndefined();
});
test("tag edits, renames and removals apply per channel in enabled chats", async () => {
  const { db, edit, event, run, replies } = fixture();
  setMeta(db, "slackWorkspaces", [{ id: "example", label: "Example" }]);
  await handle(db, event(), run);
  setChatEnabled(db, "chat", true);
  const save = {
    op: "save",
    name: "review",
    route: "agent:res_A",
    channels: ["Slack:example"],
  };
  edit(save);
  expect(() => edit(save)).toThrow("already exists");
  expect(() => edit({ ...save, originalName: "zo" })).toThrow("already exists");
  expect(() =>
    edit({ ...save, name: "other", channels: ["unknown"] }),
  ).toThrow();
  expect(matchTag(db, "@review then @zo", "iMessage")?.name).toBe("zo");
  edit({
    ...save,
    originalName: "review",
    name: "draft",
    channels: ["iMessage"],
  });
  expect(matchTag(db, "@review", "Slack")).toBeUndefined();
  await handle(db, event({ text: "@draft hello" }), async () => {
    edit({ ...save, originalName: "draft", name: "draft", channels: [] });
    return "withdrawn";
  });
  expect(replies).toHaveLength(0);
  expect(matchTag(db, "@draft", "iMessage")).toBeUndefined();
  expect(snapshot(db)).not.toHaveProperty("chats");
  edit({ op: "remove", name: "draft" });
  expect(snapshot(db).tags.map((t) => t.name)).toEqual(["zo"]);
});
test("channel cards distinguish setup from live health and count assigned tags", () => {
  const { db } = fixture();
  setMeta(db, "slackWorkspaces", [{ id: "example", label: "Example" }]);
  setMeta(db, "channels", { WhatsApp: "connected", Slack: "reconnecting" });
  setMeta(db, "channelSetup", { WhatsApp: true, Slack: true });
  setMeta(db, "heartbeat", Date.now());
  expect(snapshot(db).channels).toEqual([
    { name: "iMessage", configured: false, online: false, tagCount: 1 },
    { name: "Slack", configured: true, online: false, tagCount: 1 },
    { name: "WhatsApp", configured: true, online: true, tagCount: 1 },
  ]);
  setMeta(db, "heartbeat", Date.now() - 90001);
  expect(snapshot(db).channels.every((c) => !c.online)).toBe(true);
});
test("an old bot connection cannot enable Slack or accept tag assignments", () => {
  const { db, edit } = fixture();
  setMeta(db, "slack", { app: "legacy", bot: "legacy" });
  setMeta(db, "heartbeat", Date.now());
  setMeta(db, "channels", { Slack: "listening" });
  expect(snapshot(db).channels.find(ch => ch.name === "Slack"))
    .toMatchObject({ configured: false, online: false });
  expect(() => edit({ op: "save", name: "pilot", route: "codex", channels: ["Slack"] }))
    .toThrow("set up");
});
test("tag saves require current channel setup, even for previously assigned channels", () => {
  const { db, edit } = fixture();
  const save = { op: "save", name: "pilot", route: "codex", channels: ["iMessage"] };
  setMeta(db, "channelSetup", { iMessage: true, Slack: false, WhatsApp: false });
  setMeta(db, "channels", { iMessage: "reconnecting", WhatsApp: "connected" });
  const before = snapshot(db);
  expect(() => edit({ ...save, channels: ["iMessage", "WhatsApp"] })).toThrow("set up");
  expect(() => edit({ ...save, name: "zo", originalName: "zo", channels: ["Slack"] })).toThrow("set up");
  expect(snapshot(db)).toEqual(before);
  edit(save);
  const revision = snapshot(db).revision;
  setMeta(db, "channelSetup", { iMessage: false });
  expect(() => administerRequest(db, { ...save, originalName: "pilot", revision })).toThrow("set up");
  edit({ ...save, originalName: "pilot", channels: [] });
  expect(snapshot(db).tags.find(tag => tag.name === "pilot").channels).toEqual([]);
});
test("upgrading preserves old routes, disabled chats and a removed default tag", () => {
  const dir = mkdtempSync(join(tmpdir(), "zo-tags-upgrade-"));
  const path = join(dir, "settings.db");
  try {
    const old = new Database(path);
    old.exec(`CREATE TABLE tags(name TEXT PRIMARY KEY, route TEXT NOT NULL);
      INSERT INTO tags VALUES ('pilot','claude');
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta VALUES ('initialized','1');
      CREATE TABLE chats(id TEXT PRIMARY KEY,channel TEXT,label TEXT,enabled INTEGER,since INTEGER);
      INSERT INTO chats VALUES ('demo','Slack','Private',0,0)`);
    old.close();
    for (let i = 0; i < 2; i++) {
      const upgraded = openStore(path, "codex");
      expect(snapshot(upgraded).tags).toEqual([
        {
          name: "pilot",
          route: "claude",
          channels: ["iMessage", "Slack", "WhatsApp"],
        },
      ]);
      expect(upgraded.query("SELECT enabled FROM chats").get().enabled).toBe(0);
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("agent routes poll the accepted message and deliver only reply text", async () => {
  const calls = [];
  const api = {
    async call(action, input, query) {
      calls.push({ action, input, query });
      if (action === "zo.agent.send")
        return { message_id: "msg", session_id: "session" };
      if (action === "zo.message.get")
        return { delivery: { outcome: "completed" } };
      return {
        items: [
          { kind: "turn_ended", updates: [] },
          {
            kind: "response",
            updates: [
              {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "private" },
              },
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Hello" },
              },
            ],
          },
        ],
      };
    },
  };
  expect(await agentTurn(api, "res_A", "hello")).toBe("Hello");
  expect(calls[2]).toEqual({
    action: "zo.agent_session.history",
    input: { session_id: "session" },
    query: { limit: 50 },
  });
  expect(calls.filter((c) => c.action === "zo.agent.send")).toHaveLength(1);
});
test("the picker includes all visible agents across catalog pages", async () => {
  const api = {
    call: async (a, i, q) => ({
      agents: [{ id: q.cursor || "A", display_name: "Agent" }],
      next_cursor: q.cursor ? null : "B",
    }),
  };
  expect((await listAgents(api, "wsp_test")).map((a) => a.id)).toEqual([
    "A",
    "B",
  ]);
});
test("MCP binds to one workspace and rejects browser requests", async () => {
  const requests = [];
  const api = {
    post: async (...args) => {
      requests.push(args);
      return Response.json({
        result: { structuredContent: { result: { id: "wsp_test" } } },
      });
    },
  };
  const bridge = mcpBridge(api, "wsp_test");
  try {
    const msg = JSON.stringify({
      method: "tools/call",
      params: { name: "zo--workspace--get" },
    });
    expect(
      (
        await fetch(bridge.url, {
          method: "POST",
          headers: { Origin: "https://example.org" },
          body: msg,
        })
      ).status,
    ).toBe(403);
    const res = await fetch(bridge.url, { method: "POST", body: msg });
    expect(res.ok).toBe(true);
    expect(bridge.verified()).toBe(true);
    expect(requests[0][0]).toBe("mcp?catalog=scoped&workspace_id=wsp_test");
  } finally {
    bridge.close();
  }
});
test("a different connector identity fails closed", async () => {
  const api = client(
    { workspace_id: "first", api_origin: "https://example.org" },
    async () => ({ workspace_id: "second", api_origin: "https://example.org" }),
  );
  await expect(api.call("zo.workspace.get", {})).rejects.toThrow(
    "Workspace connection changed",
  );
});

test("Slack workspace assignments isolate matching, counts and replies after an edit", async () => {
  const db = openStore(":memory:", "claude");
  try {
    const a = "a".repeat(32), b = "b".repeat(32);
    setMeta(db, "slackWorkspaces", [{id:a, label:"Studio"}, {id:b, label:"Test"}]);
    setMeta(db, "runtimes", ["claude"]);
    setMeta(db, "heartbeat", Date.now());
    setMeta(db, "slackWorkspaceHealth", {[a]:"connected", [b]:"reconnecting"});
    expect(matchTag(db, "@zo hello", "Slack", b)?.name).toBe("zo");
    const edit = ids => administerRequest(db, {op:"save", name:"zo", originalName:"zo",
      revision:snapshot(db).revision, route:"claude", channels:ids.map(id => "Slack:" + id)});
    edit([a]);
    expect(() => administerRequest(db, { op: "save", name: "wildcard", route: "claude",
      revision: snapshot(db).revision, channels: ["Slack"] })).toThrow("connected Slack workspace");
    expect(matchTag(db, "@zo", "Slack", b)).toBeUndefined();
    expect(matchTag(db, "@zo", "Slack")).toBeUndefined();
    expect(matchTag(db, "@zo", "Slack", a)?.name).toBe("zo");
    expect(() => edit(["unlinked"])).toThrow("connected Slack workspace");
    expect(snapshot(db).slackWorkspaces.map(w => [w.online,w.tagCount])).toEqual([[true,1],[false,0]]);
    const replies = [];
    const event = () => ({id:"chat",label:"Studio chat",channel:"Slack",workspaceId:a,
      message:crypto.randomUUID(),text:"@zo hi",time:Date.now(),reply:t=>replies.push(t)});
    await handle(db,event(),()=>{throw Error("disabled");});
    setChatEnabled(db,"chat",true);
    await handle(db,event(),async()=>{edit([b]);return "answer";});
    expect(replies).toBeEmpty();
    expect(snapshot(db).slackWorkspaces.map(w=>w.tagCount)).toEqual([0,1]);
    setMeta(db,"heartbeat",0);
    expect(snapshot(db).slackWorkspaces.every(w=>!w.online)).toBe(true);
  } finally { db.close(); }
});
