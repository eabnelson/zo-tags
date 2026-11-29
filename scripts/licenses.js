import {
  readdirSync,
  readFileSync,
  existsSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { join } from "node:path";
const destination = process.argv[2];
function collect(modules) {
  for (const name of readdirSync(modules)) {
    if (name.startsWith(".")) continue;
    if (name.startsWith("@")) {
      collect(join(modules, name));
      continue;
    }
    const dir = join(modules, name),
      manifest = join(dir, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest));
    const out = join(
      destination,
      pkg.name.replace("/", "-") + "-" + pkg.version,
    );
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(out, "package.txt"),
      pkg.name + " " + pkg.version + "\n" + JSON.stringify(pkg.license) + "\n",
    );
    for (const file of readdirSync(dir).filter((f) =>
      /^(licen[cs]e|copying|notice)(\.|$)/i.test(f),
    )) {
      writeFileSync(join(out, file), readFileSync(join(dir, file)));
    }
    if (existsSync(join(dir, "node_modules")))
      collect(join(dir, "node_modules"));
  }
}
collect("node_modules");
