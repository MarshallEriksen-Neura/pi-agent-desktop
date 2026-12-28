import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

// Only inspect static files. Never start Pi or load extension code.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const name = "@earendil-works/pi-coding-agent";
const candidates = [process.argv.slice(2).find((v) => !v.startsWith("--")) ?? process.env.PI_CLI_PACKAGE_DIR].filter(Boolean);
if (!candidates.length) {
  candidates.push(join(root, "node_modules", name));
  for (const bin of (process.env.PATH ?? "").split(delimiter)) {
    if (bin) candidates.push(join(bin, "node_modules", name), join(bin, "../lib/node_modules", name));
  }
}
const pkg = candidates.find((dir) => existsSync(join(dir, "package.json")));
if (!pkg) throw new Error("Pass the Pi CLI package directory as the first argument");
const upstream = (file) => read(join(pkg, file));
const meta = JSON.parse(upstream("package.json"));
if (meta.name !== name) throw new Error("Unexpected Pi package");
const baseline = read(join(root, "src/lib/pi/compatibility.ts")).match(/REVIEWED_PI = "([^"]+)"/)[1];
const desktop = read(join(root, "src/lib/pi/protocol.ts"));
const commands = upstream("dist/modes/rpc/rpc-types.d.ts").split("export type RpcCommand =")[1].split("export type RpcResponse =")[0];
const types = (text) => new Set([...text.matchAll(/\btype: "([a-z_]+)"/g)].map((m) => m[1]));
const available = types(desktop.split("export type PiCommand =")[1].split("export type PiCommandType")[0]);
const required = types(commands);
const events = types(desktop.split("export type PiEvent =")[1]);
const eventNames = [...upstream("docs/json.md").matchAll(/^\| .([a-z_]+). \|/gm)].map((m) => m[1])
  .filter((n) => /^(agent_|turn_|message_|tool_execution_|queue_|entry_|session_|thinking_level_)/.test(n));
const diff = (left, right) => [...left].filter((n) => !right.has(n));
const errors = [];
if (meta.version !== baseline) errors.push("Review CLI " + meta.version + " against " + baseline);
for (const cmd of diff(required, available)) errors.push("Missing desktop command: " + cmd);
for (const cmd of diff(available, required)) errors.push("Command removed upstream: " + cmd);
for (const event of diff(eventNames, events)) errors.push("Missing desktop event: " + event);
if (!eventNames.length || !required.size) errors.push("Unrecognized upstream protocol format");
const contracts = { rpc: upstream("dist/modes/rpc/rpc-types.d.ts"), events: upstream("docs/json.md"), extensionUI: upstream("docs/rpc-extension-ui.md") };
for (const key of ["settings", "models", "mcp"]) {
  const schema = JSON.parse(upstream("schemas/" + key + ".schema.json"));
  for (const [field, item] of Object.entries(schema.properties)) contracts[key + "." + field] = JSON.stringify(item);
  delete schema.properties;
  contracts[key + ".root"] = JSON.stringify(schema);
}
const actual = Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, createHash("sha256").update(v).digest("hex")]));
if (process.argv.includes("--print-baseline")) {
  console.log(JSON.stringify(actual, null, 2));
} else {
  const expected = JSON.parse(read(join(root, "scripts/pi-cli-contracts.json")));
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (actual[key] !== expected[key]) errors.push("Upstream contract changed: " + key);
  }
  console.log("Pi", meta.version, required.size, "commands,", eventNames.length, "event rows,", Object.keys(actual).length, "contract fingerprints");
  if (errors.length) { console.error(errors.join("\n")); process.exitCode = 1; }
}
