import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createProntoSlack, createSlackBridge } from "pronto-slack";
import { chatKey, matchTag, snapshot, usesChannel } from "./store.js";

async function helperPath(dir) {
  if (typeof ZO_SLACK_HELPER === "undefined") throw Error("Use the compiled Zo Tags release for Slack.");
  const helpers = join(dir, "helpers");
  await mkdir(helpers, { recursive: true, mode: 0o700 });
  const path = join(helpers, "slack-" + ZO_SLACK_HELPER_SHA);
  const existing = await readFile(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const bytes = existing ?? Buffer.from(ZO_SLACK_HELPER, "base64");
  if (createHash("sha256").update(bytes).digest("hex") !== ZO_SLACK_HELPER_SHA)
    throw Error("Slack helper integrity check failed.");
  if (!existing) {
    const tmp = path + "." + randomUUID();
    try {
      await writeFile(tmp, bytes, { flag: "wx", mode: 0o700 });
      await rename(tmp, path);
    } finally {
      await rm(tmp, { force: true });
    }
  }
  return path;
}
async function provider(dir, key, workspace) {
  if (workspace && !/^[a-f0-9]{32}$/.test(workspace)) throw Error("Invalid Slack workspace ID.");
  return createProntoSlack({
    directory: join(dir, "slack-desktop", workspace || "discovery"),
    referenceKey: key,
    bridge: createSlackBridge(await helperPath(dir)),
  });
}
export async function connectSlackDesktop(dir, key, { list, workspace }) {
  const slack = await provider(dir, key);
  try {
    const { workspaces } = await slack.discover();
    if (!workspaces.length) throw Error("Sign in to the direct-download Slack desktop app on this Mac first.");
    console.log("Signed-in Slack workspaces:");
    for (const [index, item] of workspaces.entries())
      console.log((index + 1) + ". " + item.label + " (" + item.id + ")");
    if (list) return;
    console.log("Zo Tags will reply as you in chats you enable. Everyone in those chats can use their assigned workspace tags.");
    let chosen;
    if (workspace) chosen = workspaces.find(item => item.id === workspace);
    else {
      if (!process.stdin.isTTY) throw Error("Select a listed workspace with --workspace ID.");
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const selection = await prompt.question("Workspace number to connect (Return to cancel): ");
        if (!selection.trim()) return;
        chosen = workspaces[Number(selection) - 1];
      } finally {
        prompt.close();
      }
    }
    if (!chosen) throw Error("Select a listed Slack workspace.");
    const linked = await slack.linkWorkspace(chosen.handle, join(dir, "slack-desktop", chosen.id));
    return { id: linked.id, label: linked.workspace };
  } finally {
    await slack.close();
  }
}
export async function subscribeSlackDesktop(slack, workspace, db, receive, status) {
  try {
    const ready = await slack.qualify();
    if (ready.status !== "ready") throw Error("Reconnect " + workspace.label + " with zo-tags connect slack.");
    const sub = await slack.subscribe({
      tags: () => snapshot(db).tags.filter(tag => usesChannel(tag.channels, "Slack", workspace.id)).map(tag => "@" + tag.name),
      isRequest: text => !text.startsWith("Zo Tags · @") && !!matchTag(db, text, "Slack", workspace.id),
      onHealth: event => status(event.state, true),
      onRecovery: result => {
        if (result.status === "recovered") status("listening", true);
        // Recovery can be incomplete while the live socket is still listening.
      },
      async onObservation(observation) {
        const { message, scope } = observation;
        if (!observation.ownerParticipated) return;
        await receive({
          id: chatKey("slack-desktop", workspace.id, message.conversation),
          channel: "Slack", workspaceId: workspace.id, label: workspace.label + " · " + message.conversation,
          message: observation.messageId, text: message.text, time: Number(message.ts) * 1000,
          recovered: observation.origin === "recovered",
          reply: async text => {
            const result = await slack.reply(scope, text);
            if (result.disposition !== "confirmed") throw Error("Slack delivery " + result.disposition);
          },
        });
      },
    });
    return { close: () => slack.close(), terminated: sub.terminated };
  } catch (error) {
    await slack.close().catch(() => {});
    throw error;
  }
}
export async function startSlackDesktop(dir, key, workspace, db, receive, status) {
  const slack = await provider(dir, key, workspace.id);
  return subscribeSlackDesktop(slack, workspace, db, receive, status);
}
