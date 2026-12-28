/** Last Pi release checked against the desktop RPC, models and settings contracts. */
export const REVIEWED_PI = "1.12.0";
export function cliCompatibility(version: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return "cliUpdate.unknown";
  const [major, minor, patch] = match.slice(1).map(Number);
  if (major < 1 || (major === 1 && minor < 11)) return "cliUpdate.legacy";
  const baseline = REVIEWED_PI.split(".").map(Number);
  const delta = major - baseline[0] || minor - baseline[1] || patch - baseline[2];
  return delta > 0 ? "cliUpdate.review" : "cliUpdate.baseline";
}
