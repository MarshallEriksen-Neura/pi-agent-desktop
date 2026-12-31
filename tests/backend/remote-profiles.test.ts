import assert from "node:assert/strict";
import test from "node:test";

import { createMockRemotePiProfilePort } from "../../src/lib/backend/mock/remote-profiles";
import { desktopRemotePiProfilePort } from "../../src/lib/backend/desktop/remote-profiles";

const INPUT = {
  name: "Work server",
  sshHost: "work-host",
  remoteCwd: "/srv/work",
};

test("desktop upload forwards only the destination and scopes cancellation to the progress channel", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const request = { profileId: "build", profileRevision: 2, directory: "/srv", dialogTitle: "Upload" };
  const controller = new AbortController();
  const calls: unknown[] = [];
  let emit!: (payload: unknown) => void;
  let finish!: (result: unknown) => void;
  const updates: unknown[] = [];
  try {
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      __TAURI_INTERNALS__: {
        transformCallback(callback: typeof emit) { emit = callback; return 42; },
        async invoke(command: string, args: unknown) {
          calls.push([command, JSON.parse(JSON.stringify(args))]);
          if (command === "remote_upload_files") return new Promise((resolve) => { finish = resolve; });
        },
      },
    } });
    const pending = desktopRemotePiProfilePort.uploadFiles(request, (event) => updates.push(event), controller.signal);
    const message = { name: "one.bin", percent: 50, index: 1, total: 2, stage: "sending" };
    emit({ message, id: 0 });
    controller.abort();
    const results = [{ name: "one.bin", errorCode: "uploadCancelled" }];
    finish(results);
    assert.deepEqual(await pending, results);
    emit({ message, id: 1 });
    assert.deepEqual(updates, [message]);
    await assert.rejects(desktopRemotePiProfilePort.uploadFiles(request, () => {}, controller.signal), /uploadCancelled/);
    assert.deepEqual(calls, [
      ["remote_upload_files", { request, progress: "__CHANNEL__:42" }],
      ["remote_upload_cancel", { id: 42 }],
    ]);
    await assert.rejects(createMockRemotePiProfilePort().uploadFiles(request, () => {}, controller.signal), /uploadDesktopOnly/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

test("browser remote profile mock preserves unique IDs and revisioned updates", async () => {
  const port = createMockRemotePiProfilePort();
  const originalNow = Date.now;
  Date.now = () => 12345;
  try {
    const first = await port.save(INPUT);
    const second = await port.save({ ...INPUT, name: "Second server" });
    assert.notEqual(first.id, second.id);
    assert.equal(first.revision, 1);

    const updated = await port.save({ ...INPUT, id: first.id, name: "Updated server" });
    assert.equal(updated.id, first.id);
    assert.equal(updated.revision, 2);
    assert.equal(updated.name, "Updated server");

    await port.delete(first.id);
    await port.delete(second.id);
  } finally {
    Date.now = originalNow;
  }
});

test("browser remote profile mock rejects unknown mutations and preflight IDs", async () => {
  const port = createMockRemotePiProfilePort();
  await assert.rejects(
    port.save({ ...INPUT, id: "missing-profile" }),
    /Remote profile `missing-profile` was not found/,
  );
  await assert.rejects(
    port.delete("missing-profile"),
    /Remote profile `missing-profile` was not found/,
  );
  await assert.rejects(
    port.preflight("missing-profile"),
    /Remote profile `missing-profile` was not found/,
  );
});

test("readiness report reports every prerequisite and stops at the first failure", async () => {
  const port = createMockRemotePiProfilePort();

  const noLauncher = await port.checkDraft(INPUT);
  assert.equal(noLauncher.ok, false);
  // Every row is present even when the run stopped early: the UI renders a
  // fixed checklist rather than only the rows that were reached.
  assert.deepEqual(
    noLauncher.checks.map((check) => check.id),
    ["ssh", "launcher", "node", "workspace", "pi", "piAuth"],
  );
  assert.equal(noLauncher.checks[0].status, "ok");
  assert.equal(noLauncher.checks[1].status, "failed");
  assert.equal(noLauncher.checks[1].errorCode, "launcher_missing");
  // Rows after the failure are unobserved, not passing.
  assert.deepEqual(
    noLauncher.checks.slice(2).map((check) => check.status),
    ["skipped", "skipped", "skipped", "skipped"],
  );

  const missingHost = await port.checkDraft({ ...INPUT, sshHost: "" });
  assert.equal(missingHost.checks[0].status, "failed");
  assert.equal(missingHost.checks[0].errorCode, "ssh_host_unknown");
});

test("installing the launcher records an absolute path and clears the launcher check", async () => {
  const port = createMockRemotePiProfilePort();
  const installed = await port.installLauncher(INPUT.sshHost);
  // The installer resolves `$HOME` remotely; the caller stores what came back.
  assert.match(installed.launcherPath, /^\//);
  assert.equal(installed.host, INPUT.sshHost);

  const ready = await port.checkDraft({ ...INPUT, launcherPath: installed.launcherPath });
  assert.equal(ready.ok, true);
  assert.equal(ready.launcherPath, installed.launcherPath);
  assert.ok(ready.checks.every((check) => check.status === "ok"));

  // A relative workspace fails on its own row rather than as an opaque error.
  const badCwd = await port.checkDraft({
    ...INPUT,
    remoteCwd: "relative/path",
    launcherPath: installed.launcherPath,
  });
  const workspace = badCwd.checks.find((check) => check.id === "workspace");
  assert.equal(workspace?.status, "failed");
  assert.equal(workspace?.errorCode, "workspace_missing");
});


test("optional browse directory and missing saved credentials do not block readiness", async () => {
  const port = createMockRemotePiProfilePort({ piAuthConfigured: false });
  const installed = await port.installLauncher(INPUT.sshHost);
  const report = await port.checkDraft({
    ...INPUT,
    remoteCwd: "   ",
    launcherPath: installed.launcherPath,
  });

  assert.equal(report.ok, true);
  assert.equal(report.remoteCwd, "");
  assert.deepEqual(
    report.checks
      .filter((check) => check.id === "workspace" || check.id === "piAuth")
      .map((check) => [check.id, check.status, check.errorCode]),
    [
      ["workspace", "skipped", undefined],
      ["piAuth", "warning", "pi_auth_missing"],
    ],
  );
});
test("launcher install is scoped to a host and path pair", async () => {
  const port = createMockRemotePiProfilePort();
  const installed = await port.installLauncher(INPUT.sshHost, "/opt/pi-desktop-launcher");
  assert.equal(installed.launcherPath, "/opt/pi-desktop-launcher");

  const otherHost = await port.checkDraft({
    ...INPUT,
    sshHost: "other-host",
    launcherPath: "/opt/pi-desktop-launcher",
  });
  const launcher = otherHost.checks.find((check) => check.id === "launcher");
  assert.equal(launcher?.status, "failed");

  await assert.rejects(port.installLauncher("  "), /SSH host alias is required/);
});
