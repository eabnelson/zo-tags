import { test, expect, mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("all transports retain the observed reply destination and suppress echoes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zo-tags-channels-")),
    path = process.env.PATH;
  const callbacks = {},
    sends = [],
    received = [];
  const sub = { close: async () => {}, terminated: new Promise(() => {}) };
  const provider = (name) => ({
    qualify: async () => ({
      status: "ready",
      linkedJid: "owner",
      databaseGeneration: "gen",
    }),
    subscribe: async (cb) => {
      callbacks[name] = cb;
      return sub;
    },
    reply: async (data) => {
      sends.push(data);
      return { status: "confirmed" };
    },
    close: async () => {},
  });
  mock.module("pronto-imessage", () => ({
    createProntoMessages: () => provider("imessage"),
  }));
  mock.module("pronto-whatsapp", () => ({
    createProntoWhatsapp: () => provider("whatsapp"),
  }));
  let socket;
  mock.module("@slack/socket-mode", () => ({
    SocketModeClient: class extends EventEmitter {
      constructor() {
        super();
        socket = this;
      }
      async start() {}
      async disconnect() {}
    },
  }));
  const original = globalThis.fetch;
  const methods = [];
  try {
    for (const bin of ["imsg", "wacli"])
      await writeFile(join(dir, bin), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = dir + ":" + path;
    globalThis.fetch = async (url, init) => {
      const method = String(url).split("/").pop(),
        args = JSON.parse(init.body);
      methods.push([method, args]);
      return Response.json({
        ok: true,
        team_id: "team",
        user_id: "bot",
        channel: { name: "team chat" },
      });
    };
    const { startMessages, startWhatsapp, startSlack } = await import(
      "../src/channels.js"
    );
    const receive = async (e) => {
      received.push(e);
      await e.reply("answer");
    };
    await startMessages(dir, "key", receive, () => {});
    await startWhatsapp(dir, "key", receive, () => {});
    const message = {
      kind: "message",
      text: "@zo hello",
      providerMessageId: "id",
      sender: "visitor",
      occurredAt: new Date().toISOString(),
    };
    const imessage = {
      conversation: { chatId: 11 },
      conversationFacts: {},
      message,
    };
    await callbacks.imessage.onEvent(imessage);
    await callbacks.imessage.onEvent({
      ...imessage,
      message: { ...message, selfChatMirror: true },
    });
    const conversation = { chatJid: "group@g.us" };
    await callbacks.whatsapp.onEvent({ conversation, message });
    await callbacks.whatsapp.onEvent({
      conversation,
      message: { ...message, kind: "edit" },
    });
    expect(received.map((e) => e.channel)).toEqual(["iMessage", "WhatsApp"]);
    expect(sends[0].conversation).toEqual(imessage.conversation);
    expect(sends[1]).toMatchObject({
      conversation,
      quote: { providerMessageId: "id", sender: "visitor" },
    });
    await startSlack({ bot: "x", app: "x" }, receive, () => {});
    socket.emit("slack_event", {
      ack: async () => {},
      body: {
        event_id: "ev",
        team_id: "team",
        event: {
          type: "message",
          channel: "C42",
          text: "<@bot> hi",
          ts: "100.2",
          thread_ts: "99.1",
          user: "U1",
        },
      },
    });
    await Bun.sleep(10);
    expect(received.at(-1).text).toBe("@zo hi");
    expect(methods.at(-1)[0]).toBe("chat.postMessage");
    expect(methods.at(-1)[1]).toMatchObject({
      channel: "C42",
      thread_ts: "99.1",
      text: "answer",
    });
  } finally {
    globalThis.fetch = original;
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});
