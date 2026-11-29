import { Database } from "bun:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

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
  if (initialRuntime)
    db.transaction(() => {
      if (
        db.query("INSERT OR IGNORE INTO meta VALUES ('initialized','1')").run()
          .changes
      )
        db.query("INSERT INTO tags VALUES ('zo',?)").run(initialRuntime);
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
export function snapshot(db) {
  return {
    tags: db.query("SELECT name,route FROM tags ORDER BY name").all(),
    chats: db
      .query(
        "SELECT id,channel,label,enabled FROM chats ORDER BY enabled DESC,label",
      )
      .all(),
    channels: getMeta(db, "channels", {}),
    runtimes: getMeta(db, "runtimes", []),
    agents: getMeta(db, "agents", []),
    heartbeat: getMeta(db, "heartbeat", 0),
    revision: getMeta(db, "revision", 0),
  };
}
export function administerRequest(db, request) {
  return db
    .transaction(() => {
      if (request.revision !== getMeta(db, "revision", 0))
        throw Error("Settings changed. Refresh and try again.");
      const name = request.name;
      if (request.op === "chat") {
        if (
          typeof request.enabled !== "boolean" ||
          typeof request.id !== "string" ||
          !db
            .query("UPDATE chats SET enabled=?,since=? WHERE id=?")
            .run(+request.enabled, Date.now(), request.id).changes
        )
          throw Error("Unknown conversation");
      } else {
        if (typeof name !== "string" || !/^[a-z0-9_-]{1,32}$/.test(name))
          throw Error("Use 1–32 letters, numbers, underscores or hyphens.");
        if (request.op === "remove")
          db.query("DELETE FROM tags WHERE name=?").run(name);
        else if (request.op === "save") {
          const routes = [
            ...getMeta(db, "runtimes", []),
            ...getMeta(db, "agents", []).map((a) => "agent:" + a.id),
          ];
          if (!routes.includes(request.route))
            throw Error("Choose an available runtime or workspace agent.");
          db.query("INSERT OR REPLACE INTO tags VALUES (?,?)").run(
            name,
            request.route,
          );
        } else throw Error("Unknown settings action");
      }
      setMeta(db, "revision", request.revision + 1);
    })
    .immediate();
}
export function matchTag(db, text) {
  for (const hit of text.matchAll(
    /(?:^|[^\p{L}\p{N}_@.\-])@([a-z0-9_-]{1,32})(?![\p{L}\p{N}_-])/giu,
  )) {
    const tag = db
      .query("SELECT * FROM tags WHERE name=?")
      .get(hit[1].toLowerCase());
    if (tag) return tag;
  }
}
const replyPrefix = "Zo Tags · @";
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
  const tag = enabled() && matchTag(db, text);
  if (
    !tag ||
    !db
      .query("INSERT OR IGNORE INTO seen VALUES (?,?,?)")
      .run(id, message, Date.now()).changes
  )
    return;
  let answer;
  try {
    answer = await run(tag.route, text);
  } catch (error) {
    console.error("Turn failed:", error.message);
    answer = "I couldn’t finish that request. Check the machine’s Zo Tags log.";
  }
  if (
    enabled() &&
    db
      .query("SELECT 1 FROM tags WHERE name=? AND route=?")
      .get(tag.name, tag.route)
  ) {
    await reply(replyPrefix + tag.name + "\n" + answer.slice(0, 3700));
  }
}
