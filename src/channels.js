import { join } from "node:path";
import { createProntoMessages } from "pronto-imessage";
import { createProntoWhatsapp } from "pronto-whatsapp";
import { chatKey } from "./store.js";

function binary(name) {
  const path = Bun.which(name);
  if (!path) throw Error("Install " + name + " on the machine.");
  return path;
}
function delivered(result) {
  if (result.status !== "confirmed")
    throw Error("Channel delivery " + result.status);
}
export function whatsapp(dir, key) {
  return createProntoWhatsapp({
    wacliPath: binary("wacli"),
    deviceLabel: "Zo Tags",
    storeDir: join(dir, "whatsapp"),
    statePath: join(dir, "whatsapp.json"),
    referenceKey: key,
  });
}
export async function startMessages(dir, key, receive, status) {
  const messages = createProntoMessages({
    imsgPath: binary("imsg"),
    statePath: join(dir, "imessage.json"),
    referenceKey: key,
  });
  try {
    const { databaseGeneration } = await messages.qualify();
    const sub = await messages.subscribe({
      onRecovery: (outcome) =>
        status(
          outcome.action === "retrying-checkpoint"
            ? "reconnecting"
            : "listening",
          true,
        ),
      async onEvent({ message, conversation, conversationFacts }) {
        if (message.kind !== "message" || message.selfChatMirror) return;
        const routing = conversationFacts.routing;
        const id = routing
          ? chatKey("imessage", routing.accountId, routing.conversationId)
          : chatKey("imessage", databaseGeneration, conversation.chatId);
        const label =
          routing?.label ||
          routing?.participants?.join(", ") ||
          "Messages chat " + conversation.chatId;
        await receive({
          id,
          channel: "iMessage",
          label,
          message: message.providerMessageId,
          time: Date.parse(message.occurredAt),
          text: message.text,
          reply: async (text) =>
            delivered(await messages.reply({ conversation, text })),
        });
      },
    });
    status("listening", true);
    return { close: () => messages.close(), terminated: sub.terminated };
  } catch (error) {
    await messages.close().catch(() => {});
    throw error;
  }
}
export async function startWhatsapp(dir, key, receive, status) {
  const wa = whatsapp(dir, key);
  const account = await wa.qualify();
  if (account.status !== "ready") {
    status("needs_link", false);
    throw Error("Run zo-tags connect whatsapp to link the account.");
  }
  status("starting", true);
  const sub = await wa.subscribe({
    onHealth: (h) =>
      status(h.state, h.state === "needs_link" ? false : undefined),
    async onEvent({ message, conversation }) {
      if (message.kind !== "message") return;
      await receive({
        id: chatKey("whatsapp", account.linkedJid, conversation.chatJid),
        channel: "WhatsApp",
        label: conversation.chatJid,
        message: message.providerMessageId,
        text: message.text,
        time: Date.parse(message.occurredAt),
        reply: async (text) =>
          delivered(
            await wa.reply({
              conversation,
              text,
              quote: {
                providerMessageId: message.providerMessageId,
                sender: message.sender,
              },
            }),
          ),
      });
    },
  });
  return sub;
}
