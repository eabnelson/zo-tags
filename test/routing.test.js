import { expect, test } from "bun:test";
import {
  openStore,
  administerRequest,
  setMeta,
  snapshot,
  handle,
  matchTag,
} from "../src/store.js";
import { agentTurn, listAgents, client } from "../src/zo.js";
import { mcpBridge } from "../src/runtime.js";

function fixture() {
  const db = openStore(":memory:", "codex"),
    calls = [],
    replies = [];
  setMeta(db, "runtimes", ["codex", "claude"]);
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
  edit({ op: "chat", id: "chat", enabled: true });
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
  edit({ op: "chat", id: "chat", enabled: true });
  edit({ op: "save", name: "zo", route: "agent:res_A" });
  await handle(db, event(), run);
  expect(calls[0][0]).toBe("agent:res_A");
  await handle(db, event(), async () => {
    edit({ op: "chat", id: "chat", enabled: false });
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
  expect(matchTag(db, "@zo")).toBeUndefined();
});
test("tag matching handles punctuation, case and word boundaries", () => {
  const { db } = fixture();
  for (const t of ["@ZO", "hey (@zo), help", "please @zo!"])
    expect(matchTag(db, t)?.name).toBe("zo");
  for (const t of [
    "abc@zo.example",
    "@zo-more",
    "@zoo",
    "@@zo",
    "@zo_word",
    "ü@zo",
  ])
    expect(matchTag(db, t)).toBeUndefined();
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
