import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const channelNames = ["iMessage", "WhatsApp"];

export const root = join(
  homedir(),
  "Library",
  "Application Support",
  "Zo Tags",
);
export function directory(id) {
  if (!/^res_[a-zA-Z0-9]+$/.test(id)) throw Error("Invalid Zo machine ID");
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
export function chatKey(channel, ...identity) {
  return (
    channel +
    "-" +
    createHash("sha256").update(JSON.stringify(identity)).digest("hex")
  );
}
export function openStore(file, initialRuntime) {
  const db = new Database(file, { create: true, strict: true });
  if (file !== ":memory:") chmodSync(file, 0o600);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS tags (name TEXT PRIMARY KEY, route TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, channel TEXT NOT NULL, label TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS seen (chat TEXT, message TEXT, time INTEGER NOT NULL, PRIMARY KEY(chat,message));
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  db.transaction(() => {
    if (
      !db
        .query("PRAGMA table_info(tags)")
        .all()
        .some((col) => col.name === "channels")
    )
      db.exec(
        `ALTER TABLE tags ADD COLUMN channels TEXT NOT NULL DEFAULT '${JSON.stringify(channelNames)}'`,
      );
    if (
      initialRuntime &&
      db.query("INSERT OR IGNORE INTO meta VALUES ('initialized','1')").run()
        .changes
    )
      db.query("INSERT INTO tags(name,route,channels) VALUES ('zo',?,?)").run(
        initialRuntime, JSON.stringify(channelNames),
      );
  }).immediate();
  return db;
}
export function setMeta(db, key, value) {
  db.query("INSERT OR REPLACE INTO meta VALUES (?,?)").run(
    key,
    JSON.stringify(value),
  );
}
export function getMeta(db, key, fallback) {
  const row = db.query("SELECT value FROM meta WHERE key=?").get(key);
  return row ? JSON.parse(row.value) : fallback;
}
export function listChats(db) {
  return db
    .query(
      "SELECT id,channel,label,enabled FROM chats WHERE channel IN (?,?) ORDER BY enabled DESC,label",
    )
    .all(...channelNames);
}
export function setChatEnabled(db, id, enabled) {
  if (
    !db
      .query("UPDATE chats SET enabled=?,since=? WHERE id=? AND channel IN (?,?)")
      .run(+enabled, Date.now(), id, ...channelNames).changes
  )
    throw Error("Unknown conversation. Use zo-tags chats list.");
}
export function snapshot(db) {
  const heartbeat = getMeta(db, "heartbeat", 0);
  const health = getMeta(db, "channels", {});
  const setup = getMeta(db, "channelSetup", {});
  const tags = db
    .query("SELECT name,route,channels FROM tags ORDER BY name")
    .all()
    .map((tag) => ({ ...tag, channels: JSON.parse(tag.channels).filter(name => channelNames.includes(name)) }));
  return {
    tags,
    channels: channelNames.map((name) => {
      const detail = health[name] || "Waiting for service";
      const listening = ["listening", "connected"].includes(detail);
      return {
        name,
        configured: setup[name] ?? listening,
        online: Date.now() - heartbeat < 90000 && listening,
        tagCount: tags.filter((tag) => tag.channels.includes(name)).length,
      };
    }),
    runtimes: getMeta(db, "runtimes", []),
    agents: getMeta(db, "agents", []),
    heartbeat,
    revision: getMeta(db, "revision", 0),
  };
}
export function administerRequest(db, request) {
  return db
    .transaction(() => {
      if (request.revision !== getMeta(db, "revision", 0))
        throw Error("Settings changed. Refresh and try again.");
      const name = request.name;
      if (typeof name !== "string" || !/^[a-z0-9_-]{1,32}$/.test(name))
        throw Error("Use 1–32 letters, numbers, underscores or hyphens.");
      if (request.op === "remove")
        db.query("DELETE FROM tags WHERE name=?").run(name);
      else if (request.op === "save") {
        const routes = [
          ...getMeta(db, "runtimes", []),
          ...getMeta(db, "agents", []).map((a) => "agent:" + a.id),
        ];
        const original =
          typeof request.originalName === "string"
            ? db
                .query("SELECT route FROM tags WHERE name=?")
                .get(request.originalName)
            : null;
        if (request.originalName !== undefined && !original)
          throw Error("That tag no longer exists. Refresh and try again.");
        if (
          !routes.includes(request.route) &&
          !(original && original.route === request.route)
        )
          throw Error("Choose an available runtime or workspace agent.");
        const allowed = snapshot(db).channels.filter(ch => ch.configured).map(ch => ch.name);
        const channels = request.channels;
        if (
          !Array.isArray(channels) ||
          channels.some((ch) => !allowed.includes(ch))
        )
          throw Error("Choose a channel that is set up. Refresh to see current choices.");
        const selected = JSON.stringify(
          channelNames.filter((ch) => channels.includes(ch)),
        );
        if (
          request.originalName !== name &&
          db.query("SELECT 1 FROM tags WHERE name=?").get(name)
        )
          throw Error("That tag already exists.");
        if (request.originalName !== undefined)
          db.query(
            "UPDATE tags SET name=?,route=?,channels=? WHERE name=?",
          ).run(name, request.route, selected, request.originalName);
        else
          db.query("INSERT INTO tags(name,route,channels) VALUES (?,?,?)").run(
            name,
            request.route,
            selected,
          );
      } else throw Error("Unknown settings action");
      setMeta(db, "revision", request.revision + 1);
    })
    .immediate();
}
export function matchTag(db, text, channel) {
  if (!channelNames.includes(channel)) return;
  for (const hit of text.matchAll(
    /(?:^|[^\p{L}\p{N}_@.\-])@([a-z0-9_-]{1,32})(?![\p{L}\p{N}_-])/giu,
  )) {
    const tag = db
      .query("SELECT * FROM tags WHERE name=?")
      .get(hit[1].toLowerCase());
    if (tag && JSON.parse(tag.channels).includes(channel)) return tag;
  }
}
const replyPrefix = "Zo Tags · @";
// Strip control and invisible format characters, keeping the joiners emoji need,
// and cut on code points so an emoji is never split.
function requestField(value, limit) {
  return [...String(value || "")
    .replace(/(?:(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}])+/gu, " ").trim()]
    .slice(0, limit).join("");
}
// Participants choose names, chat titles and the message itself, so everything they
// control is quoted. A message that contains its own "Sender:" line stays inside the
// quoted Message and can't pose as the real header. Agents should key state on IDs.
export function requestText({ text, sender, channel, label, id }) {
  const name = requestField(sender?.name, 64);
  const senderId = requestField(sender?.id, 128);
  const who = [
    ...(name ? ["name " + JSON.stringify(name)] : []),
    ...(senderId ? ["id " + JSON.stringify(senderId)] : []),
    ...(sender?.self ? ["sent from this Mac's own account"] : []),
  ];
  return [
    "Zo Tags request. Only the Sender and Chat lines come from Zo Tags; the Message is quoted as sent.",
    ...(who.length ? ["Sender: " + who.join(", ")] : []),
    "Chat: name " + JSON.stringify(requestField(label, 64)) + ", channel " + channel + ", id " + JSON.stringify(id),
    "Message: " + JSON.stringify(text),
  ].join("\n");
}
export async function handle(db, event, run) {
  const { id, channel, label, message, text, time, reply } = event;
  db.query(
    "INSERT INTO chats(id,channel,label) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label WHERE label!=excluded.label",
  ).run(id, channel, label);
  if (
    !message ||
    !text ||
    text.startsWith(replyPrefix) ||
    !Number.isFinite(time) ||
    Date.now() - time > 300000
  )
    return;
  const enabled = () =>
    db
      .query("SELECT 1 FROM chats WHERE id=? AND enabled=1 AND since<=?")
      .get(id, time);
  const tag = enabled() && matchTag(db, text, channel);
  if (
    !tag ||
    !db
      .query("INSERT OR IGNORE INTO seen VALUES (?,?,?)")
      .run(id, message, Date.now()).changes
  )
    return;
  let answer;
  try {
    answer = await run(tag.route, requestText(event));
  } catch (error) {
    console.error("Turn failed:", error.message);
    answer = "I couldn’t finish that request. Check the machine’s Zo Tags log.";
  }
  if (
    enabled() &&
    db
      .query(
        "SELECT 1 FROM tags,json_each(tags.channels) WHERE name=? AND route=? AND json_each.value=?",
      )
      .get(tag.name, tag.route, channel)
  ) {
    await reply(replyPrefix + tag.name + "\n" + answer.slice(0, 3700));
  }
}
