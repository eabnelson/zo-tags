import { test, expect, mock, spyOn } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("iMessage and WhatsApp retain the observed reply destination and suppress echoes", async () => {
  const dir = tmpdir();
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
    createProntoWhatsapp: (options) => {
      expect(options.deviceLabel).toBe("Zo Tags");
      return provider("whatsapp");
    },
  }));
  const lookup = spyOn(Bun, "which").mockImplementation((name) =>
    ["imsg", "wacli"].includes(name) ? join(dir, name) : null,
  );
  try {
    const { startMessages, startWhatsapp } = await import(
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
  } finally {
    lookup.mockRestore();
  }
});
