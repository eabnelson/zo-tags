import { homedir } from "node:os";
import { join } from "node:path";
import { lstat, readFile, readdir } from "node:fs/promises";
import { request } from "node:http";

const machinesDir = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
  "zo",
  "cli",
  "machines",
);
export async function machineIds() {
  return (await readdir(machinesDir).catch(() => []))
    .filter((f) => /^res_[a-zA-Z0-9]+\.json$/.test(f))
    .map((f) => f.slice(0, -5));
}
export async function identity(id) {
  if (!/^res_[a-zA-Z0-9]+$/.test(id)) throw Error("Invalid machine ID");
  const base = join(machinesDir, id);
  let socketPath = base + ".sock";
  try {
    socketPath = JSON.parse(
      await readFile(base + ".sockpath", "utf8"),
    ).socket_path;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const stat = await lstat(socketPath).catch(() => null);
  if (!stat?.isSocket() || stat.uid !== process.getuid())
    throw Error("Start this machine’s Zo connector before running Zo Tags.");
  const payload = await new Promise((resolve, reject) => {
    const req = request(
      { socketPath, path: "/token", signal: AbortSignal.timeout(45000) },
      async (res) => {
        try {
          if (res.statusCode !== 200)
            throw Error("Zo connector could not issue a machine token.");
          let body = "";
          for await (const chunk of res) body += chunk;
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end();
  });
  if (
    payload.machine_id !== id ||
    !payload.workspace_id ||
    !payload.access_token ||
    new URL(payload.api_origin).protocol !== "https:"
  )
    throw Error("Unexpected Zo connector identity");
  return payload;
}
export function client(
  binding,
  credential = () => identity(binding.machine_id),
) {
  async function post(path, body, headers = {}) {
    const auth = await credential();
    if (
      auth.workspace_id !== binding.workspace_id ||
      auth.api_origin !== binding.api_origin
    )
      throw Error("Workspace connection changed. Run setup again.");
    return fetch(binding.api_origin + "/zo-system-api/v1/" + path, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + auth.access_token,
        "Zo-Workspace-Id": binding.workspace_id,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }
  return {
    post,
    async call(action, input, query) {
      const res = await post("invoke", {
        action,
        input,
        options: { version: 1, ...(query ? { query } : {}) },
      });
      const data = await res.json();
      if (!res.ok || data.error || !("result" in data))
        throw Object.assign(
          new Error(
            action +
              " failed (" +
              (data.error?.code || res.status) +
              "). Request " +
              (data.request_id || "unknown"),
          ),
          { code: data.error?.code },
        );
      return data.result;
    },
  };
}
export async function listAgents(api, workspace_id) {
  const agents = [];
  let cursor;
  do {
    const page = await api.call(
      "zo.agent.list",
      { workspace_id },
      { ...(cursor ? { cursor } : {}), limit: 100 },
    );
    agents.push(
      ...page.agents.map((a) => ({ id: a.id, name: a.display_name })),
    );
    cursor = page.next_cursor;
  } while (cursor);
  return agents;
}
export async function agentTurn(api, id, text) {
  const { message_id, session_id } = await api.call("zo.agent.send", {
    agent_id: id,
    content: [{ type: "text", text }],
  });
  const end = Date.now() + 240000;
  while (Date.now() < end) {
    const message = await api.call("zo.message.get", {
      agent_id: id,
      message_id,
    });
    const outcome = message.delivery?.outcome;
    if (outcome === "completed") {
      const page = await api.call(
        "zo.agent_session.history",
        { session_id },
        { limit: 50 },
      );
      for (const item of page.items) {
        if (item.kind !== "response") continue;
        const answer = item.updates
          .filter(
            (u) =>
              u.sessionUpdate === "agent_message_chunk" &&
              u.content?.type === "text",
          )
          .map((u) => u.content.text)
          .join("");
        if (answer.trim()) return answer;
      }
      throw Error("Zo Agent completed without a text reply.");
    }
    if (outcome) throw Error("Zo Agent turn " + outcome);
    await Bun.sleep(2000);
  }
  throw Error("Zo Agent response timed out");
}
