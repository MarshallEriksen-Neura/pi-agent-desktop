import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const launcher = resolve("remote-launcher/pi-desktop-launcher");
const posix = process.platform !== "win32";
const run = (env, ...args) => spawnSync("sh", [launcher, ...args], {
  env, encoding: "utf8", maxBuffer: 9 * 1024 * 1024, timeout: 20_000,
});
const encode = (payload) => Buffer.from(JSON.stringify({ protocolVersion: 1, ...payload })).toString("base64");
const reply = (result) => {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};
const call = (env, request) => reply(run(env, "--sessions", encode(request)));
const sync = (env, cwd, expectedServerId, known = []) =>
  reply(run(env, "--sessions-sync", encode({ operation: "sync", cwd, expectedServerId, known })));
const jsonl = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const writeSession = (dir, cwd, id, ...rows) => {
  const path = join(dir, id + ".jsonl");
  writeFileSync(path, jsonl({ type: "session", version: 3, id, cwd, timestamp: "2026-12-25T00:00:00Z" }, ...rows));
  return path;
};

async function scoped(callback) {
  const base = mkdtempSync(join(tmpdir(), "pi-remote-sessions-"));
  try {
    const home = join(base, "home");
    const cwd = join(base, "remote-project");
    const custom = join(base, "native-sessions");
    for (const dir of [home, cwd, custom]) mkdirSync(dir);
    const env = { ...process.env, HOME: home, PI_CODING_AGENT_DIR: "", PI_CODING_AGENT_SESSION_DIR: custom };
    await callback({ base, home, cwd, custom, env });
  } finally { rmSync(base, { recursive: true, force: true }); }
}

test("an SSH account can list, read, rename, and restore historical Pi sessions", { skip: !posix }, async () => {
  await scoped(({ base, cwd, custom, env }) => {
    const projects = call(env, { operation: "projects" });
    assert.deepEqual(projects.projects, []);
    const { serverId } = projects;
    const other = join(base, "other-project");
    mkdirSync(other);
    const id = "session-123";
    const raw = writeSession(custom, cwd, id,
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Check the project" }] } },
      { type: "session_info", name: "Original title" },
    );
    const foreignPath = writeSession(custom, other, "other-session");
    symlinkSync(foreignPath, join(custom, "fake-session.jsonl"));
    appendFileSync(raw, JSON.stringify({ type: "message", message: { role: "assistant", content: "incomplete" } }));
    const list = call(env, { operation: "list", cwd, expectedServerId: serverId });
    assert.deepEqual(list.sessions.map(({ id, name }) => ({ id, name })), [{ id, name: "Original title" }]);
    assert.equal(list.cwd, cwd);
    assert.equal(list.serverId, serverId);
    assert.deepEqual(call(env, { operation: "projects" }).projects, []);
    const session = { cwd, expectedServerId: serverId, sessionId: id };
    const [initial] = sync(env, cwd, serverId).changes;
    assert.equal(list.sessions[0].metadataVersion, undefined);
    assert.equal(call(env, { ...session, operation: "read" }).transcript.includes("incomplete"), false);
    assert.equal(call(env, { ...session, operation: "activate" }).resumePath, raw);
    assert.equal(call(env, { ...session, operation: "read", cwd: other }).errorCode, "sessionNotFound");
    assert.equal(call(env, { ...session, operation: "read", sessionId: "../other" }).errorCode, "invalidSessionRequest");
    assert.equal(call(env, {
      ...session, operation: "rename", name: "Should not write", expectedServerId: randomUUID(),
      expectedMetadataVersion: initial.metadataVersion,
    }).errorCode, "serverIdentityChanged");
    assert.equal(call(env, { ...session, operation: "read" }).session.name, "Original title");
    const renamed = call(env, {
      ...session, operation: "rename", name: "Continued on another computer",
      expectedMetadataVersion: initial.metadataVersion,
    }).session;
    assert.equal(renamed.name, "Continued on another computer");
    assert.equal(renamed.nameSource, "metadata");
    const deleted = call(env, { ...session, operation: "trash", expectedMetadataVersion: renamed.metadataVersion }).session;
    assert.ok(deleted.deletedAt > 0);
    assert.equal(call(env, { operation: "list", cwd }).sessions[0].trashed, true);
    assert.equal(existsSync(raw), true);
    assert.equal(call(env, { ...session, operation: "activate" }).errorCode, "sessionNotFound");
    assert.equal(call(env, { ...session, operation: "restore", expectedMetadataVersion: deleted.metadataVersion }).session.trashed, undefined);
    assert.equal(call(env, { ...session, operation: "activate" }).resumePath, raw);
    appendFileSync(raw, "x".repeat(2 * 1024 * 1024));
    assert.equal(call(env, { ...session, operation: "read" }).errorCode, "sessionTooLarge");
  });
});

test("SSH titles recover long first prompts and leave unnamed history empty", { skip: !posix }, async () => {
  await scoped(({ cwd, custom, env }) => {
    const message = (role, content) => ({ type: "message", message: { role, content } });
    const padding = "x".repeat(20 * 1024);
    writeSession(custom, cwd, "long-prompt", message("user", "第一条提问 " + padding),
      message("assistant", padding), message("user", "later"));
    writeSession(custom, cwd, "large-system", message("system", padding),
      message("user", [{ type: "text", text: "Check\n the workspace" }]), message("assistant", padding));
    writeSession(custom, cwd, "no-prompt", message("assistant", "Assistant output"));
    writeSession(custom, cwd, "custom-name", { type: "session_info", name: "Pi session" });
    const incomplete = writeSession(custom, cwd, "partial");
    appendFileSync(incomplete, JSON.stringify(message("user", padding)));
    const { sessions, serverId } = call(env, { operation: "list", cwd });
    for (const rows of [sessions, sync(env, cwd, serverId).changes]) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      assert.equal(byId.get("long-prompt").name, ("第一条提问 " + padding).slice(0, 60));
      assert.equal(byId.get("long-prompt").nameSource, "prompt");
      assert.equal(byId.get("large-system").name, "Check the workspace");
      assert.equal(byId.get("no-prompt").name, "");
      assert.equal(byId.get("partial").name, "");
      assert.equal(byId.get("custom-name").nameSource, "native");
    }
  });
});

test("history can discover legacy default roots after activating a project-local Pi agent", { skip: !posix }, async () => {
  await scoped(({ home, cwd, custom, env }) => {
    const isolated = join(cwd, ".pi", "agent");
    const encoded = "--" + cwd.slice(1).replaceAll("/", "-") + "--";
    const legacy = join(home, ".pi", "agent", "sessions", encoded);
    mkdirSync(isolated, { recursive: true });
    writeFileSync(join(isolated, "models.json"), "{}");
    mkdirSync(legacy, { recursive: true });
    writeSession(legacy, cwd, "legacy-id");
    writeSession(custom, cwd, "new-id");
    const listed = call(env, { operation: "list", cwd });
    assert.deepEqual(listed.sessions.map(({ id }) => id).sort(), ["legacy-id", "new-id"]);
  });
});

const waitFor = async (check, description) => {
  const deadline = Date.now() + 10_000;
  do {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 90));
  } while (Date.now() < deadline);
  assert.fail(description);
};

function attachLive(env, task) {
  const mode = task.expectedNativeSessionId === undefined ? "--attach-session" : "--attach-native-session";
  const child = spawn("sh", [launcher, mode, encode(task)], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  const frames = [];
  let pending = "";
  let stderr = "";
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, stderr }));
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    for (const line of lines) frames.push(JSON.parse(line));
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  return {
    exited,
    terminate: (signal = "SIGKILL") => child.kill(signal),
    waitFrame: (type) => waitFor(() => frames.find((frame) => frame.type === type), `missing ${type} frame`),
    waitFailure: (errorCode) => waitFor(
      () => frames.find((frame) => frame.ok === false && frame.errorCode === errorCode),
      `missing ${errorCode} failure`,
    ),
    waitEvent: (type) => waitFor(() => frames
      .filter((frame) => frame.type === "event" && frame.stream === "stdout")
      .map((frame) => JSON.parse(frame.data))
      .find((event) => event.type === type), `missing ${type} event`),
  };
}

test("remote activation returns the running Pi task and excludes a second transcript writer", { skip: !posix }, async () => {
  await scoped(async ({ base, home, cwd, custom, env }) => {
    const { serverId } = call(env, { operation: "projects" });
    const id = "running-session";
    const taskId = "t-running-1";
    const statusFile = join(home, ".pi-desktop", "tasks", taskId, "status.json");
    const transcript = join(custom, id + ".jsonl");
    const executable = join(base, "fake-pi");
    writeFileSync(executable, [
      "#!/usr/bin/env node",
      'const { createInterface } = require("node:readline");',
      'const { writeFileSync } = require("node:fs");',
      'createInterface({ input: process.stdin }).on("line", line => {',
      "  const request = JSON.parse(line);",
      '  if (request.type === "get_state") console.log(JSON.stringify({ type: "response", command: "get_state",',
      "    id: request.id, success: true, data: { sessionId: process.env.NATIVE_ID, sessionFile: process.env.NATIVE_PATH } }));",
      '  if (request.type === "prompt") {',
      '    writeFileSync(process.env.NATIVE_PATH, JSON.stringify({ type: "session", version: 3,',
      '      id: process.env.NATIVE_ID, cwd: process.cwd() }) + "\\n");',
      '    console.log(JSON.stringify({ type: "agent_start" }));',
      "  }",
      "});",
    ].join("\n") + "\n", { mode: 0o700 });
    Object.assign(env, { NATIVE_ID: id, NATIVE_PATH: transcript });
    const payload = { cwd, piExecutable: executable, remoteTaskId: taskId, expectedServerId: serverId };
    assert.equal(reply(run(env, "--start-detached-session", encode(payload))).ok, true);
    const controllerId = randomUUID();
    const control = reply(run(env, "--control", encode({
      operation: "acquire", remoteTaskId: taskId, controllerId, expectedServerId: serverId,
    })));
    const send = (body) => reply(spawnSync("sh", [launcher, "--send", taskId, serverId, controllerId], {
      env, encoding: "utf8", input: JSON.stringify(body) + "\n", timeout: 15_000,
    }));
    try {
      assert.equal(control.owned, true);
      assert.equal(send({ type: "get_state", id: "state-1" }).ok, true);
      await waitFor(() => JSON.parse(readFileSync(statusFile, "utf8")).sessionId === id,
        "supervisor should associate Pi's ID before the transcript is flushed");
      const session = { cwd, expectedServerId: serverId, sessionId: id };
      const transient = call(env, { ...session, operation: "activate" }).session;
      assert.equal(transient.taskId, taskId);
      assert.equal(transient.name, "");
      assert.equal(call(env, { ...session, operation: "activate" }).resumePath, undefined);
      const attachTransient = run(env, "--attach-native-session", encode({
        remoteTaskId: taskId, expectedServerId: serverId, expectedNativeSessionId: id, follow: false,
      }));
      assert.equal(attachTransient.status, 0, attachTransient.stderr);
      assert.equal(JSON.parse(attachTransient.stdout.split("\n")[0]).type, "attached");
      assert.equal(send({ type: "prompt", id: "prompt-1", message: "start" }).ok, true);
      await waitFor(() => JSON.parse(readFileSync(statusFile, "utf8")).busy, "task should now be busy");
      const active = call(env, { ...session, operation: "activate" });
      assert.equal(active.session.taskId, taskId);
      assert.equal(active.session.busy, true);
      assert.equal(active.resumePath, transcript);
      const projects = call(env, { operation: "projects" });
      assert.deepEqual(projects.projects.map(({ cwd }) => cwd), [cwd]);
      assert.equal(send({ type: "extension_ui_response", id: "confirm", confirmed: true }).ok, true);
      const answer = { idempotencyKey: "answer-1", payload: jsonl({
        type: "extension_ui_response", id: "input", value: "private answer",
      }) };
      assert.equal(send(answer).ok, true);
      assert.equal(send(answer).duplicate, true);
      const attach = run(env, "--attach-session", encode({ remoteTaskId: taskId, expectedServerId: serverId, follow: false }));
      assert.equal(attach.status, 0, attach.stderr);
      assert.equal(JSON.parse(attach.stdout.split("\n")[0]).remoteTaskId, taskId);
      const answered = attach.stdout.trim().split("\n").map((line) => JSON.parse(line))
        .filter((frame) => frame.type === "event" && frame.stream === "stdout")
        .map((frame) => JSON.parse(frame.data))
        .filter((event) => event.type === "desktop_extension_ui_answered");
      assert.deepEqual(answered, [
        { type: "desktop_extension_ui_answered", id: "confirm" },
        { type: "desktop_extension_ui_answered", id: "input" },
      ]);
      assert.equal(attach.stdout.includes("private answer"), false);
      const wrongAccount = run(env, "--run-session", encode({ ...payload, expectedServerId: randomUUID() }));
      assert.equal(wrongAccount.status, 65);
      assert.match(wrongAccount.stderr, /serverIdentityChanged/);
      const conflicting = run(env, "--run-session", encode({ ...payload, resumePath: transcript }));
      assert.equal(conflicting.status, 65);
      assert.match(conflicting.stderr, /sessionConflict/);
      const [live] = sync(env, cwd, serverId).changes;
      assert.equal(call(env, { ...session, operation: "trash", expectedMetadataVersion: live.metadataVersion }).errorCode, "sessionConflict");
    } finally {
      const stopped = reply(run(env, "--stop", taskId, serverId, controllerId));
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
    }
    const recovered = call(env, { operation: "activate", cwd, sessionId: id, expectedServerId: serverId });
    assert.equal(recovered.session.taskId, undefined);
    assert.equal(recovered.resumePath, transcript);
  });
});

test("two desktop clients hand off one running task and recover its history after reaping", { skip: !posix }, async () => {
  await scoped(async ({ base, home, cwd, custom, env }) => {
    const { serverId } = call(env, { operation: "projects" });
    const sessionId = "handoff-session";
    const taskId = "t-handoff-1";
    const transcript = writeSession(custom, cwd, sessionId, {
      type: "message", id: "user-turn", parentId: null, message: { role: "user", content: "Continue the task" },
    });
    const statusFile = join(home, ".pi-desktop", "tasks", taskId, "status.json");
    const executable = join(base, "fake-pi");
    writeFileSync(executable, [
      "#!/usr/bin/env node",
      'const { createInterface } = require("node:readline");',
      'const { appendFileSync } = require("node:fs");',
      'const emit = (event) => console.log(JSON.stringify(event));',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const request = JSON.parse(line);',
      '  if (request.type === "prompt") {',
      '    emit({ type: "agent_start" });',
      '    emit({ type: "extension_ui_request", method: "confirm", id: "pending-question" });',
      '  }',
      '  if (request.type === "extension_ui_response" && request.id === "pending-question" && request.confirmed) {',
      '    const message = { role: "assistant", content: "Completed on the same Pi" };',
      '    appendFileSync(process.argv[process.argv.indexOf("--session") + 1],',
      '      JSON.stringify({ type: "message", id: "assistant-turn", parentId: "user-turn", message }) + "\\n");',
      '    emit({ type: "message_end", message });',
      '    emit({ type: "agent_settled" });',
      '  }',
      '});',
    ].join("\n") + "\n", { mode: 0o700 });

    const target = { expectedServerId: serverId, remoteTaskId: taskId, expectedNativeSessionId: sessionId };
    const session = { cwd, expectedServerId: serverId, sessionId };
    const firstId = randomUUID();
    const secondId = randomUUID();
    const lease = (controllerId, operation) => reply(run(env, "--control", encode({
      remoteTaskId: taskId, expectedServerId: serverId, controllerId, operation,
    })));
    const send = (controllerId, command) => reply(spawnSync("sh", [launcher, "--send", taskId, serverId, controllerId], {
      env, encoding: "utf8", input: jsonl(command), timeout: 15_000,
    }));
    const stop = (controllerId) => reply(run(env, "--stop", taskId, serverId, controllerId));
    const start = reply(run(env, "--start-detached-native-session", encode({
      ...target, cwd, piExecutable: executable, resumePath: transcript,
    })));
    assert.equal(start.ok, true, JSON.stringify(start));

    let first, second;
    let owner = firstId;
    let stopped = false;
    try {
      assert.equal(lease(firstId, "acquire").owned, true);
      first = attachLive(env, target);
      const original = await first.waitFrame("attached");
      assert.ok(original.pid > 0 && original.supervisorPid > 0);
      assert.equal(send(firstId, { type: "prompt", id: "start-turn", message: "Continue" }).ok, true);
      const question = await first.waitEvent("extension_ui_request");
      assert.equal(question.id, "pending-question");

      // A fresh device sees work even when its project is absent from recents.
      const projectKey = createHash("sha256").update(cwd).digest("hex");
      rmSync(join(home, ".pi-desktop", "session-catalog", "projects", projectKey, "project.json"));
      const newerProject = join(base, "recent-idle-project");
      mkdirSync(newerProject);
      const idleRun = run(env, "--run-session", encode({
        expectedServerId: serverId, cwd: newerProject, piExecutable: "/bin/true",
      }));
      assert.equal(idleRun.status, 0, idleRun.stderr);
      const { projects } = call(env, { operation: "projects", expectedServerId: serverId });
      assert.deepEqual(projects.map(({ cwd, busyTaskCount }) => [cwd, busyTaskCount]), [
        [cwd, 1], [newerProject, undefined],
      ]);
      assert.ok(projects[1].updatedAt > projects[0].updatedAt);

      const discovery = call(env, { operation: "list", cwd, expectedServerId: serverId });
      assert.equal(discovery.sessions.find((item) => item.id === sessionId)?.taskId, taskId);
      const active = call(env, { ...session, operation: "activate" });
      assert.equal(active.session.busy, true);
      assert.equal(active.session.taskId, taskId);
      assert.equal(lease(secondId, "acquire").owned, false);
      second = attachLive(env, {
        expectedServerId: discovery.serverId,
        expectedNativeSessionId: active.session.id,
        remoteTaskId: active.session.taskId,
      });
      const joined = await second.waitFrame("attached");
      assert.equal(joined.busy, true);
      assert.equal(joined.pid, original.pid);
      assert.equal(joined.supervisorPid, original.supervisorPid);
      assert.deepEqual(await second.waitEvent("extension_ui_request"), question);

      first.terminate("SIGHUP");
      assert.equal((await first.exited).signal, "SIGHUP");
      assert.equal(call(env, { ...session, operation: "activate" }).session.taskId, taskId);
      assert.equal(lease(secondId, "takeover").owned, true);
      owner = secondId;
      assert.equal(send(firstId, { type: "abort" }).errorCode, "taskControlRequired");
      assert.equal(stop(firstId).errorCode, "taskControlRequired");
      assert.equal(send(secondId, { type: "extension_ui_response", id: question.id, confirmed: true }).ok, true);
      assert.equal((await second.waitEvent("desktop_extension_ui_answered")).id, question.id);
      assert.equal((await second.waitEvent("message_end")).message.content, "Completed on the same Pi");
      await second.waitEvent("agent_settled");
      assert.equal(call(env, { operation: "projects" }).projects.find((item) => item.cwd === cwd)?.busyTaskCount, undefined);
      assert.equal(stop(secondId).ok, true);
      stopped = true;
      assert.equal((await second.waitFrame("detached")).reason, "taskExited");
      assert.deepEqual(await second.exited, { code: 0, signal: null, stderr: "" });
    } finally {
      for (const attach of [first, second]) attach?.terminate();
      if (!stopped) {
        lease(owner, "takeover");
        stop(owner);
      }
      await Promise.allSettled([first?.exited, second?.exited]);
    }

    // Age the settled fixture so the launcher can exercise its real retention sweep.
    const status = JSON.parse(readFileSync(statusFile, "utf8"));
    assert.equal(status.state, "exited");
    writeFileSync(statusFile, JSON.stringify({ ...status, updatedAt: Date.now() - 7 * 60 * 60 * 1000 }));
    assert.equal(reply(run(env, "--reap")).removed, 1);
    assert.equal(existsSync(statusFile), false);
    assert.equal(call(env, { operation: "projects" }).projects.some((item) => item.cwd === cwd), false);
    const recovered = call(env, { ...session, operation: "activate" });
    assert.equal(recovered.session.taskId, undefined);
    assert.equal(recovered.resumePath, transcript);
    assert.match(call(env, { ...session, operation: "read" }).transcript, /Completed on the same Pi/);
  });
});

test("native session pins reject substituted files and outdated live task associations", { skip: !posix }, async () => {
  await scoped(async ({ base, home, cwd, custom, env }) => {
    const { serverId } = call(env, { operation: "projects" });
    const firstId = "native-before";
    const secondId = "native-after";
    const path = writeSession(custom, cwd, firstId);
    writeSession(custom, cwd, secondId);
    const taskId = "t-native-pin";
    const statusFile = join(home, ".pi-desktop", "tasks", taskId, "status.json");
    const executable = join(base, "fake-pi");
    const spawnMarker = join(base, "pi-started");
    writeFileSync(executable, [
      "#!/usr/bin/env node",
      'require("node:fs").writeFileSync(process.env.SPAWN_MARKER, "started");',
      'const { createInterface } = require("node:readline");',
      'console.log(JSON.stringify({ type: "session", id: "native-before" }));',
      'console.log(JSON.stringify({ type: "notify", text: "prior session journal" }));',
      'createInterface({ input: process.stdin }).on("line", (line) => {',
      '  const request = JSON.parse(line);',
      '  if (request.type === "switch_session") {',
      '    console.log(JSON.stringify({ type: "session", id: "native-after" }));',
      '  }',
      '});',
    ].join("\n") + "\n", { mode: 0o700 });
    env.SPAWN_MARKER = spawnMarker;
    const payload = {
      expectedServerId: serverId, expectedNativeSessionId: firstId, remoteTaskId: taskId,
      cwd, piExecutable: executable, resumePath: path,
    };
    const start = (request) => reply(run(env, "--start-detached-native-session", encode(request)));
    const attach = (options) => run(env, "--attach-native-session", encode({
      expectedServerId: serverId, remoteTaskId: taskId, follow: false, ...options,
    }));

    const original = readFileSync(path);
    writeFileSync(path, jsonl({ type: "session", version: 3, id: secondId, cwd }));
    const wrongRun = run(env, "--run-native-session", encode(payload));
    assert.equal(wrongRun.status, 65);
    assert.match(wrongRun.stderr, /sessionIdentityChanged/);
    assert.equal(start(payload).errorCode, "sessionIdentityChanged");
    assert.equal(start({ ...payload, resumePath: undefined }).errorCode, "sessionIdentityChanged");
    assert.equal(existsSync(statusFile), false);
    assert.equal(existsSync(spawnMarker), false);
    writeFileSync(path, original);

    assert.equal(start(payload).ok, true);
    const controllerId = randomUUID();
    let watch;
    try {
      assert.equal(reply(run(env, "--control", encode({
        operation: "acquire", remoteTaskId: taskId, controllerId, expectedServerId: serverId,
      }))).owned, true);
      await waitFor(() => attach({ expectedNativeSessionId: firstId }).stdout.includes("prior session journal"),
        "pinned attach should receive the original session journal");
      assert.equal(reply(attach({})).errorCode, "invalidSessionRequest");
      assert.equal(start(payload).alreadyExisted, true);
      watch = attachLive(env, {
        remoteTaskId: taskId, expectedServerId: serverId, expectedNativeSessionId: firstId,
      });
      await watch.waitFrame("attached");

      assert.equal(reply(spawnSync("sh", [launcher, "--send", taskId, serverId, controllerId], {
        env, encoding: "utf8", input: jsonl({ type: "switch_session" }), timeout: 15_000,
      })).ok, true);
      await waitFor(() => JSON.parse(readFileSync(statusFile, "utf8")).sessionId === secondId,
        "supervisor should retain the updated native session ID");
      await watch.waitFailure("sessionIdentityChanged");
      assert.equal((await watch.exited).code, 0);
      assert.equal(reply(attach({ expectedNativeSessionId: firstId })).errorCode, "sessionIdentityChanged");
      assert.equal(start(payload).errorCode, "sessionIdentityChanged");
      const second = attach({ expectedNativeSessionId: secondId });
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout.split("\n")[0]).type, "attached");
      assert.match(second.stdout, /native-after/);
      assert.doesNotMatch(second.stdout, /prior session journal/);
    } finally {
      watch?.terminate();
      assert.equal(reply(run(env, "--stop", taskId, serverId, controllerId)).ok, true);
      await watch?.exited;
    }
  });
});

test("catalog sync returns changes only and rejects stale metadata across concurrent clients", { skip: !posix }, async () => {
  await scoped(async ({ cwd, custom, env }) => {
    const { serverId } = call(env, { operation: "projects" });
    const id = "shared-history";
    const path = writeSession(custom, cwd, id);
    const session = { expectedServerId: serverId, cwd, sessionId: id };
    const [first] = sync(env, cwd, serverId).changes;
    assert.match(first.version, /^[a-f0-9]{64}$/);
    assert.match(first.metadataVersion, /^[a-f0-9]{64}$/);
    const known = [{ id, version: first.version }];
    assert.deepEqual(sync(env, cwd, serverId, known), { ok: true, cwd, serverId, changes: [], removedIds: [] });
    assert.equal(sync(env, cwd, serverId, [...known, ...known]).errorCode, "invalidSessionRequest");
    assert.equal(sync(env, cwd, randomUUID(), known).errorCode, "serverIdentityChanged");
    const maximum = Array.from({ length: 200 }, (_, i) => ({
      id: String(i).padStart(128, "a"), version: first.version,
    }));
    assert.equal(sync(env, cwd, serverId, maximum).removedIds.length, 200);
    assert.equal(sync(env, cwd, serverId, [...maximum, ...known]).errorCode, "invalidSessionRequest");
    assert.equal(call(env, { operation: "sync", cwd, expectedServerId: serverId, known }).errorCode, "invalidSessionRequest");
    assert.equal(call(env, { ...session, operation: "trash" }).errorCode, "invalidSessionRequest");
    appendFileSync(path, jsonl({ type: "message", message: { role: "user", content: "Updated" } }));
    const [changed] = sync(env, cwd, serverId, known).changes;
    assert.equal(changed.preview, "Updated");
    assert.notEqual(changed.version, first.version);
    assert.equal(changed.metadataVersion, first.metadataVersion);
    const mutation = { ...session, operation: "rename", expectedMetadataVersion: first.metadataVersion };
    const concurrent = (name) => new Promise((resolve, reject) => {
      const command = spawn("sh", [launcher, "--sessions", encode({ ...mutation, name })], { env });
      let stdout = "";
      command.stdout.setEncoding("utf8");
      command.stdout.on("data", (text) => { stdout += text; });
      command.once("error", reject);
      command.once("close", (status) => {
        if (status !== 0) return reject(new Error("Mutation exited with status " + status));
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
    });
    const results = await Promise.all([concurrent("One"), concurrent("Two")]);
    assert.equal(results.filter((item) => item.ok).length, 1);
    assert.equal(results.find((item) => !item.ok).errorCode, "sessionMetadataConflict");
    const winner = results.find((item) => item.ok).session;
    assert.deepEqual(sync(env, cwd, serverId, known).changes, [winner]);
    assert.equal(call(env, { ...mutation, operation: "trash" }).errorCode, "sessionMetadataConflict");
    const deleted = call(env, { ...session, operation: "trash", expectedMetadataVersion: winner.metadataVersion }).session;
    assert.equal(deleted.trashed, true);
    assert.equal(call(env, { ...session, operation: "restore", expectedMetadataVersion: winner.metadataVersion }).errorCode,
      "sessionMetadataConflict");
    const restored = call(env, { ...session, operation: "restore", expectedMetadataVersion: deleted.metadataVersion }).session;
    assert.equal(restored.name, winner.name);
    const sameTitle = call(env, {
      ...mutation, name: winner.name, expectedMetadataVersion: restored.metadataVersion,
    }).session;
    assert.notEqual(sameTitle.metadataVersion, restored.metadataVersion);
    assert.notEqual(restored.metadataVersion, winner.metadataVersion);
    rmSync(path);
    assert.deepEqual(sync(env, cwd, serverId, known).removedIds, [id]);
  });
});
