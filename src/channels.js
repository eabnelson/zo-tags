import { join } from "node:path";
import { createProntoMessages } from "pronto-imessage";
import { createProntoWhatsapp } from "pronto-whatsapp";
import { SocketModeClient } from "@slack/socket-mode";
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
async function slackApi(token, method, args = {}) {
  const res = await fetch("https://slack.com/api/" + method, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  const data = await res.json();
  if (!data.ok)
    throw Error("Slack " + method + ": " + (data.error || res.status));
  return data;
}
export async function startSlack(tokens, receive, status) {
  if (!tokens?.app || !tokens?.bot) {
    status("needs_link", false);
    throw Error("Run zo-tags connect slack to link the app.");
  }
  status("starting", true);
  const auth = await slackApi(tokens.bot, "auth.test");
  const socket = new SocketModeClient({ appToken: tokens.app });
  const names = new Map();
  let chain = Promise.resolve();
  async function message(body) {
    const e = body.event;
    if (
      body.team_id !== auth.team_id ||
      e.type !== "message" ||
      !e.user ||
      e.bot_id ||
      e.user === auth.user_id ||
      (e.subtype && e.subtype !== "thread_broadcast") ||
      !e.text
    )
      return;
    if (!names.has(e.channel)) {
      const info = await slackApi(tokens.bot, "conversations.info", {
        channel: e.channel,
      }).catch(() => null);
      names.set(e.channel, info?.channel?.name || e.channel);
    }
    const text = e.text.replaceAll("<@" + auth.user_id + ">", "@zo");
    await receive({
      id: chatKey("slack", body.team_id, e.channel),
      channel: "Slack",
      label: names.get(e.channel),
      message: body.event_id,
      text,
      time: Number(e.ts) * 1000,
      reply: (answer) =>
        slackApi(tokens.bot, "chat.postMessage", {
          channel: e.channel,
          thread_ts: e.thread_ts || e.ts,
          text: answer,
          mrkdwn: false,
          unfurl_links: false,
          unfurl_media: false,
        }),
    });
  }
  socket.on("slack_event", async ({ ack, body }) => {
    try {
      await ack();
      chain = chain
        .then(() => message(body))
        .catch((error) => console.error(error.message));
    } catch {
      console.error("Slack acknowledgement failed");
    }
  });
  socket.on("connected", () => status("listening"));
  socket.on("reconnecting", () => status("reconnecting"));
  const terminated = new Promise((resolve) =>
    socket.on("disconnected", resolve),
  );
  try {
    await socket.start();
  } catch (error) {
    await socket.disconnect().catch(() => {});
    throw error;
  }
  return { close: () => socket.disconnect(), terminated };
}
