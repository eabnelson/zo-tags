import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messagesEvent, whatsappEvent, whatsappAccount } from "../src/channels.js";
import { chatKey } from "../src/store.js";

const group = { id: 12, account_id: "account", guid: "iMessage;+;group1", name: "Team", is_group: true };
const message = {
  chat_guid: group.guid, chat_id: 12, guid: "message", text: "@zo hello",
  sender: "visitor", created_at: new Date().toISOString(),
};

test("Messages replies to the observed group and ignores mismatched destinations", async () => {
  const sent = [];
  const event = await messagesEvent(message, group, (...args) => sent.push(args));
  expect(event.id).toBe(chatKey("imessage", group.account_id, group.guid));
  await event.reply("answer");
  expect(sent).toEqual([[group, "answer"]]);
  expect(await messagesEvent(message, { ...group, guid: "other" })).toBeUndefined();
  expect(await messagesEvent({ ...message, is_reaction: true }, group)).toBeUndefined();
});

test("Messages accepts the outgoing copy of a self-chat tag exactly once", async () => {
  const self = { ...group, is_group: false, identifier: "me", last_addressed_handle: "me" };
  expect(await messagesEvent({ ...message, sender: "me", is_from_me: false }, self)).toBeUndefined();
  expect(await messagesEvent({ ...message, sender: "me", is_from_me: true }, self)).toBeDefined();
});

test("WhatsApp user and group replies quote the incoming message under the paired identity", async () => {
  for (const jid of ["123@s.whatsapp.net", "120300@g.us"]) {
    const sent = [];
    const row = { ChatJID: jid, MsgID: "message", SenderJID: "123@s.whatsapp.net", Text: "@zo hello",
      Timestamp: new Date().toISOString(), FromMe: true };
    const send = args => sent.push(args);
    const e = whatsappEvent("account", row, send);
    expect(e.id).toBe(chatKey("whatsapp", "account", jid));
    await e.reply("answer");
    expect(sent).toEqual([["send", "text", "--allow-self", "--to", jid, "--reply-to", "message",
      "--reply-to-sender", row.SenderJID, "--message", "answer"]]);
    for (const flags of [{ Edited: true }, { ReactionToID: "old" }, { ChatJID: "status@broadcast" }])
      expect(whatsappEvent("account", { ...row, ...flags }, send)).toBeUndefined();
  }
});

test.skipIf(!Bun.which("wacli"))("an empty wacli store starts unpaired", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zo-tags-wa-"));
  try { expect(await whatsappAccount(dir)).toBeNull(); }
  finally { await rm(dir, { recursive: true, force: true }); }
});

test("both channels report who sent the message", () => {
  const imessage = messagesEvent({ ...message, sender: "+15550100", sender_name: "Raj" }, group, () => {});
  expect(imessage.sender).toEqual({ id: "+15550100", name: "Raj", self: false });
  const unsaved = messagesEvent(message, group, () => {});
  expect(unsaved.sender).toEqual({ id: "visitor", name: undefined, self: false });
  const whatsapp = whatsappEvent("account", {
    ChatJID: "120300@g.us", MsgID: "m", SenderJID: "987@lid", SenderName: "Priya",
    Text: "@zo hello", Timestamp: new Date().toISOString(), FromMe: false,
  }, () => {});
  expect(whatsapp.sender).toEqual({ id: "987@lid", name: "Priya", self: false });
  const own = whatsappEvent("account", {
    ChatJID: "120300@g.us", MsgID: "m2", SenderJID: "1555@s.whatsapp.net", SenderName: "me",
    Text: "@zo hello", Timestamp: new Date().toISOString(), FromMe: true,
  }, () => {});
  expect(own.sender).toEqual({ id: "1555@s.whatsapp.net", name: undefined, self: true });
  const mixedCase = messagesEvent({ ...message, sender: " Raj@Example.com " }, group, () => {});
  expect(mixedCase.sender.id).toBe("raj@example.com");
});
