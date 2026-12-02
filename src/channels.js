import { join } from "node:path";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { chatKey, getMeta, setMeta } from "./store.js";
import { command } from "./runtime.js";

function binary(name) {
  const path = Bun.which(name);
  if (!path) throw Error("Install " + name + " on this Mac.");
  return path;
}

function runChild(path, args, options) {
  return Bun.spawn([path, ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore", ...options });
}

function normalizeHandle(value) {
  return String(value || "").trim().toLowerCase();
}

export function messagesEvent(message, group, send) {
  if (!message.guid || !message.text || message.is_reaction || !message.chat_guid ||
      message.chat_guid !== group.guid || group.id !== message.chat_id) return;
  const account = group.account_id || group.account_login || group.last_addressed_handle;
  if (!account) return;
  // Messages also emits an incoming copy in a one-person conversation with yourself.
  const sender = normalizeHandle(message.sender);
  const self = [group.account_login, group.last_addressed_handle, message.destination_caller_id]
    .some(value => sender && sender === normalizeHandle(value));
  if (!message.is_from_me && !group.is_group && self &&
      sender === normalizeHandle(group.identifier)) return;
  return {
    id: chatKey("imessage", account, group.guid), channel: "iMessage",
    label: group.name || group.identifier, message: message.guid,
    time: Date.parse(message.created_at), text: message.text,
    // sender_name comes from the Mac's Contacts and is absent for unsaved handles
    // and for messages from this Mac's own account.
    sender: { id: sender, name: message.sender_name, self: !!message.is_from_me },
    reply: text => send(group, text),
  };
}

export async function startMessages(db, receive, status) {
  const path = binary("imsg");
  const groupFor = async id => {
    const { stdout } = await command(path, ["group", "--chat-id", String(id), "--json"]);
    return JSON.parse(stdout);
  };
  // Verify Messages access before the website marks this channel as set up.
  await command(path, ["chats", "--limit", "1", "--json"]);
  const source = await stat(join(homedir(), "Library", "Messages", "chat.db"), { bigint: true });
  const generation = source.dev + "/" + source.ino;
  const checkpoint = getMeta(db, "messagesCursor");
  const args = ["watch", "--json"];
  if (checkpoint?.generation === generation && Number.isSafeInteger(checkpoint.row))
    args.push("--since-rowid", String(checkpoint.row));
  // Run headless, imsg never asks for Contacts access, and the Contacts list in
  // System Settings has no way to add a process by hand. With SSH_CLIENT set, imsg
  // still prefers Contacts.framework but falls back to reading the AddressBook
  // database through the Full Disk Access Zo Tags already needs, so sender names
  // resolve. Through imsg 0.21 this variable changes nothing else.
  const child = runChild(path, args, {
    stdout: "pipe", env: { ...process.env, SSH_CLIENT: process.env.SSH_CLIENT || "zo-tags" },
  });
  let closing = false;
  const terminated = (async () => {
    const lines = createInterface({ input: Readable.fromWeb(child.stdout), crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (closing || !line.trim()) continue;
        const message = JSON.parse(line);
        if (!Number.isSafeInteger(message.id) || !Number.isSafeInteger(message.chat_id)) continue;
        if (!message.text || Date.parse(message.created_at) < Date.now() - 300_000) {
          setMeta(db, "messagesCursor", { generation, row: message.id });
          continue;
        }
        const event = messagesEvent(message, await groupFor(message.chat_id), async (group, text) => {
          if (closing) return;
          const current = await groupFor(group.id);
          if (current.guid !== group.guid || current.account_id !== group.account_id ||
              current.account_login !== group.account_login || current.last_addressed_handle !== group.last_addressed_handle)
            throw Error("The Messages conversation changed before delivery.");
          await command(path, ["send", "--chat-guid", group.guid, "--text", text]);
        });
        if (event) await receive(event);
        setMeta(db, "messagesCursor", { generation, row: message.id });
      }
      if (await child.exited && !closing) throw Error("The Messages watcher stopped.");
    } finally {
      lines.close();
      child.kill();
    }
  })();
  status("listening", true);
  return { terminated, close: async () => { closing = true; child.kill(); await child.exited; } };
}

function waArgs(dir) {
  return ["--store", join(dir, "whatsapp")];
}

async function waData(dir, args) {
  const { stdout } = await command(binary("wacli"), [...waArgs(dir), "--json", "--read-only", ...args]);
  const result = JSON.parse(stdout);
  if (!result.success) throw Error("WhatsApp store read failed.");
  return result.data;
}

export async function whatsappAccount(dir) {
  const auth = await waData(dir, ["auth", "status"]);
  return auth.authenticated && auth.linked_jid || null;
}

export async function pairWhatsapp(dir) {
  const child = runChild(binary("wacli"), [...waArgs(dir), "auth", "--idle-exit", "5s"], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
    env: { ...process.env, WACLI_DEVICE_LABEL: "Zo Tags", WACLI_DEVICE_PLATFORM: "DESKTOP" },
  });
  if (await child.exited || !await whatsappAccount(dir)) throw Error("WhatsApp pairing did not finish.");
}

export function whatsappEvent(account, message, send) {
  const jid = message.ChatJID;
  if (typeof jid !== "string" || !/^[0-9-]+@(s\.whatsapp\.net|g\.us|lid)$/.test(jid) ||
      !message.MsgID || !message.Text || message.Edited || message.Revoked ||
      message.DeletedForMe || message.ReactionToID) return;
  return {
    id: chatKey("whatsapp", account, jid), channel: "WhatsApp",
    label: message.ChatName || jid, message: message.MsgID,
    text: message.Text, time: Date.parse(message.Timestamp),
    // wacli names the sender from the linked phone's contacts, then their self-chosen
    // profile name, then their phone number. It names this account's own messages "me".
    sender: { id: message.SenderJID, name: message.FromMe ? undefined : message.SenderName, self: !!message.FromMe },
    reply: text => send(["send", "text", "--allow-self", "--to", jid, "--reply-to", message.MsgID,
      ...(message.SenderJID ? ["--reply-to-sender", message.SenderJID] : []), "--message", text]),
  };
}

export async function startWhatsapp(dir, receive, status) {
  const account = await whatsappAccount(dir);
  if (!account) {
    status("needs_link", false);
    throw Error("Run zo-tags connect whatsapp to link the account.");
  }
  const path = binary("wacli");
  const sync = runChild(path, [...waArgs(dir), "sync", "--follow", "--presence-mode", "quiet"]);
  const stop = new AbortController();
  const observed = new Map();
  async function poll() {
    while (!stop.signal.aborted) {
      if (await whatsappAccount(dir) !== account) throw Error("Reconnect the WhatsApp account.");
      const cutoff = Date.now() - 300_000;
      let limit = 128;
      let messages;
      do {
        const data = await waData(dir, ["messages", "list", "--after", new Date(cutoff).toISOString(), "--limit", String(limit)]);
        messages = data.messages || [];
        if (messages.length < limit) break;
        limit *= 2;
      } while (!stop.signal.aborted);
      for (const [id, time] of observed) if (time < cutoff) observed.delete(id);
      for (const message of messages.reverse()) {
        if (stop.signal.aborted) return;
        const event = whatsappEvent(account, message, async args => {
          if (stop.signal.aborted || await whatsappAccount(dir) !== account)
            throw Error("The WhatsApp account changed before delivery.");
          await command(path, [...waArgs(dir), ...args]);
        });
        if (!event || event.time < cutoff || !Number.isFinite(event.time)) continue;
        const key = JSON.stringify([event.id, event.message]);
        if (observed.has(key)) continue;
        await receive(event);
        observed.set(key, event.time);
      }
      status("listening", true);
      await delay(3000, undefined, { signal: stop.signal });
    }
  }
  const close = async () => { stop.abort(); sync.kill(); await sync.exited; };
  const terminated = Promise.race([poll(), sync.exited.then(() => {
    if (!stop.signal.aborted) throw Error("WhatsApp sync stopped.");
  })]).finally(close);
  return { close, terminated };
}
