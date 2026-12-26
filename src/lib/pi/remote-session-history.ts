import { getPort } from "../backend/composition/container";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import type {
  RemoteProjectSummary,
  RemoteSessionsRequest,
  RemoteSessionsReply,
  RemoteSessionSummary,
} from "../backend/ports/remote-profiles";
import type { ChatSessionMeta } from "./sessions";

export type SshBinding = Extract<ExecutionBinding, { kind: "ssh" }>;

export function requestRemoteSessions(binding: Pick<SshBinding, "profileId" | "profileRevision">, request: RemoteSessionsRequest) {
  const profiles = getPort("remoteProfiles");
  return profiles.remoteSessions?.(binding.profileId, binding.profileRevision, request);
}

export function chooseRemoteWorkspace(
  projects: RemoteProjectSummary[] | undefined,
  current: string | undefined,
  previous: string | undefined,
  fallback: string,
): string {
  return current ?? projects?.find((project) => (project.busyTaskCount ?? 0) > 0)?.cwd
    ?? previous ?? projects?.[0]?.cwd ?? fallback;
}

export function remoteHistoryUnsupported(error: unknown): boolean {
  return error instanceof Error
    ? error.message === "remoteSessionsUnsupported"
    : error === "remoteSessionsUnsupported";
}

function remoteSessionCacheKey(serverId: string, profileId: string, id: string): string {
  return "remote:" + [serverId, profileId, id].map(encodeURIComponent).join(":");
}

export function reconcileRemoteHistory(
  previous: readonly RemoteSessionSummary[],
  reply: RemoteSessionsReply,
): RemoteSessionSummary[] {
  if (reply.sessions) return reply.sessions;
  if (!reply.changes || !reply.removedIds) throw new Error("remoteSessionsInvalidReply");
  const records = new Map(previous.map((row) => [row.id, row]));
  for (const id of reply.removedIds) records.delete(id);
  for (const row of reply.changes) records.set(row.id, row);
  return [...records.values()];
}

export function remoteHistoryRequest(
  cwd: string,
  serverId: string | undefined,
  previous: readonly RemoteSessionSummary[] | undefined,
): RemoteSessionsRequest {
  if (serverId && (!previous || previous.every((row) => row.version))) {
    return {
      operation: "sync",
      cwd,
      expectedServerId: serverId,
      known: (previous ?? []).map(({ id, version }) => ({ id, version: version! })),
    };
  }
  return { operation: "list", cwd, expectedServerId: serverId };
}

/** A legacy launcher can serve history with the original list operation. */
export async function fetchRemoteHistory(
  binding: SshBinding,
  serverId: string | undefined,
  previous: readonly RemoteSessionSummary[] | undefined,
): Promise<{ serverId: string; records: RemoteSessionSummary[]; incremental: boolean } | undefined> {
  const cwd = binding.remoteCwd;
  const request = remoteHistoryRequest(cwd, serverId, previous);
  let legacy: RemoteSessionsReply | undefined;
  if (request.operation === "list") {
    legacy = await requestRemoteSessions(binding, request);
    if (!legacy) return;
    if (!legacy.sessions || (serverId && legacy.serverId !== serverId)) throw new Error("remoteSessionsInvalidReply");
    if (previous) return { serverId: legacy.serverId, records: legacy.sessions, incremental: false };
  }
  const expectedServerId = serverId ?? legacy?.serverId;
  if (!expectedServerId) throw new Error("remoteSessionsInvalidReply");
  const sync = request.operation === "sync" ? request
    : { operation: "sync" as const, cwd, expectedServerId, known: [] };
  try {
    const reply = await requestRemoteSessions(binding, sync);
    if (!reply || reply.serverId !== expectedServerId || reply.sessions) throw new Error("remoteSessionsInvalidReply");
    return { serverId: reply.serverId, records: reconcileRemoteHistory(previous ?? [], reply), incremental: true };
  } catch (error) {
    if (!remoteHistoryUnsupported(error)) throw error;
    const fallback = legacy ?? await requestRemoteSessions(binding, { operation: "list", cwd, expectedServerId });
    if (!fallback || fallback.serverId !== expectedServerId || !fallback.sessions) throw new Error("remoteSessionsInvalidReply");
    return { serverId: expectedServerId, records: fallback.sessions, incremental: false };
  }
}

export function mergeRemoteHistory(
  cached: ChatSessionMeta[],
  records: RemoteSessionSummary[],
  serverId: string,
  projectRoot: string,
  binding: SshBinding,
): ChatSessionMeta[] {
  const known = new Set(records.map((record) => record.id));
  const cacheByNativeId = new Map<string, ChatSessionMeta>();
  for (const item of cached) {
    const owner = item.remoteServerId ?? (item.executionBinding?.kind === "ssh" ? item.executionBinding.expectedServerId : undefined);
    if (owner && owner !== serverId) continue;
    if (item.authoritySessionId && !cacheByNativeId.has(item.authoritySessionId)) {
      cacheByNativeId.set(item.authoritySessionId, item);
    }
  }

  const remote = records.filter((record) => !record.trashed).map((record): ChatSessionMeta => {
    const key = remoteSessionCacheKey(serverId, binding.profileId, record.id);
    const cachedItem = cacheByNativeId.get(record.id);
    const existing = cachedItem && (!cachedItem.id.startsWith("remote:") || cachedItem.id === key)
      ? cachedItem
      : undefined;
    return {
      id: existing?.id ?? key,
      projectRoot,
      // Runtime routing is always through the currently selected local profile.
      executionBinding: { ...binding, expectedServerId: serverId, remoteTaskId: null, remoteTaskPending: false },
      authoritySessionId: record.id,
      remoteServerId: serverId,
      remoteBusy: record.busy === true,
      remoteMetadataVersion: record.metadataVersion,
      sessionPath: existing?.sessionPath ?? "",
      name: record.name || existing?.name || "",
      preview: record.preview || existing?.preview || "",
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      source: "native",
    };
  });

  const remaining = cached.filter((item) =>
    (!item.id.startsWith("remote:") || item.remoteServerId === serverId ||
      item.id === remoteSessionCacheKey(serverId, binding.profileId, item.authoritySessionId ?? "")) &&
    (!item.remoteServerId || item.remoteServerId === serverId) &&
    (item.executionBinding?.kind !== "ssh" || !item.executionBinding.expectedServerId ||
      item.executionBinding.expectedServerId === serverId) &&
    (!item.authoritySessionId || !known.has(item.authoritySessionId))
  ).map((item) => item.remoteServerId || item.id.startsWith("remote:") ||
    (item.authoritySessionId && item.executionBinding?.kind === "ssh" && item.executionBinding.expectedServerId === serverId) ? {
    ...item,
    remoteBusy: false,
    remoteServerId: serverId,
    remoteMetadataVersion: undefined,
  } : item);
  return [...remote, ...remaining].sort((a, b) => b.updatedAt - a.updatedAt);
}
