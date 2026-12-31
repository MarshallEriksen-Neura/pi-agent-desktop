import { create } from "zustand";
import { piManagementTargetKey, type PackageMutationRequest } from "../backend/ports/pi-management";
import { useWorkspace } from "../workspace";
import type { TFunc } from "../i18n";
import { packageSourceInfo } from "./package-update";
import { useSessions } from "./sessions";

export type PackageAction = {
  [K in PackageMutationRequest["operation"]]: Omit<
    Extract<PackageMutationRequest, { operation: K }>, "expectedState"
  >;
}[PackageMutationRequest["operation"]];

export interface PackageProgress {
  action: PackageAction;
  startedAt: number;
  refreshing: boolean;
}

export function packageProgressLabel(t: TFunc, { action, refreshing }: PackageProgress) {
  if (refreshing) return t("plugins.progress.refreshing");
  if (action.operation === "updateAll") return t("plugins.progress.updateAll");
  return t(`plugins.progress.${action.operation}`, { name: packageSourceInfo(action.source).name });
}

type Result = { ok: boolean; text: string };
type Activity = { progress: PackageProgress; status: null } | { progress: null; status: Result };

// The route can unmount while pi is working. Keep only the operation and its
// last result here, never the management snapshot or the connection itself.
const useActivities = create<{ entries: Map<string, Activity> }>(() => ({ entries: new Map() }));

export function usePackageActivity() {
  const binding = useSessions((state) => state.executionBinding);
  const root = useWorkspace((state) => state.root);
  const targetKey = piManagementTargetKey(binding, root);
  const activity = useActivities((state) => state.entries.get(targetKey));
  return { targetKey, progress: activity?.progress ?? undefined, status: activity?.status ?? null };
}

function publish(key: string, activity: Activity | null) {
  const entries = new Map(useActivities.getState().entries);
  entries.delete(key);
  if (activity) entries.set(key, activity);
  // Bound retained messages without ever evicting a running command.
  if (entries.size > 16) {
    for (const [target, entry] of entries) {
      if (!entry.progress && target !== key) entries.delete(target);
      if (entries.size <= 16) break;
    }
  }
  useActivities.setState({ entries });
}

export function setPackageStatus(key: string, status: Result | null) {
  if (useActivities.getState().entries.get(key)?.progress) return;
  publish(key, status && { progress: null, status });
}

export async function runPackageAction(
  key: string,
  action: PackageAction,
  run: (refreshing: () => void) => Promise<Result>,
): Promise<boolean> {
  // Claim synchronously, even for two clicks before the next React render.
  if (useActivities.getState().entries.get(key)?.progress) return false;
  const progress = { action, startedAt: Date.now(), refreshing: false };
  publish(key, { progress, status: null });
  let status: Result | null = null;
  try {
    status = await run(() => publish(key, { progress: { ...progress, refreshing: true }, status: null }));
    return status.ok;
  } finally {
    publish(key, status && { progress: null, status });
  }
}
