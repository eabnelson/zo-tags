# Zo Tags

Use `@zo` in an enabled iMessage, WhatsApp, or Slack conversation to work with your Zo workspace. Everyone in that chat can invoke the tags assigned to its channel. The reply comes back to the same conversation. Slack channel and thread replies stay in the triggering thread. Ordinary Slack DMs reply inline.

The download runs as a background service on an enrolled Mac. A protected Website in your Zo workspace lets you add, rename and remove tags, choose their agents and channels, and see which channels are set up. Each tag can use Claude Code or Codex on the Mac, with Zo MCP attached on every turn, or run a specific workspace Agent. Local turns use your signed-in subscription. Workspace Agent turns use that Agent’s workspace billing and grants.

## Install on a connected Mac

Use macOS 15 or newer, an active [Zo connected machine](https://cloud.zo.computer), and a locally signed-in `claude` or `codex`. If you still need to enroll, use the workspace CLI’s `zo machine enroll --workspace <workspace>`. The connector and Zo Tags must run as the same macOS user.

1. Download the installer from the [latest release](https://github.com/eabnelson/zo-tags/releases/latest) and run `sh install.sh`. It selects Apple silicon or Intel, verifies the archive checksum, and installs `~/.local/bin/zo-tags`. You can also build from source.
2. Give the machine principal the workspace access you want everyone in enabled chats to use. Setup checks `zo.workspace.get`. Workspace Agent routes also need permission to list agents, send to the chosen Agent, and read the resulting message and session history.
3. Sign in once with `zo login --profile zo-tags-setup` as the human who will own the Website. Use an account that can publish Functions and Websites and share use of this machine. Run `zo-tags setup`. If both subscriptions are signed in, the default is Claude Code. Pass `--runtime codex` to choose Codex. For multiple enrollments, add `--machine res_ID`.
4. Open the URL printed by setup. Under **Tags**, choose an agent and the channels where each tag works. You can select any channel marked **Set up**. Linked Slack workspaces appear individually. Older Slack assignments cover all linked workspaces until you save specific selections. Saving an existing tag drops assignments to channels that are no longer set up. Leave all channels unchecked to pause a tag.
5. On the Mac, run `zo-tags chats list` after a new message in a conversation (on Slack, send a message containing your configured tag first). Run `zo-tags chats enable ID` with its listed ID, then send `@zo what workspace are we in?`. Use `zo-tags chats disable ID` to turn it off. Conversation labels and IDs stay on the Mac.

Setup runs one workspace-read probe using the selected subscription, publishes the Website, and installs a per-user LaunchAgent. Setup requests the website name `zo-tags`. If that address is taken, setup uses a machine-specific address. Existing machine-specific links keep working after an upgrade. The protected Website and its HTTP Function are bound to this machine. Zo sign-in gates access. The Function gets the machine-use grant on this one machine and dispatches a fixed settings command over Zo’s existing connector. The Mac needs to be online to read or change the settings. You can run `zo logout --profile zo-tags-setup` after publication. Runtime credentials come from the connector’s local token socket, independently of the publishing profile.

## Connect the three channels

- **iMessage** — Sign in to Messages. Install [imsg](https://github.com/steipete/imsg) with `brew install steipete/tap/imsg`. Grant macOS Full Disk Access to the process responsible for reading Messages and allow Automation to control Messages when prompted. Verify the channel status on the Website. Messages addressed from your Mac and other participants are eligible.
- **WhatsApp** — Install [wacli](https://github.com/openclaw/wacli) with `brew install openclaw/tap/wacli` and run `zo-tags connect whatsapp`. Scan the QR in WhatsApp → Linked devices. New pairings appear as **Zo Tags**. To change the label of an older Zo Tags pairing, log out that specific device on your phone and pair it again. This uses Pronto’s unofficial linked-device transport. WhatsApp may restrict accounts that use it.
- **Slack** — Sign in to the direct-download Slack desktop app on the Mac. Run `zo-tags connect slack`, choose the workspace and approve macOS access if prompted. Replies use your Slack account. To connect from an agent, use `zo-tags connect slack --list` and then `zo-tags connect slack --workspace ID` with the workspace the owner selected. Repeat for another workspace. In a supported conversation you have participated in, send your configured tag once for discovery. Match the workspace and Slack conversation ID in `zo-tags chats list`, enable that chat, then send a new tagged message to test it. Pronto’s opt-in desktop beta excludes App Store Slack and Slack Connect. If you previously connected a bot, Slack replies pause on upgrade until you connect a user account. [Upstream Slack provider](https://github.com/eabnelson/pronto/tree/v0.5.3/packages/slack)

Chat discovery stores identifiers and labels on the Mac. New chats start disabled. Only a tagged message from an enabled chat is submitted as a request. Replies are text, and every request starts a fresh turn. Participants can ask for anything the machine’s Zo grants allow, including changes to workspace resources. Disabling a chat prevents subsequent replies and new invocations. Work already started can have effects.

## Operate the service

`zo-tags status` prints the Website hostname, channel health, chats and tag routes. `zo-tags stop` and `zo-tags start` control the background service. Run `zo-tags setup` again to resume an interrupted publication or deploy a newer Website bundle. Re-running setup preserves tag routes, including a deleted default tag.

The per-machine settings database, provider checkpoints and service log live in `~/Library/Application Support/Zo Tags/<machine-id>/`. That directory contains credentials. The service retries unavailable channels independently. It requires a logged-in Mac user session. For troubleshooting, check the channel status, the service log, the connector, and the machine principal’s Zo permissions. Share management access using Zo’s protected Website sharing controls.

## Build and test

Install Bun 1.4.3, then run:

```sh
bun install --frozen-lockfile
bun run test
bun run build
dist/zo-tags --help
```

On a Mac, `scripts/package.sh` builds both release archives. The iMessage and WhatsApp adapters use [Pronto](https://github.com/eabnelson/pronto)’s published packages. Zo Tags is a standalone MIT-licensed project.
