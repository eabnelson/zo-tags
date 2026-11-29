// Pronto v0.5.3 embeds the signed helper as a base64 literal in each release CLI.
// Package the original signed bytes. The end user's Mac never downloads Pronto.
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const arch = process.argv[2] || process.arch;
const pins = {
  arm64: {
    cli: "af96f6b63f1a6e079392a55d98075ae96f6041207611314508082eb3078b81a1",
    helper: "8d0475d31e687fbc34eb5811b99e0b28669dc45e4e894d70aad782f523a98e19",
    header: "z/rt/gwAAAEAAAAA",
  },
  x64: {
    cli: "54a2967b1293e9f9036e054fe3cd6d510e59aae7383218a120fce5613261815b",
    helper: "83ba98c8f5eddc0dad23a0333ac3e062a0f9c5ced95283c0e3624ad09d4a8fcf",
    header: "z/rt/gcAAAEDAAAA",
  },
};
const pin = pins[arch];
if (!pin || process.platform !== "darwin") throw Error("Build on macOS for arm64 or x64.");
const cache = "dist/pronto-v0.5.3";
await mkdir(cache, { recursive: true });
const name = "pronto-darwin-" + arch;
const path = join(cache, name);
let bytes;
try {
  bytes = await readFile(path);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const url = "https://github.com/eabnelson/pronto/releases/download/v0.5.3/" + name;
  const res = await fetch(url);
  if (!res.ok) throw Error("Pronto download failed: " + res.status);
  bytes = Buffer.from(await res.arrayBuffer());
}
const hash = (data) => createHash("sha256").update(data).digest("hex");
if (hash(bytes) !== pin.cli) throw Error("Pronto release checksum mismatch.");
const start = bytes.indexOf('"' + pin.header) + 1;
const end = bytes.indexOf('"', start);
if (!start || end < start) throw Error("Pronto helper missing.");
const helper = Buffer.from(bytes.toString("ascii", start, end), "base64");
if (hash(helper) !== pin.helper) throw Error("Pronto helper checksum mismatch.");
const helperPath = join(cache, "slack-helper-" + arch);
await Bun.write(helperPath, helper);
const check = Bun.spawnSync(["/usr/bin/codesign", "--verify", "--strict",
  '-R=identifier "dev.pronto.slack-helper" and anchor apple generic and certificate leaf[subject.OU] = "9YCNUWK84C"', helperPath]);
if (check.exitCode !== 0) throw Error("Unverified Slack helper signature.");
const result = await Bun.build({
  entrypoints: ["src/cli.js"],
  compile: {target: "bun-darwin-" + arch, outfile: process.argv[3] || "dist/zo-tags"},
  define: {
    ZO_SLACK_HELPER: JSON.stringify(helper.toString("base64")),
    ZO_SLACK_HELPER_SHA: JSON.stringify(pin.helper),
  },
});
if (!result.success) throw new AggregateError(result.logs, "Build failed.");
