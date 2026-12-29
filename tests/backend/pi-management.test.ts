import test from "node:test";
import assert from "node:assert/strict";
import { createDesktopPiManagementFactory } from "../../src/lib/backend/desktop/pi-management";
import type { PiConfigurationPort } from "../../src/lib/backend/ports";
import { configureBrowserBackend, resetBackendContainerForTests, type BackendPorts } from "../../src/lib/backend/composition/container";
import { usePiManagement } from "../../src/lib/pi/management";
import { usePiSettings } from "../../src/lib/pi/settings";
import { useSkills } from "../../src/lib/pi/skills";
import { useSkillsInstall } from "../../src/lib/pi/skills-install";
import { useWorkspace } from "../../src/lib/workspace";
import { useSessions } from "../../src/lib/pi/sessions";

function configuration(runPiCli: PiConfigurationPort["runPiCli"]): PiConfigurationPort {
  return {
    readSettings: async (scope) => ({
      path: scope === "global" ? "/home/test/.pi/agent/settings.json" : "/project/.pi/settings.json",
      exists: false,
      content: "{}",
    }),
    writeSettings: async () => {},
    readMcpConfig: async () => ({ path: "", exists: false, content: "{}" }),
    writeMcpConfig: async () => {},
    openMcpConfigDirectory: async () => {},
    discoverMcpSources: async () => [],
    fetchModels: async () => [],
    runPiCli,
    removeLocalSkill: async () => { throw new Error("unexpected skill removal"); },
    runSkillsCli: async () => ({ code: 0, stdout: "", stderr: "" }),
    searchSkills: async () => [],
    checkPiCliUpdate: async () => ({ installed: null, latest: null, updateAvailable: false }),
    applyPiCliUpdate: async () => ({ output: null }),
    readSkillFile: async () => {
      throw new Error("missing");
    },
    listSkillDirectory: async () => [],
    readPackageLock: async () => null,
  };
}

test("local package mutations explicitly approve project configuration", async () => {
  const calls: Array<{ args: string[]; cwd?: string | null }> = [];
  const factory = createDesktopPiManagementFactory(
    configuration(async (args, cwd) => {
      calls.push({ args, cwd });
      return { code: 0, stdout: "", stderr: "" };
    }),
    () => {
      throw new Error("remote port should not be created");
    },
  );
  const port = factory(undefined, "/project");
  const snapshot = await port.inspect();

  await port.mutatePackage({
    operation: "install",
    scope: "project",
    source: "npm:pi-subagents",
    expectedState: snapshot.stateToken,
  });

  assert.deepEqual(calls, [{
    args: ["install", "npm:pi-subagents", "-l", "--approve"],
    cwd: "/project",
  }]);
});

const globalDir = "/home/test/.pi/agent/skills";
const projectDir = "/project/.pi/skills";
const customDir = "/home/test/.claude/skills";

function skillFixture(directories: string[]) {
  const files = new Set(directories.map((dir) => dir + "/SKILL.md"));
  const config = configuration(async () => { throw new Error("unexpected Pi CLI call"); });
  const readSettings = config.readSettings;
  config.readSettings = async (scope) => ({
    ...await readSettings(scope),
    content: scope === "global" ? JSON.stringify({ skills: [globalDir, customDir] }) : "{}",
  });
  config.runSkillsCli = async () => { throw new Error("must not remove the shared CLI installation"); };
  config.listSkillDirectory = async (root) => directories
    .filter((dir) => dir.slice(0, dir.lastIndexOf("/")) === root && files.has(dir + "/SKILL.md"))
    .map((path) => ({ name: path.split("/").pop()!, path, isDir: true }));
  config.readSkillFile = async (file) => {
    if (!files.has(file)) throw new Error("missing");
    return "---\nname: lark-skill-maker\n---\n";
  };
  config.removeLocalSkill = async (scope, entry, root) => {
    assert.equal(root, "/project");
    assert.ok(files.delete((scope === "global" ? globalDir : projectDir) + "/" + entry + "/SKILL.md"));
  };
  const factory = createDesktopPiManagementFactory(config, () => { throw new Error("unexpected SSH"); });
  return { config, factory, files };
}

test("uninstall targets the scanned directory, including when display names collide", async () => {
  const { factory, files } = skillFixture([globalDir + "/one", globalDir + "/two", projectDir + "/one", customDir + "/one"]);
  const port = factory(undefined, "/project");
  const before = await port.inspect();
  assert.equal(before.skills.length, 4, "do not duplicate a managed directory configured again as a path");
  const request = { operation: "remove", scope: "global", name: "lark-skill-maker", expectedState: before.stateToken } as const;
  await assert.rejects(port.mutateSkill(request), /invalidSkillPath/);
  await assert.rejects(port.mutateSkill({ ...request, sourceRef: customDir + "/one/SKILL.md" }), /invalidSkillPath/);
  assert.equal(files.size, 4);
  const sourceRef = globalDir + "/two/SKILL.md";
  await port.mutateSkill({ ...request, sourceRef });
  const restarted = await factory(undefined, "/project").inspect();
  assert.deepEqual(restarted.skills.map((s) => s.sourceRef), [globalDir, projectDir, customDir].map((dir) => dir + "/one/SKILL.md"));
  await assert.rejects(port.mutateSkill({ ...request, sourceRef }), /state changed/);
});

test("uninstall status follows the rescan, including a successful no-op and another source", async (t) => {
  const { config, factory } = skillFixture([globalDir + "/demo", customDir + "/demo"]);
  function preserve<T>(store: { getState(): T; setState(state: T, replace: true): void }) {
    const saved = store.getState();
    t.after(() => store.setState(saved, true));
  }
  preserve(usePiManagement);
  preserve(usePiSettings);
  preserve(useSkills);
  preserve(useSkillsInstall);
  preserve(useWorkspace);
  preserve(useSessions);
  resetBackendContainerForTests();
  t.after(() => resetBackendContainerForTests());
  configureBrowserBackend({ createPiManagement: factory } as BackendPorts);
  useWorkspace.setState({ root: "/project" });
  useSessions.setState({ executionBinding: { kind: "local", targetId: "local" } });
  usePiSettings.setState({ dirtyRestart: false });
  await useSkills.getState().scan();
  const skill = useSkills.getState().skills[0];
  const remove = config.removeLocalSkill;
  config.removeLocalSkill = async () => {};
  await useSkillsInstall.getState().uninstall(skill);
  assert.equal(useSkillsInstall.getState().log?.ok, false);
  assert.equal(useSkillsInstall.getState().log?.key, "skillsInstall.removeStillPresent");
  assert.equal(usePiSettings.getState().dirtyRestart, false);
  assert.equal(useSkills.getState().skills.length, 2);
  const readSettings = config.readSettings;
  config.removeLocalSkill = async () => {
    let inspections = 0;
    config.readSettings = async (scope) => {
      if (scope === "global" && ++inspections > 1) throw new Error("rescan failed");
      return readSettings(scope);
    };
  };
  await useSkillsInstall.getState().uninstall(skill);
  assert.equal(useSkillsInstall.getState().log?.key, "skillsInstall.removeUnverified");
  assert.equal(usePiSettings.getState().dirtyRestart, false);
  config.readSettings = readSettings;
  await useSkills.getState().scan();
  config.removeLocalSkill = remove;
  await useSkillsInstall.getState().uninstall(skill);
  assert.equal(useSkillsInstall.getState().log?.key, "skillsInstall.removedOtherSource");
  assert.equal(usePiSettings.getState().dirtyRestart, true);
  assert.deepEqual(useSkills.getState().skills.map((item) => item.origin), ["path"]);
  assert.equal(useSkillsInstall.getState().busy, null);
});
