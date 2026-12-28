import assert from "node:assert/strict";
import test from "node:test";
import { activeTools, CORE_TOOLS, editTools, parseSetting } from "../../src/lib/pi/tool-settings";

test("modifiers preserve defaults, custom tool names and project overrides", () => {
  const global = activeTools(["+codemode", "+custom", "-bash"]);
  const local = ["-unused", "+tool_search"];
  const shown = activeTools(local, global);
  assert.deepEqual(activeTools([]), []);
  assert.deepEqual(activeTools(undefined), CORE_TOOLS);
  assert.deepEqual(activeTools(editTools(local, shown, [...shown, "grep"]), global), [...shown, "grep"]);
  assert.deepEqual(editTools(local, shown, shown.filter((x) => x !== "custom")), [...local, "-custom"]);
  assert.deepEqual(activeTools(["+codemode"]), [...CORE_TOOLS, "codemode"]);
});
test("advanced settings reject invalid combinations before writes", () => {
  assert.deepEqual(parseSetting("defaultTools", '["read","+codemode"]'), ["read", "+codemode"]);
  assert.deepEqual(activeTools(["-read", "+codemode", "read", "write"]), ["write", "codemode"]);
  assert.throws(() => parseSetting("defaultTools", '["read","+"]'));
  assert.throws(() => parseSetting("selfUpdateCommand", '[]'));
  assert.throws(() => parseSetting("compaction.modelOverrides", '{"p/m":{"reserveTokens":-1}}'));
  assert.deepEqual(parseSetting("selfUpdateCommand", '["wrapper","an argument"]'), ["wrapper", "an argument"]);
});
