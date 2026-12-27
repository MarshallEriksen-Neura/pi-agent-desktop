import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { WeixinInstallProgress, WeixinReplies, WeixinServerInput, WeixinServerStatus, WeixinStatus } from "../../src/lib/backend/ports/weixin";

before(() => GlobalRegistrator.register());
after(() => GlobalRegistrator.unregister());

test("WeChat settings connect, manage workspaces, and continue a saved conversation", async () => {
  const [{ render, waitFor, fireEvent, cleanup, act }, React, browser, container, ui, history, workspace] = await Promise.all([
    import("@testing-library/react"), import("react"),
    import("../../src/lib/backend/composition/browser"),
    import("../../src/lib/backend/composition/container"),
    import("../../src/components/WeixinSection"),
    import("../../src/components/WeixinHistory"),
    import("../../src/lib/workspace"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  const idle = await ports.weixin.status();
  assert.deepEqual(await ports.weixin.targets(), []);
  await assert.rejects(ports.weixin.pin("1234"), /unavailable-in-preview/);
  let status: WeixinStatus = idle;
  let sent: string[] = [];
  let submitted = "";
  let help = "";
  let menu: WeixinReplies["menu"];
  let interaction: WeixinReplies["interaction"];
  let savedTargets: string[] = [];
  const replies: Parameters<typeof ports.weixin.replyToQuestion>[0][] = [];
  let staleAnswer = true;
  ports.weixin = {
    ...ports.weixin,
    targets: async () => [
      { id: "a", kind: "local", label: "Laptop", detail: "/dev" },
      { id: "b", kind: "ssh", label: "Host", detail: "/host" },
    ],
    status: async () => status,
    replyToQuestion: async (reply) => {
      replies.push(reply);
      if (staleAnswer) throw new Error("interactionStale");
    },
    connect: async (targetIds, replies) => {
      sent = targetIds;
      help = replies.help;
      menu = replies.menu;
      interaction = replies.interaction;
      return status = { ...idle, phase: "qr", targetIds, activeId: "b", qr: "example-qr", busy: false };
    },
    pin: async (pin) => {
      submitted = pin;
      return status = { ...status, phase: "connected", busy: true };
    },
    disconnect: async () => status = idle,
    pause: async () => status = status.remembered ? { ...status, phase: "paused" } : idle,
    resume: async () => status = { ...status, phase: "connected" },
    configure: async (targetIds, autoConnect) => {
      savedTargets = targetIds;
      return status = { ...status, targetIds, autoConnect };
    },
  };
  container.resetBackendContainerForTests();
  container.configureDesktopBackend(ports);
  try {
    const view = render(React.createElement(ui.WeixinSection));
    const button = (name: string) => view.getByRole("button", { name }) as HTMLButtonElement;
    await waitFor(() => assert.ok(view.getByText("Host")));
    assert.equal(button("Show QR code").disabled, true);
    fireEvent.click(view.getByText("Host"));
    fireEvent.click(view.getByText("Laptop"));
    fireEvent.click(button("Show QR code"));
    await waitFor(() => assert.ok(view.container.querySelector("svg title")));
    assert.deepEqual(sent, ["b", "a"]);
    assert.match(help, /\/use 2/);
    assert.match(help, /\/sessions/);
    assert.match(help, /\/models/);
    assert.match(help, /\/menu/);
    assert.match(help, /\/question/);
    assert.equal(menu?.statusLabel, "Task status");
    assert.equal(menu?.providers, "Model providers");
    assert.equal(menu?.useDefault, "Use workspace default");
    assert.match(interaction?.confirm ?? "", /confirm \{code\}/);
    status = { ...status, phase: "pin", qr: undefined };
    fireEvent.click(button("Refresh"));
    const pin = await view.findByLabelText("Verification code");
    assert.equal(view.container.querySelector("svg title"), null);
    fireEvent.change(pin, { target: { value: "01234" } });
    fireEvent.click(button("Confirm"));
    await waitFor(() => assert.ok(view.getByText("Running")));
    status = { ...status, awaitingInput: true };
    fireEvent.click(button("Refresh"));
    await waitFor(() => assert.ok(view.getByText("Waiting for a WeChat reply")));
    assert.ok(view.getByText(/When a list appears, reply with a number/));
    assert.ok(view.getByText("All commands"));
    assert.equal(submitted, "01234");
    assert.equal(view.queryByLabelText("Verification code"), null);

    status = { ...status, phase: "retrying", question: { taskId: 4, revision: "a", prompt: "Choose a topic" } };
    fireEvent.click(button("Refresh"));
    const reply = await view.findByLabelText("Your reply") as HTMLTextAreaElement;
    assert.ok(view.getByText("Choose a topic"));
    fireEvent.change(reply, { target: { value: "2" } });
    fireEvent.click(button("Send reply"));
    assert.ok(await view.findByText("The question has changed or already received a reply."));
    assert.equal(reply.value, "2");
    staleAnswer = false;
    fireEvent.click(button("Send reply"));
    assert.ok(await view.findByText("Reply queued. Waiting for Pi to process it."));
    assert.equal(button("Send reply").disabled, true);
    assert.deepEqual(replies, [
      { taskId: 4, revision: "a", text: "2" },
      { taskId: 4, revision: "a", text: "2" },
    ]);
    status = { ...status, phase: "connected", question: { taskId: 4, revision: "b", prompt: "Review your answers" } };
    fireEvent.click(button("Refresh"));
    assert.ok(await view.findByText("Review your answers"));
    assert.equal((view.getByLabelText("Your reply") as HTMLTextAreaElement).value, "");
    assert.equal((view.getByLabelText("Your reply") as HTMLTextAreaElement).disabled, false);

    fireEvent.click(button("Disconnect"));
    await waitFor(() => assert.equal(button("Show QR code").disabled, false));
    assert.equal(status.phase, "idle");

    fireEvent.click(button("Show QR code"));
    await waitFor(() => assert.ok(view.container.querySelector("svg title")));
    status = { ...status, phase: "expired", qr: undefined };
    fireEvent.click(button("Refresh"));
    await waitFor(() => assert.ok(view.getByText(/QR code expired/)));
    assert.equal(view.container.querySelector("svg title"), null);

    fireEvent.click(button("Show QR code"));
    await waitFor(() => assert.ok(view.container.querySelector("svg title")));
    let finish!: (value: WeixinStatus) => void;
    const old = status;
    ports.weixin.status = () => new Promise((resolve) => { finish = resolve; });
    await waitFor(() => assert.ok(finish), { timeout: 2500 });
    fireEvent.click(button("Cancel"));
    await waitFor(() => assert.ok(button("Show QR code")));
    await act(async () => finish(old));
    assert.equal(view.container.querySelector("svg title"), null);

    status = { ...old, phase: "connected", qr: null, remembered: true, account: "••••test", autoConnect: true };
    ports.weixin.status = async () => status;
    fireEvent.click(button("Refresh"));
    await waitFor(() => assert.ok(view.getByText("••••test")));
    fireEvent.click(button("Pause connection"));
    await waitFor(() => assert.ok(button("Resume connection")));
    fireEvent.click(button("Resume connection"));
    await waitFor(() => assert.ok(button("Pause connection")));
    fireEvent.click(button("Edit"));
    fireEvent.click(view.getByText(/Laptop$/));
    fireEvent.click(button("Save"));
    await waitFor(() => assert.deepEqual(savedTargets, ["b"]));
    fireEvent.click(button("Unlink on this device"));
    fireEvent.click(button("Confirm"));
    await waitFor(() => assert.ok(button("Show QR code")));
    assert.equal(status.phase, "idle");

    const fork = {
      projectRoot: "/workspace",
      executionBinding: { kind: "local", targetId: "local" } as const,
      sessionPath: "/sessions/copied.jsonl",
    };
    const cursors: Array<number | undefined> = [];
    ports.weixin.history = async (before) => {
      cursors.push(before);
      if (before !== undefined) return [{
        id: 1, conversationId: 7, targetId: "host", label: "Host", kind: "ssh",
        prompt: "Original task", answer: "Original reply", state: "done", createdAt: 1,
        canFork: false, serverProfileId: "remote-host",
      }];
      return [
        ...Array.from({ length: 97 }, (_, index) => ({
          id: 100 - index, conversationId: 8, targetId: "host", label: "Host", kind: "ssh" as const,
          prompt: "Different session", answer: "Other reply", state: "done" as const, createdAt: 100 - index,
          canFork: false, serverProfileId: "remote-host",
        })),
        {
          id: 3, conversationId: 7, targetId: "laptop", label: "Laptop", kind: "local",
          prompt: "Interactive task", answer: "", state: "awaiting_input", createdAt: 0,
          canFork: false,
        },
        {
          id: 2, conversationId: 7, targetId: "host", label: "Host", kind: "ssh",
          prompt: "Remote task", answer: "Remote reply", state: "done", createdAt: 2,
          canFork: true, serverProfileId: "remote-host",
        },
        {
          id: 2, conversationId: 7, targetId: "laptop", label: "Laptop", kind: "local",
          prompt: "Local task", answer: "Local reply", state: "done", createdAt: 0,
          canFork: false,
        },
      ];
    };
    const originalOpenFork = workspace.useWorkspace.getState().openWeixinFork;
    let opened: Parameters<typeof originalOpenFork> | undefined;
    let copied: Parameters<typeof ports.weixin.forkSession> | undefined;
    ports.weixin.forkSession = async (...args) => {
      copied = args;
      return fork;
    };
    workspace.useWorkspace.setState({
      openWeixinFork: async (...args) => { opened = args; },
    });
    try {
      const taskHistory = render(React.createElement(history.WeixinHistory));
      fireEvent.click(taskHistory.getByRole("button", { name: "WeChat conversations" }));
      assert.ok(await taskHistory.findByText(/Laptop · Waiting for a WeChat reply/));
      const dialog = taskHistory.getByRole("dialog", { name: "WeChat conversations" });
      const grouped = await taskHistory.findByRole("button", { name: /Original task.*Turns: 2/ });
      assert.deepEqual(cursors, [undefined, 2]);
      assert.equal(dialog.querySelectorAll("section").length, 3);
      fireEvent.click(grouped);
      assert.equal(dialog.querySelectorAll("article").length, 2);
      assert.ok(dialog.textContent!.indexOf("Original reply") < dialog.textContent!.indexOf("Remote task"));
      assert.equal(dialog.textContent?.includes("Other reply"), false);
      assert.equal(dialog.parentElement?.parentElement === document.body, true, "History must render outside the sidebar");
      assert.equal(dialog.textContent?.includes("Remote reply"), true);
      const actions = await taskHistory.findAllByRole("button", { name: "Continue on desktop", hidden: true });
      assert.equal(actions.length, 1);
      fireEvent.click(actions[0]);
      await waitFor(() => assert.deepEqual(opened, [fork, "WeChat · Original task"]));
      assert.deepEqual(copied, [2, "remote-host"]);
      await waitFor(() => assert.equal(taskHistory.queryByRole("dialog"), null));

      // An older server may ignore the cursor. Retain the visible page and allow a retry.
      const pagedHistory = ports.weixin.history;
      ports.weixin.history = async () => pagedHistory();
      fireEvent.click(taskHistory.getByRole("button", { name: "WeChat conversations" }));
      assert.ok(await taskHistory.findByText(/Earlier messages could not be loaded/));
      assert.equal(taskHistory.getAllByRole("button", { name: /Remote task.*Turns: 1/ }).length, 1);
      ports.weixin.history = pagedHistory;
      fireEvent.click(taskHistory.getByRole("button", { name: "Load earlier messages" }));
      assert.ok(await taskHistory.findByRole("button", { name: /Original task.*Turns: 2/ }));
      assert.equal(taskHistory.queryByText(/Earlier messages could not be loaded/), null);
    } finally {
      workspace.useWorkspace.setState({ openWeixinFork: originalOpenFork });
    }
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
  }
});

test("WeChat power preferences and explicit server pairing stay separate", async () => {
  const [{ render, waitFor, fireEvent, cleanup, act }, React, browser, container, ui] = await Promise.all([
    import("@testing-library/react"), import("react"),
    import("../../src/lib/backend/composition/browser"),
    import("../../src/lib/backend/composition/container"),
    import("../../src/components/WeixinSection"),
  ]);
  const ports = browser.createBrowserBackendPorts();
  let desktop: WeixinStatus = {
    ...await ports.weixin.status(),
    power: { mode: "off", state: "off" },
  };
  let remote: WeixinServerStatus = { installed: false, available: true, running: false };
  const desktopTarget = { id: "d".repeat(64), kind: "local" as const, label: "Laptop project", detail: "/local/laptop" };
  const deviceId = "a".repeat(32);
  const expectedDesktop = [{ deviceId, workspaceId: desktopTarget.id, label: desktopTarget.label }];
  const desktopCalls: Array<[string, string[]]> = [];
  let latePair: ((value: WeixinServerStatus) => void) | undefined;
  let finishInstall: (() => void) | undefined;
  let installProgress: WeixinInstallProgress | undefined;
  const statusWaiters: Array<(value: WeixinServerStatus) => void> = [];
  const calls: WeixinServerInput[] = [];
  ports.remoteProfiles.list = async () => [{
    id: "host", revision: 1, name: "Host", sshHost: "host",
    remoteCwd: "/home/pi/project", launcherPath: "/home/pi/launcher",
    launcherProtocolVersion: 1, lifecycle: "attached",
  }];
  ports.weixin.status = async () => desktop;
  ports.weixin.targets = async () => [desktopTarget];
  ports.weixin.configureDesktopWorker = async (profileId, workspaceIds) => {
    desktopCalls.push([profileId, workspaceIds]);
    const desktopWorker = { phase: "offline" as const, deviceId, profileId, workspaceIds };
    desktop = { ...desktop, desktopWorker };
    return desktopWorker;
  };
  ports.weixin.setPowerMode = async (mode) => {
    const power = { mode, state: "disconnected" } as const;
    desktop = { ...desktop, power };
    return power;
  };
  ports.weixin.manageServer = async (input) => {
    calls.push(input);
    switch (input.action) {
      case "install": return new Promise((resolve) => {
        installProgress = { stage: "downloading", completedBytes: 2 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 };
        finishInstall = () => {
          installProgress = undefined;
          resolve(remote = {
            ...remote, installed: true, version: "1.0", workspaces: input.workspaces,
            sshWorkspaces: input.sshWorkspaces, desktopWorkspaces: input.desktopWorkspaces,
          });
          statusWaiters.splice(0).forEach((waiter) => waiter(remote));
        };
      });
      case "installProgress": return { ...remote, installProgress };
      case "status": return installProgress ? new Promise((resolve) => statusWaiters.push(resolve)) : remote;
      case "configure": return remote = {
        ...remote, workspaces: input.workspaces,
        sshWorkspaces: input.sshWorkspaces, desktopWorkspaces: input.desktopWorkspaces,
      };
      case "pair":
        if (!latePair && calls.filter((call) => call.action === "pair").length === 1) {
          return new Promise((resolve) => { latePair = resolve; });
        }
        return remote = { ...remote, phase: "pin" };
      case "pin": return remote = { ...remote, phase: "linked", linked: true, running: false };
      case "start": return remote = { ...remote, phase: "connected", enabled: true, running: true, bootEnabled: true };
      case "answerQuestion": return remote = {
        ...remote,
        question: { taskId: 8, revision: "review", prompt: "Review server answers" },
      };
      case "cancelPair": return remote = { ...remote, phase: "idle" };
      case "stop": return remote = { ...remote, phase: "paused", enabled: false, running: false, bootEnabled: false };
      default: return remote;
    }
  };
  container.resetBackendContainerForTests();
  container.configureDesktopBackend(ports);
  try {
    const view = render(React.createElement(ui.WeixinSection));
    const button = (name: string) => view.getByRole("button", { name }) as HTMLButtonElement;
    fireEvent.change(await view.findByLabelText("Keep computer awake"), { target: { value: "ac" } });
    await waitFor(() => assert.equal(desktop.power?.mode, "ac"));
    fireEvent.click(view.getByRole("button", { name: /SSH server/ }));
    await waitFor(() => assert.ok(button("Install service")));
    assert.deepEqual(calls.map(({ action }) => action), ["status"]);
    assert.equal(view.queryByLabelText("Keep computer awake"), null);
    const folders = view.getByLabelText("Server workspaces");
    assert.equal((folders as HTMLTextAreaElement).value, "/home/pi/project");
    fireEvent.change(folders, { target: { value: "relative" } });
    assert.equal(button("Install service").disabled, true);
    fireEvent.change(folders, { target: { value: "/home/pi/project\n/home/pi/docs\n/home/pi/docs" } });
    fireEvent.click(button("Add SSH workspace"));
    const alias = view.getByLabelText("SSH host alias");
    fireEvent.change(alias, { target: { value: "-invalid" } });
    fireEvent.change(view.getByLabelText("Remote project directory"), { target: { value: "/srv/project" } });
    assert.equal(button("Install service").disabled, true);
    fireEvent.change(alias, { target: { value: "worker" } });
    fireEvent.click(await view.findByRole("checkbox", { name: desktopTarget.label }));
    fireEvent.click(button("Install service"));
    assert.ok(view.getByText("Checking server…"));
    assert.equal(button("Install service").disabled, true);
    await waitFor(() => assert.ok(finishInstall));
    await waitFor(() => {
      assert.equal(view.getByRole("progressbar", { name: "Downloading installation package…" }).getAttribute("aria-valuenow"), "25");
      assert.ok(view.getByText("2.0 / 8.0 MiB"));
    }, { timeout: 2500 });
    installProgress = { stage: "uploading", completedBytes: 5 * 1024 * 1024, totalBytes: 8 * 1024 * 1024 };
    await waitFor(() => {
      assert.equal(view.getByRole("progressbar", { name: "Sending package to SSH…" }).getAttribute("aria-valuenow"), "62");
    }, { timeout: 2500 });
    installProgress = { stage: "confirmingUpload" };
    await waitFor(() => {
      assert.ok(view.getByText("Waiting for the server to verify the upload…"));
      assert.equal(view.queryByRole("progressbar"), null);
      assert.equal(button("Install service").disabled, true);
    }, { timeout: 2500 });
    // Reopening the settings while SSH is occupied can leave normal status pending.
    fireEvent.click(view.getByRole("button", { name: /This computer/ }));
    assert.equal(view.queryByText("Waiting for the server to verify the upload…"), null);
    fireEvent.click(view.getByRole("button", { name: /SSH server/ }));
    await waitFor(() => assert.ok(statusWaiters.length > 0));
    await waitFor(() => assert.ok(view.getByText("Waiting for the server to verify the upload…")), { timeout: 2500 });
    await act(async () => finishInstall?.());
    await waitFor(() => assert.ok(button("Show QR code")));
    assert.equal(view.queryByText("Installation in progress"), null);
    assert.equal(view.queryByRole("progressbar"), null);
    assert.ok(view.getByText("The service updates automatically with the desktop app when idle."));
    assert.equal(view.queryByRole("button", { name: "Upgrade service" }), null);
    assert.deepEqual(calls.find(({ action }) => action === "install")?.workspaces, ["/home/pi/project", "/home/pi/docs"]);
    assert.deepEqual(calls.find(({ action }) => action === "install")?.sshWorkspaces, [{ host: "worker", path: "/srv/project" }]);
    assert.deepEqual(calls.find(({ action }) => action === "install")?.desktopWorkspaces, expectedDesktop);
    assert.deepEqual(desktopCalls, [["host", [desktopTarget.id]]]);
    assert.ok(view.getByText("worker"));
    fireEvent.click(button("Edit"));
    fireEvent.change(view.getByLabelText("Server workspaces"), { target: { value: "/home/pi/repo" } });
    fireEvent.click(button("Save server workspaces"));
    await waitFor(() => assert.ok(view.getByText("/home/pi/repo")));
    assert.deepEqual(calls.find(({ action }) => action === "configure")?.workspaces, ["/home/pi/repo"]);
    assert.deepEqual(calls.find(({ action }) => action === "configure")?.sshWorkspaces, [{ host: "worker", path: "/srv/project" }]);
    assert.deepEqual(calls.find(({ action }) => action === "configure")?.desktopWorkspaces, expectedDesktop);
    fireEvent.click(button("Show QR code"));
    await waitFor(() => assert.ok(latePair));
    fireEvent.click(button("Cancel"));
    await waitFor(() => assert.ok(button("Show QR code")));
    await act(async () => latePair?.({ ...remote, phase: "qr", qr: "expired-request" }));
    assert.equal(view.container.querySelector("svg title"), null);
    fireEvent.click(button("Show QR code"));
    const pin = await view.findByLabelText("Verification code");
    fireEvent.change(pin, { target: { value: "01234" } });
    fireEvent.click(button("Confirm"));
    await waitFor(() => assert.ok(button("Start service")));
    assert.equal(calls.find(({ action }) => action === "pin")?.pin, "01234");
    assert.equal(calls.some(({ action }) => action === "start"), false);
    fireEvent.click(button("Start service"));
    await waitFor(() => assert.ok(button("Stop service")));
    assert.ok(view.getByText("Enabled"));
    remote = {
      ...remote,
      awaitingInput: true,
      question: { taskId: 8, revision: "first", prompt: "Choose a server topic" },
      autoUpdate: "pending",
      workerHealth: [
        { id: "ssh", kind: "ssh", label: "worker", detail: "worker:/srv/project", online: true },
        { id: "desktop", kind: "desktop", label: desktopTarget.label, detail: `${deviceId}:${desktopTarget.id}`, online: false },
      ],
    };
    fireEvent.click(button("Refresh"));
    assert.ok(await view.findByText("Waiting for the service to be idle before updating."));
    assert.ok(await view.findByText("Waiting for a WeChat reply"));
    assert.ok(await view.findByText("Choose a server topic"));
    assert.ok(view.getByText("/srv/project · Online"));
    assert.ok(view.getByText("Offline"));
    fireEvent.change(await view.findByLabelText("Your reply"), { target: { value: "2" } });
    fireEvent.click(button("Send reply"));
    assert.ok(await view.findByText("Review server answers"));
    assert.deepEqual(calls.find(({ action }) => action === "answerQuestion")?.questionReply, {
      taskId: 8, revision: "first", text: "2",
    });
    fireEvent.click(button("Stop service"));
    await waitFor(() => assert.ok(button("Start service")));
    assert.ok(view.getByText("Disabled"));
  } finally {
    cleanup();
    container.resetBackendContainerForTests();
  }
});
