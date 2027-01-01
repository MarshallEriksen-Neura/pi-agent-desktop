import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile, mkdir, link, symlink, utimes, unlink } from "node:fs/promises";
import { tmpdir, hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";

const source = (await Promise.all(["protocols", "runtime", "sidecar"].map(part =>
  readFile(new URL(`../src-tauri/src/image_${part}.mjs`, import.meta.url), "utf8")))).join("\n");
const runtimeSource = await readFile(new URL("../src-tauri/src/image_runtime.mjs", import.meta.url), "utf8");
const { readChatVision, rememberVisionRejection } = await import("data:text/javascript;base64," +
  Buffer.from(runtimeSource + "\nexport { readChatVision, rememberVisionRejection };").toString("base64"));

function useProfile(t, dir) {
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  });
}
const protocol = {
  id: "custom-paint", label: "Painter", path: "paint",
  body: { model: "$model", text: "$prompt" }, resultPath: "images.*.b64_json",
};

async function fixture(t, dist) {
  const dir = await mkdtemp(join(tmpdir(), "pi-desktop-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const helper = join(dir, "helper.mjs");
  await writeFile(helper, source);
  if (!dist) {
    dist = join(dir, "fixture.mjs");
    await writeFile(dist, `
      import { readFileSync } from "node:fs";
      export const ModelRuntime = { create: async () => {
        const {providers} = JSON.parse(readFileSync("models.json", "utf8"));
        return {
          getProvider: id => providers[id],
          getModelsOfType: type => Object.entries(providers).flatMap(([provider, config]) =>
            (config.models ?? []).filter(m => m.type === type).map(m => ({ ...m, provider }))),
          getAuth: async id => {
            if (providers[id].apiKey === "!unexpected") process.exit(9);
            return {auth: {apiKey: providers[id].apiKey, headers: providers[id].headers}};
          }
        };
      }};
    `);
  }
  const configure = providers => writeFile(join(dir, "models.json"), JSON.stringify({ providers }));
  await configure({});
  function run(action) {
    return new Promise((resolve, reject) => {
      const child = execFile(process.execPath, [helper, dist], {
        cwd: dir, env: { ...process.env, NODE_OPTIONS: "", PI_CODING_AGENT_DIR: dir }, windowsHide: true,
        timeout: 30000, maxBuffer: 2 * 1024 * 1024,
      }, (error, stdout) => {
        if (error) return reject(error);
        try {
          assert.doesNotMatch(stdout, /fixture-secret|injected-header|leaked-key/);
          resolve(JSON.parse(stdout));
        } catch (e) { reject(e); }
      });
      child.stdin.end(JSON.stringify(action));
    });
  }
  return { run, configure, dir, directory: join(dir, "image-apis") };
}

test("offline catalog projects only native model capabilities, never resolves credentials", async t => {
  const { run, configure } = await fixture(t);
  await configure({ fixture: { apiKey: "!unexpected", models: [
    { type: "image", id: "mock/painter", api: "extension-images", input: ["text", "image"],
      headers: { secret: "injected-header" } },
    { type: "image", id: "mock/editor", api: "extension-images", input: ["image"] },
    { type: "chat", id: "vision", input: ["text", "image"] },
  ] } });
  assert.deepEqual(await run({ operation: "catalog" }), { catalog: { protocols: [], issues: [], models: [
    { provider: "fixture", id: "mock/painter", api: "extension-images", input: true, generate: true, edit: true, known: true },
    { provider: "fixture", id: "mock/editor", api: "extension-images", input: true, generate: false, edit: true, known: true },
  ] } });
});

test("only a dead same-host descriptor writer can lose an old lock", async t => {
  const { run, directory } = await fixture(t);
  const lock = join(directory, ".write.lock");
  const host = createHash("sha256").update(hostname()).digest("hex");
  await mkdir(lock, { recursive: true });
  const save = () => run({ operation: "saveProtocol", protocol, expectedRevision: null });
  const live = join(lock, host + "." + process.pid + "." + randomUUID());
  await writeFile(live, "");
  await utimes(lock, 1, 1);
  assert.deepEqual(await save(), { error: "conflict" });
  await unlink(live);
  await writeFile(join(lock, host + ".2147483647." + randomUUID()), "");
  await utimes(lock, 1, 1);
  assert.equal((await save()).catalog.protocols[0].id, protocol.id);
});

test("protocol writes are revision checked, block in-use deletion and reject invalid files", async t => {
  const { run, directory, configure } = await fixture(t);
  const save = (value, expectedRevision = null) => run({ operation: "saveProtocol", protocol: value, expectedRevision });
  const remove = expectedRevision => run({ operation: "removeProtocol", id: protocol.id, expectedRevision });
  const replies = await Promise.all([save(protocol), save(protocol)]);
  const saved = replies.find(reply => reply.catalog).catalog.protocols[0];
  assert.match(saved.revision, /^[a-f0-9]{64}$/);
  assert.ok(replies.some(reply => reply.error === "conflict"));
  const changed = await save({ ...protocol, label: "New label" }, saved.revision);
  const revision = changed.catalog.protocols[0].revision;
  assert.notEqual(revision, saved.revision);
  assert.deepEqual(await save(protocol, saved.revision), { error: "conflict" });
  assert.deepEqual(await remove(saved.revision), { error: "conflict" });
  assert.deepEqual(await save({ ...protocol, path: "//invalid.invalid" }, revision), { error: "invalidProtocol" });
  await configure({ demo: { models: [{ type: "image", api: protocol.id, id: "custom", input: ["text", "image"] }] } });
  assert.deepEqual(await remove(revision), { error: "inUse" });
  assert.equal((await run({ operation: "catalog" })).catalog.models[0].edit, false);
  await configure({});
  assert.deepEqual((await remove(revision)).catalog.protocols, []);
  const file = join(directory, protocol.id + ".json");
  await writeFile(file, "broken");
  assert.deepEqual(await save(protocol), { error: "invalidProtocol" });
  assert.equal(await readFile(file, "utf8"), "broken");
  assert.deepEqual(await remove(null), { error: "invalidProtocol" });
});

test("linked descriptors and linked protocol directories cannot receive writes", async t => {
  const { run, directory, dir } = await fixture(t);
  const outside = join(dir, "outside");
  await mkdir(outside);
  const file = join(outside, protocol.id + ".json");
  await writeFile(file, JSON.stringify(protocol));
  await symlink(outside, directory, process.platform === "win32" ? "junction" : "dir");
  const save = () => run({ operation: "saveProtocol", protocol, expectedRevision: null });
  assert.equal((await save()).error, "unavailable");
  await rm(directory, { recursive: true });
  await mkdir(directory);
  await link(file, join(directory, protocol.id + ".json"));
  assert.equal((await save()).error, "invalidProtocol");
  assert.equal(await readFile(file, "utf8"), JSON.stringify(protocol));
});

async function loopback(t) {
  const server = createServer();
  const requests = [];
  server.on("request", (req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/redirect/models") {
      res.writeHead(302, { location: "/other/models" }).end();
    } else if (req.url === "/error/models") {
      res.writeHead(403).end("leaked-key");
    } else if (req.url === "/vision/models") {
      res.end(JSON.stringify({ data: [
        { id: "private-vision", input_modalities: ["text", "image"] },
        { id: "private-text", architecture: { input_modalities: ["text"] } },
        { id: "private-input", input: ["IMAGE"] },
        { id: "private-yes", capabilities: { vision: true } },
        { id: "private-no", capabilities: { vision: false } },
        { id: "private-editor", supported_endpoints: ["images/edits"] },
        { id: "private-output", output_modalities: ["image"] },
        { id: "private-unknown" },
      ] }));
    } else if (req.url.startsWith("/google/models")) {
      if (req.url.includes("pageToken=")) res.end(JSON.stringify({ models: [{ name: "models/plain" }] }));
      else res.end(JSON.stringify({ models: [{ name: "models/custom", outputModalities: ["IMAGE"] }], nextPageToken: "next" }));
    } else {
      res.end(JSON.stringify({ data: [
        { id: "paint", architecture: { input_modalities: ["text", "image"], output_modalities: ["text", "image"] },
          supported_endpoints: ["/v1/chat/completions"], headers: "injected-header" },
        { id: "vision", input_modalities: ["text", "image"], output_modalities: ["text"] },
        { id: "image-editor", supported_endpoints: ["images/edits"] },
        { id: "id-only" }, { id: "id-only" },
      ] }));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, root: "http://127.0.0.1:" + server.address().port };
}

async function verifyDiscovery(t, dist) {
  const { configure, run } = await fixture(t, dist);
  const { requests, root } = await loopback(t);
  const empty = { api: "openai-responses", apiKey: "fixture-secret", headers: { "X-Test": "injected-header" } };
  await configure({
    demo: { ...empty, baseUrl: root + "/proxy/v1/" },
    googlefixture: { ...empty, baseUrl: root + "/google", api: "google-generative-ai" },
    blocked: { ...empty, baseUrl: root + "/redirect" },
    failed: { ...empty, baseUrl: root + "/error" },
  });
  const discover = provider => run({ operation: "discover", provider });
  const result = await discover("demo");
  assert.deepEqual(result.catalog?.models.map(({ id, api, generate, input, edit, known }) =>
    [id, api, generate, input, edit, known]), [
    ["paint", "openrouter-chat-images", true, true, false, true],
    ["vision", "", false, true, false, true],
    ["image-editor", "openai-images", false, true, true, true],
    ["id-only", "", false, false, false, false],
  ], JSON.stringify(result));
  assert.equal(requests[0].url, "/proxy/v1/models");
  assert.equal(requests[0].headers.authorization, "Bearer fixture-secret");
  assert.equal(requests[0].headers["x-test"], "injected-header");
  const google = await discover("googlefixture");
  assert.deepEqual(google.catalog.models.map(m => [m.id, m.api]), [["custom", "google-generative-ai-image"], ["plain", ""]]);
  assert.equal(requests[1].headers["x-goog-api-key"], "fixture-secret");
  assert.equal(requests[1].headers.authorization, undefined);
  assert.equal(requests[2].url, "/google/models?pageToken=next");
  if (!dist) {
    assert.deepEqual(await discover("blocked"), { error: "network" });
    assert.deepEqual(await discover("failed"), { error: "http:403" });
    assert.deepEqual(await discover("none"), { error: "missingModel" });
    assert.equal(requests.length, 5);
  }
}

test("chat vision caches explicit provider declarations only and honors scoped, expiring rejections", async t => {
  const { configure, run, dir } = await fixture(t);
  const { root } = await loopback(t);
  const provider = "private-provider";
  const base = root + "/vision";
  useProfile(t, dir);
  await configure({ [provider]: { baseUrl: base, apiKey: "fixture-secret" } });
  const check = id => readChatVision(provider, base, id);
  const discover = () => run({ operation: "discover", provider });
  const cache = join(dir, ".pi-desktop-vision-catalog-v1.json");
  await run({ operation: "catalog" });
  assert.equal(check("private-vision"), undefined);
  await assert.rejects(readFile(cache), { code: "ENOENT" });
  const result = await discover();
  assert.equal(result.catalog.models.length, 8);
  assert.deepEqual(Object.keys(result.catalog).sort(), ["issues", "models", "protocols"]);
  assert.deepEqual(result.catalog.models.map(m => check(m.id)),
    [true, false, true, true, false, undefined, undefined, undefined]);
  assert.equal(readChatVision("other", base, "private-vision"), undefined);
  assert.equal(readChatVision(provider, base + "/other", "private-vision"), undefined);
  assert.doesNotMatch(await readFile(cache, "utf8"), /private-|127\.0\.0\.1|fixture-secret/);
  rememberVisionRejection(provider, base, "private-vision");
  assert.equal(check("private-vision"), false);
  assert.equal(check("private-yes"), true);
  assert.equal(readChatVision("other", base, "private-vision"), undefined);
  assert.equal(readChatVision(provider, base + "/other", "private-vision"), undefined);
  await discover();
  assert.equal(check("private-vision"), false);
  const rejected = join(dir, ".pi-desktop-vision-rejected-v1.json");
  assert.doesNotMatch(await readFile(rejected, "utf8"), /private-|127\.0\.0\.1|fixture-secret/);
  const other = join(dir, "project");
  await mkdir(other);
  process.env.PI_CODING_AGENT_DIR = other;
  assert.equal(check("private-vision"), undefined);
  process.env.PI_CODING_AGENT_DIR = dir;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(8 * 86400000);
  assert.equal(check("private-vision"), true);
  t.mock.timers.tick(23 * 86400000);
  assert.equal(check("private-vision"), undefined);
});

test("unsafe vision files are ignored and cannot block provider discovery or overwrite another file", async t => {
  const { configure, run, dir } = await fixture(t);
  const { root } = await loopback(t);
  const base = root + "/vision";
  useProfile(t, dir);
  await configure({ demo: { baseUrl: base } });
  const cache = join(dir, ".pi-desktop-vision-catalog-v1.json");
  const rejected = join(dir, ".pi-desktop-vision-rejected-v1.json");
  const other = join(dir, "other");
  await writeFile(other, "keep");
  await link(other, cache);
  await link(other, rejected);
  assert.ok((await run({ operation: "discover", provider: "demo" })).catalog);
  rememberVisionRejection("demo", base, "private-vision");
  assert.equal(readChatVision("demo", base, "private-vision"), undefined);
  assert.equal(await readFile(other, "utf8"), "keep");
  assert.equal(await readFile(cache, "utf8"), "keep");
  assert.equal(await readFile(rejected, "utf8"), "keep");
  await unlink(rejected);
  await unlink(cache);
  await writeFile(cache, "x".repeat(2 * 1024 * 1024 + 1));
  assert.ok((await run({ operation: "discover", provider: "demo" })).catalog);
  assert.equal(readChatVision("demo", base, "private-vision"), undefined);
});

test("discovery separates image, edit, vision and unknown models and refuses redirects", t => verifyDiscovery(t));
test("installed Pi resolves provider-level discovery auth with no configured model entries",
  { skip: !process.env.PI_IMAGE_TEST_DIST, timeout: 70000 }, t => verifyDiscovery(t, process.env.PI_IMAGE_TEST_DIST));
