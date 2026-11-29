import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function command(
  file,
  args,
  { input, timeout = 60000, env = process.env, cwd } = {},
) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout, killSignal: "SIGKILL", env, cwd, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            Error(
              file.split("/").pop() + " exited " + (error.code || error.signal),
            ),
          );
        else resolve({ stdout, stderr });
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
function accountEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      /^(OPENAI_|ANTHROPIC_|CLAUDE_CODE_USE_|CODEX_API_KEY|SLACK_|ZO_CLOUD_ACCESS_TOKEN)/.test(
        key,
      )
    )
      delete env[key];
  }
  return env;
}
async function subscribed(name) {
  const path = Bun.which(name);
  if (!path) return false;
  try {
    const { stdout, stderr } = await command(
      path,
      name === "codex" ? ["login", "status"] : ["auth", "status", "--json"],
      { env: accountEnv() },
    );
    if (name === "codex")
      return /logged in using ChatGPT/i.test(stdout + stderr);
    const auth = JSON.parse(stdout);
    return auth.loggedIn && auth.authMethod === "claude.ai";
  } catch {
    return false;
  }
}
export async function subscriptions() {
  const result = [];
  for (const name of ["claude", "codex"])
    if (await subscribed(name)) result.push(name);
  return result;
}
// Keep the workspace bearer in the sidecar. Only this one turn receives the
// random loopback URL. The connector refreshes Zo credentials on each POST.
export function mcpBridge(api, workspace) {
  const path = "/" + crypto.randomUUID();
  let verified = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1024 * 1024,
    idleTimeout: 60,
    async fetch(req) {
      if (new URL(req.url).pathname !== path || req.headers.has("origin"))
        return new Response(null, { status: 403 });
      if (req.method !== "POST")
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      try {
        const msg = await req.json();
        const headers = { Accept: "application/json, text/event-stream" };
        const version = req.headers.get("mcp-protocol-version");
        if (version) headers["MCP-Protocol-Version"] = version;
        const res = await api.post(
          "mcp?catalog=scoped&workspace_id=" + encodeURIComponent(workspace),
          msg,
          headers,
        );
        const body = await res.text();
        if (
          res.ok &&
          msg.method === "tools/call" &&
          msg.params?.name === "zo--workspace--get"
        ) {
          const result = JSON.parse(body).result;
          if (
            !result?.isError &&
            result?.structuredContent?.result?.id === workspace
          )
            verified = true;
        }
        return new Response(body || null, {
          status: res.status,
          headers: {
            "Content-Type":
              res.headers.get("content-type") || "application/json",
          },
        });
      } catch {
        return new Response("Workspace MCP unavailable", { status: 502 });
      }
    },
  });
  return {
    url: "http://127.0.0.1:" + server.port + path,
    verified: () => verified,
    close: () => server.stop(true),
  };
}
export async function localTurn(
  api,
  workspace,
  runtime,
  request,
  probe = false,
) {
  if (!["claude", "codex"].includes(runtime)) throw Error("Unknown runtime");
  if (!(await subscribed(runtime)))
    throw Error("Sign in to " + runtime + " with a subscription.");
  const cwd = await mkdtemp(join(tmpdir(), "zo-tags-turn-"));
  const bridge = mcpBridge(api, workspace);
  const system =
    "You are answering a tagged message on behalf of a Zo workspace. Use the zo MCP tools for workspace tasks. Return a concise plain-text reply for the same conversation. Workspace ID: " +
    workspace +
    ".";
  try {
    const options = { cwd, env: accountEnv(), timeout: 240000, input: request };
    let answer;
    if (runtime === "claude") {
      const args = [
        "--print",
        "--no-session-persistence",
        "--output-format",
        "json",
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({
          mcpServers: { zo: { type: "http", url: bridge.url } },
        }),
        "--tools",
        "",
        "--allowedTools",
        "mcp__zo__*",
        "--permission-mode",
        "dontAsk",
        "--setting-sources",
        "",
        "--system-prompt",
        system,
      ];
      const data = JSON.parse((await command("claude", args, options)).stdout);
      if (data.is_error) throw Error("Claude Code could not complete the turn");
      answer = data.result;
    } else {
      const output = join(cwd, "answer");
      const args = [
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "--disable",
        "shell_tool",
        "--disable",
        "unified_exec",
        "-c",
        'approval_policy="never"',
        "-c",
        'web_search="disabled"',
        "-c",
        "mcp_servers.zo.url=" + JSON.stringify(bridge.url),
        "-c",
        "mcp_servers.zo.required=true",
        "-c",
        'mcp_servers.zo.default_tools_approval_mode="approve"',
        "--output-last-message",
        output,
        "-",
      ];
      await command("codex", args, {
        ...options,
        input: system + "\n\n" + request,
      });
      answer = await readFile(output, "utf8");
    }
    if (probe && !bridge.verified())
      throw Error(
        runtime +
          " did not successfully read the selected workspace through MCP.",
      );
    if (!answer?.trim()) throw Error(runtime + " returned an empty reply");
    return answer.trim();
  } finally {
    bridge.close();
    await rm(cwd, { force: true, recursive: true });
  }
}
