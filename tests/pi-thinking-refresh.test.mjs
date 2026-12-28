import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import test from "node:test";

// Run with PI_CLI_PACKAGE_DIR pointing at a local Pi installation. Pi's actual
// catalog code runs in the child, with the transport intercepted before import.
const root = process.env.PI_CLI_PACKAGE_DIR;
const helper = resolve("src-tauri/src/provider_auth_sidecar.mjs");
const fakeNetwork = String.raw`
import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  const request = new URL(url);
  const headers = Object.fromEntries(new Headers(init.headers));
  appendFileSync(process.env.CALLS, JSON.stringify({ url, headers, redirect: init.redirect, credentials: init.credentials }) + "\n");
  if (!request.pathname.endsWith("/anthropic")) return new Response(null, { status: 404 });
  if (process.env.SCENARIO === "error") throw new Error("unreachable");
  if (process.env.SCENARIO === "304") return new Response(null, { status: 304 });
  const model = { id: "claude-offline-probe", api: "anthropic-messages", reasoning: true,
    thinkingLevelMap: { off: null, xhigh: "xhigh", max: "max" },
    headers: { authorization: "never-cache-this" }, compat: { forceAdaptiveThinking: true, other: "never-cache-this" } };
  if (process.env.SCENARIO === "malformed") model.thinkingLevelMap.max = {};
  const disabled = { id: "claude-opus-4-8", api: "anthropic-messages", reasoning: false };
  const body = process.env.SCENARIO === "oversized" ? "x".repeat(4194305) : JSON.stringify({ models: [model, disabled] });
  return new Response(body, { headers: { etag: '"v1"', "last-modified": "Mon, 01 Jan 2035 00:00:00 GMT" } });
};
`;

test("real Pi public catalog refresh survives restart, expiry, 304 and offline failures", { skip: !root }, (t) => {
  const temp = mkdtempSync(join(tmpdir(), "pi-thinking-refresh-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const calls = join(temp, "calls.jsonl");
  const cache = join(temp, "cache");
  const stub = join(temp, "fixture.mjs");
  writeFileSync(stub, fakeNetwork);
  const run = (mode, scenario = "ok", offline = false) => {
    writeFileSync(calls, "");
    const child = spawnSync(process.execPath, ["--import", pathToFileURL(stub).href, helper, join(root, "dist/index.js"), "thinking-models", cache, mode], {
      cwd: temp, encoding: "utf8", timeout: 30000, maxBuffer: 5 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp, USERPROFILE: temp,
        PI_CODING_AGENT_DIR: temp, CALLS: calls, SCENARIO: scenario, ...(offline ? { PI_OFFLINE: "1" } : {}) },
    });
    assert.equal(child.status, 0, (child.error?.message ?? child.stderr) + child.stdout.slice(0, 150));
    const output = JSON.parse(child.stdout);
    const requests = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    for (const request of requests) {
      assert.equal(new URL(request.url).origin, "https://pi.dev");
      assert.equal(request.redirect, "error");
      assert.equal(request.credentials, "omit");
      assert.ok(Object.keys(request.headers).every((key) => ["accept", "user-agent", "if-none-match"].includes(key)));
      assert.match(request.headers["user-agent"], /pi-coding-agent/);
    }
    if (offline || mode === "offline") assert.deepEqual(requests, []);
    return { models: output.models, request: requests.find((r) => new URL(r.url).pathname.endsWith("/anthropic")) };
  };
  const probe = (models) => models?.find((m) => m.id === "claude-offline-probe");
  const first = run("refresh");
  assert.ok(first.request);
  assert.equal(probe(first.models)?.thinkingLevelMap.max, "max");
  const file = join(cache, readdirSync(cache).find((s) => s.endsWith(".json")));
  assert.doesNotMatch(readFileSync(file, "utf8"), /never-cache-this/);
  const restored = run("offline", "ok", true).models;
  assert.deepEqual(probe(restored), probe(first.models));
  assert.equal(restored.find((m) => m.provider === "anthropic" && m.id === "claude-opus-4-8")?.reasoning, false);
  assert.equal(run("refresh", "ok", true).models, null);
  assert.equal(run("refresh").request, undefined);
  const expire = () => {
    const stored = JSON.parse(readFileSync(file, "utf8"));
    stored.anthropic.checkedAt = Date.now() - 5 * 3600000;
    writeFileSync(file, JSON.stringify(stored));
  };
  expire();
  const unchanged = run("refresh", "304");
  assert.equal(unchanged.request.headers["if-none-match"], '"v1"');
  assert.equal(unchanged.models, null);
  assert.ok(JSON.parse(readFileSync(file, "utf8")).anthropic.checkedAt > Date.now() - 60000);
  expire();
  for (const scenario of ["error", "malformed", "oversized"]) {
    const failed = run("refresh", scenario);
    assert.ok(failed.request);
    assert.equal(failed.models, null);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).anthropic.models[0].id, "claude-offline-probe");
  }
  assert.deepEqual(probe(run("offline").models), probe(first.models));
  const excessive = JSON.parse(readFileSync(file, "utf8"));
  excessive.anthropic.models = Array.from({ length: 8192 }, (_, i) => ({
    provider: "anthropic", api: "anthropic-messages", id: "fake-" + i, reasoning: true,
  }));
  writeFileSync(file, JSON.stringify(excessive));
  assert.ok(run("offline").models.some((m) => m.provider === "anthropic" && m.id === "claude-opus-4-8"));
  writeFileSync(file, "{");
  const fallback = run("offline").models;
  assert.ok(fallback.length > 0);
  assert.equal(probe(fallback), undefined);
});
