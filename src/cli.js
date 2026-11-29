#!/usr/bin/env bun
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import {
  mkdir,
  readdir,
  writeFile,
  copyFile,
  chmod,
  rename,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import qr from "qrcode-terminal";
import {
  directory,
  openStore,
  handle,
  getMeta,
  setMeta,
  snapshot,
  administerRequest,
  listChats,
  setChatEnabled,
} from "./store.js";
import { identity, client, agentTurn, listAgents } from "./zo.js";
import { subscriptions, localTurn, command } from "./runtime.js";
import {
  startMessages,
  startWhatsapp,
  startSlack,
  whatsapp,
} from "./channels.js";
import { connectSlackDesktop, startSlackDesktop } from "./slack-desktop.js";
import { publish } from "./publish.js";

process.umask(0o077);
const argv = process.argv.slice(2);
const verb = argv[0] || "help";
const option = (k) =>
  argv.includes(k) ? argv[argv.indexOf(k) + 1] : undefined;
const installed = join(homedir(), ".local", "share", "zo-tags", "zo-tags");
const help = `Zo Tags 0.2.12
  zo-tags setup [--machine res_ID] [--runtime claude|codex] [--profile NAME]
  zo-tags connect whatsapp [--machine res_ID]
  zo-tags connect slack [--list | --workspace ID] [--machine res_ID]
  zo-tags status [--machine res_ID]
  zo-tags chats list|enable ID|disable ID [--machine res_ID]
  zo-tags start|stop [--machine res_ID]

Setup uses an active Zo machine enrollment and an authorized Zo CLI profile
(default: zo-tags-setup) to publish your protected workspace website.
Slack connects a signed-in workspace in the direct-download Slack desktop app.`;

async function machineId() {
  if (option("--machine")) return option("--machine");
  const path = join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "zo",
    "cli",
    "machines",
  );
  const ids = (await readdir(path).catch(() => []))
    .filter((f) => /^res_[a-zA-Z0-9]+\.json$/.test(f))
    .map((f) => f.slice(0, -5));
  if (ids.length === 1) return ids[0];
  throw Error(
    ids.length
      ? "Select an enrolled machine with --machine: " + ids.join(", ")
      : "Enroll this Mac first with zo machine enroll --workspace <workspace>.",
  );
}
function publicState(db, id) {
  return db.transaction(() => ({ ...snapshot(db), machine: id }))();
}
function service(id) {
  const label = "com.eabnelson.zo-tags." + id;
  return {
    label,
    plist: join(homedir(), "Library", "LaunchAgents", label + ".plist"),
    domain: "gui/" + process.getuid(),
  };
}
async function stop(id) {
  const { domain, label } = service(id);
  try {
    await command("/bin/launchctl", ["print", domain + "/" + label]);
  } catch {
    return;
  }
  await command("/bin/launchctl", ["bootout", domain + "/" + label]);
}
function escapeXml(s) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
async function start(id) {
  const { label, plist, domain } = service(id);
  const dir = directory(id),
    esc = escapeXml;
  const entries = {
    PATH: process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    ...(process.env.XDG_CONFIG_HOME
      ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME }
      : {}),
  };
  await mkdir(dirname(plist), { recursive: true });
  await writeFile(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
<key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${esc(installed)}</string><string>run</string><string>--machine</string><string>${id}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(entries)
      .map(([k, v]) => "<key>" + k + "</key><string>" + esc(v) + "</string>")
      .join("")}</dict>
<key>KeepAlive</key><true/><key>RunAtLoad</key><true/><key>ThrottleInterval</key><integer>15</integer>
<key>StandardErrorPath</key><string>${esc(join(dir, "service.log"))}</string></dict></plist>`,
  );
  await stop(id);
  // bootout may return before launchd has released the old label (bootstrap EIO).
  for (let attempt = 0; ; attempt++) {
    try {
      await command("/bin/launchctl", ["bootstrap", domain, plist]);
      break;
    } catch (error) {
      if (error.message !== "launchctl exited 5" || attempt >= 5) throw error;
      await Bun.sleep(200 * (attempt + 1));
    }
  }
}
async function installBinary() {
  if (process.execPath === installed) return;
  if (!import.meta.url.includes("/$bunfs/"))
    throw Error(
      "Build the standalone binary with bun run build, then use dist/zo-tags setup.",
    );
  await mkdir(dirname(installed), { recursive: true, mode: 0o700 });
  const temp = installed + "." + crypto.randomUUID();
  await copyFile(process.execPath, temp);
  await chmod(temp, 0o755);
  await rename(temp, installed);
}
async function daemon(db, id, dir, binding) {
  const api = client(binding),
    key = getMeta(db, "referenceKey"),
    health = {};
  if (!key) throw Error("Run setup before starting the service.");
  const setup = getMeta(db, "channelSetup", {});
  const status = (channel, value, configured) => {
    if (configured !== undefined && setup[channel] !== configured) {
      setup[channel] = configured;
      setMeta(db, "channelSetup", setup);
    }
    health[channel] = value;
    setMeta(db, "channels", health);
  };
  const receive = (e) =>
    handle(db, e, (route, text) =>
      route.startsWith("agent:")
        ? agentTurn(api, route.slice(6), text)
        : localTurn(api, binding.workspace_id, route, text),
    );
  const closed = new AbortController();
  const closeHandlers = new Set();
  async function supervise(name, open, report = (value, configured) => status(name, value, configured)) {
    while (!closed.signal.aborted) {
      let sub;
      try {
        report("starting");
        sub = await open(report);
        closeHandlers.add(sub);
        await sub.terminated;
        report("disconnected");
      } catch (error) {
        report(error.message);
      } finally {
        if (sub) {
          closeHandlers.delete(sub);
          await sub.close().catch(() => {});
        }
      }
      if (!closed.signal.aborted) await Bun.sleep(30000);
    }
  }
  const refresh = async () => {
    setMeta(db, "runtimes", await subscriptions());
    try {
      setMeta(db, "agents", await listAgents(api, binding.workspace_id));
    } catch (error) {
      console.error(error.message);
      setMeta(db, "agents", []);
    }
  };
  await refresh();
  setMeta(db, "heartbeat", Date.now());
  setInterval(() => {
    setMeta(db, "heartbeat", Date.now());
    db.query("DELETE FROM seen WHERE time<?").run(Date.now() - 86400000);
  }, 30000);
  setInterval(() => refresh().catch((e) => console.error(e.message)), 300000);
  const finish = async () => {
    closed.abort();
    await Promise.allSettled([...closeHandlers].map((s) => s.close()));
    setMeta(db, "heartbeat", 0);
    process.exit(0);
  };
  process.once("SIGTERM", finish);
  process.once("SIGINT", finish);
  const workspaces = getMeta(db, "slackWorkspaces", []);
  const slackStates = {};
  setMeta(db, "slackWorkspaceHealth", slackStates);
  const slackJobs = workspaces.map(workspace => supervise("Slack",
    report => startSlackDesktop(dir, key, workspace, db, receive, report),
    value => {
      slackStates[workspace.id] = value;
      setMeta(db, "slackWorkspaceHealth", slackStates);
      const online = Object.values(slackStates).some(v => v === "listening" || v === "connected");
      status("Slack", online ? "listening" : value, true);
    },
  ));
  if (!workspaces.length) {
    const legacy = getMeta(db, "slack");
    if (legacy?.app && legacy?.bot)
      slackJobs.push(supervise("Slack", report => startSlack(legacy, receive, report)));
    else status("Slack", "Run zo-tags connect slack to choose a workspace.", false);
  }
  await Promise.all([
    supervise("iMessage", (status) => startMessages(dir, key, receive, status)),
    supervise("WhatsApp", (status) => startWhatsapp(dir, key, receive, status)),
    ...slackJobs,
  ]);
}
async function main() {
  if (["help", "--help", "-h", "--version"].includes(verb))
    return console.log(verb === "--version" ? "0.2.12" : help);
  if (process.platform !== "darwin")
    throw Error("The first Zo Tags release supports macOS.");
  const admin = verb === "tag-admin" || verb === "admin";
  const id = admin ? argv[1] : await machineId();
  const dir = directory(id),
    file = join(dir, "settings.db");
  const db = openStore(file);
  if (verb === "chats") {
    const action = argv[1];
    if (action === "list")
      return console.log(JSON.stringify(listChats(db), null, 2));
    if (!["enable", "disable"].includes(action) || !argv[2])
      throw Error("Use chats list, chats enable ID, or chats disable ID.");
    setChatEnabled(db, argv[2], action === "enable");
    return console.log(
      action === "enable" ? "Chat enabled." : "Chat disabled.",
    );
  }
  if (admin) {
    try {
      const request = JSON.parse(Buffer.from(argv[2], "base64url").toString());
      if (request.op !== "list") administerRequest(db, request);
      console.log(JSON.stringify(publicState(db, id)));
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (verb === "status")
    return console.log(
      JSON.stringify(
        {
          ...publicState(db, id),
          channelDetails: getMeta(db, "channels", {}),
          chats: listChats(db),
          website: getMeta(db, "publication", {}).hostname,
        },
        null,
        2,
      ),
    );
  if (verb === "stop") return stop(id);
  if (verb === "start") return start(id);
  if (!["setup", "run", "connect"].includes(verb)) throw Error(help);
  const { workspace_id, machine_id, api_origin } = await identity(id);
  const binding = { workspace_id, machine_id, api_origin },
    api = client(binding);
  if (verb === "run") return daemon(db, id, dir, binding);
  if (verb === "connect") {
    const key = getMeta(db, "referenceKey");
    if (!key) throw Error("Run zo-tags setup first.");
    if (argv[1] === "whatsapp") {
      const wa = whatsapp(dir, key);
      if ((await wa.qualify()).status !== "ready") {
        await stop(id);
        try {
          console.log("Scan in WhatsApp → Linked devices.");
          for await (const step of wa.link()) {
            if (step.type === "qr") qr.generate(step.code, { small: true });
            if (step.type === "failed") throw Error(step.reason);
          }
          if ((await wa.qualify()).status !== "ready")
            throw Error("WhatsApp did not link.");
        } finally {
          await start(id);
        }
      }
    } else if (argv[1] === "slack") {
      const linked = await connectSlackDesktop(dir, key, {
        list: argv.includes("--list"), workspace: option("--workspace"),
      });
      if (!linked) return;
      db.transaction(() => {
        const entries = getMeta(db, "slackWorkspaces", []).filter(item => item.id !== linked.id);
        setMeta(db, "slackWorkspaces", [...entries, linked]);
        setMeta(db, "revision", getMeta(db, "revision", 0) + 1);
        db.query("DELETE FROM meta WHERE key='slack'").run();
      }).immediate();
      console.log("Connected Slack workspace " + linked.label + ".");
      await start(id);
    } else throw Error("Choose whatsapp or slack.");
    return console.log("Channel configured.");
  }
  const available = await subscriptions(),
    runtime = option("--runtime") || available[0];
  if (!available.includes(runtime))
    throw Error(
      "Sign in to Claude Code or Codex with a subscription on this Mac.",
    );
  console.log("Checking " + runtime + " with workspace " + workspace_id + "…");
  await localTurn(
    api,
    workspace_id,
    runtime,
    "Call zo--workspace--get for workspace " +
      workspace_id +
      " and return its name.",
    true,
  );
  const profile = option("--profile") || "zo-tags-setup";
  const operator = client(binding, async () => {
    const zo = process.env.ZO_TAGS_ZO_CLI || Bun.which("zo");
    if (!zo)
      throw Error(
        "Install the Zo workspace CLI and run zo login --profile " + profile,
      );
    const { stdout } = await command(
      zo,
      ["auth", "token", "--workspace", workspace_id, "--profile", profile],
      { env: { ...process.env, ZO_CLOUD_ACCESS_TOKEN: undefined } },
    ).catch(() => {
      throw Error(
        "Authorize website setup with zo login --profile " +
          profile +
          ", then rerun setup.",
      );
    });
    return { ...binding, access_token: stdout.trim() };
  });
  await installBinary();
  openStore(file, runtime).close();
  setMeta(db, "runtimes", available);
  if (!getMeta(db, "referenceKey"))
    setMeta(db, "referenceKey", randomBytes(32).toString("hex"));
  console.log("Publishing the workspace website…");
  const url = await publish(db, operator, binding);
  await start(id);
  console.log("Zo Tags is running. Manage tags and chats at " + url);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
