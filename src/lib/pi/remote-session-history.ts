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
  if (serverId) {
    // A legacy list has no versions. Ask for a fresh snapshot so this connection
    // can recover as soon as the launcher supports sync.
    const versioned = previous && previous.every((row) => row.version && row.metadataVersion);
    return {
      operation: "sync",
      cwd,
      expectedServerId: serverId,
      known: versioned ? previous.map(({ id, version }) => ({ id, version: version! })) : [],
    };
  }
  return { operation: "list", cwd, expectedServerId: serverId };
}

async function listRemoteHistory(binding: SshBinding, expectedServerId?: string) {
  const list = () => requestRemoteSessions(binding, { operation: "list", cwd: binding.remoteCwd, expectedServerId });
  try {
    return await list();
  } catch (error) {
    if (!remoteHistoryUnsupported(error)) throw error;
    // A mode error alone is not proof of an old installation. Confirm before
    // prompting for an upgrade and retry the read once on a capable launcher.
    const probe = await getPort("remoteProfiles").capabilities(binding.profileId);
    if (probe.errorCode || !probe.supportsCapabilityQuery) throw new Error("remoteSessionsUnavailable");
    if (!probe.capabilities.includes("pi-remote-sessions-v1")) throw error;
    return list()?.catch((retryError) => {
      if (remoteHistoryUnsupported(retryError)) throw new Error("remoteSessionsUnavailable");
      throw retryError;
    });
  }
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
    legacy = await listRemoteHistory(binding, serverId);
    if (!legacy) return;
    if (!legacy.sessions || (serverId && legacy.serverId !== serverId)) throw new Error("remoteSessionsInvalidReply");
  }
  const expectedServerId = serverId ?? legacy?.serverId;
  if (!expectedServerId) throw new Error("remoteSessionsInvalidReply");
  const sync = request.operation === "sync" ? request
    : { operation: "sync" as const, cwd, expectedServerId, known: [] };
  try {
    const reply = await requestRemoteSessions(binding, sync);
    if (!reply || reply.serverId !== expectedServerId || reply.sessions) throw new Error("remoteSessionsInvalidReply");
    const base = sync.known.length ? previous ?? [] : [];
    return { serverId: reply.serverId, records: reconcileRemoteHistory(base, reply), incremental: true };
  } catch (error) {
    if (!remoteHistoryUnsupported(error)) throw error;
    const fallback = legacy ?? await listRemoteHistory(binding, expectedServerId);
    if (!fallback || fallback.serverId !== expectedServerId || !fallback.sessions) throw new Error("remoteSessionsInvalidReply");
    return { serverId: expectedServerId, records: fallback.sessions, incremental: false };
  }
}

/** Older launchers sent this literal for unnamed sessions, including live tasks. */
export function remoteSessionName(row: Pick<RemoteSessionSummary, "name" | "nameSource">): string {
  const name = row.name.trim();
  return !row.nameSource && name === "Pi session" ? "" : name;
}

export function cleanCachedRemoteName<T extends { name: string }>(row: T): T {
  const name = remoteSessionName(row);
  return name === row.name ? row : { ...row, name };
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
    const remoteCatalogName = remoteSessionName(record);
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
      remoteCatalogName,
      name: remoteCatalogName || (existing ? remoteSessionName(existing) : ""),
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
  ).map(cleanCachedRemoteName).map((item) => item.remoteServerId || item.id.startsWith("remote:") ||
    (item.authoritySessionId && item.executionBinding?.kind === "ssh" && item.executionBinding.expectedServerId === serverId) ? {
    ...item,
    remoteBusy: false,
    remoteServerId: serverId,
    remoteMetadataVersion: undefined,
    remoteCatalogName: undefined,
  } : item);
  return [...remote, ...remaining].sort((a, b) => b.updatedAt - a.updatedAt);
}
