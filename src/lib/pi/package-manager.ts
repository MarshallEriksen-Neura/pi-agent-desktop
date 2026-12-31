/**
 * The one place that owns plugin-package lifecycle: what is installed, what the
 * npm registry offers, and every mutation (`pi install` / `remove` / `update`).
 *
 * Both halves of the plugins page — Installed and Discover — drive the same
 * instance of this hook, which is why they can share one status banner, one
 * install-scope control, and one set of in-flight guards. Before the merge the
 * two pages each carried their own copy of all three, and the store page had to
 * reach into the plugins page's data anyway just to know which rows to badge as
 * already installed.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { usePi } from "./store";
import {
  usePiSettings,
  packageSource,
  type PackageEntry,
  type SettingsScope,
} from "./settings";
import { normalizePackageSource } from "./package-install";
import { packageSourceInfo, type PackageSourceInfo } from "./package-update";
import { fetchLatestVersions, isOutdated, parseLockVersions } from "./package-versions";
import { cliError } from "./cli-error";
import { useWorkspace } from "../workspace";
import { usePiManagement } from "./management";
import {
  runPackageAction, setPackageStatus, usePackageActivity,
  type PackageAction, type PackageProgress,
} from "./package-activity";
import { useT, type TFunc } from "../i18n";

function updateSummary(title: string, before: Record<SettingsScope, string | null>, after: Record<SettingsScope, string | null>) {
  const changed = new Set<string>();
  for (const scope of ["global", "project"] as const) {
    const old = parseLockVersions(before[scope] ?? "");
    for (const [name, version] of parseLockVersions(after[scope] ?? "")) {
      const previous = old.get(name);
      if (previous && previous !== version) changed.add(name + " " + previous + " → " + version);
      if (changed.size >= 8) break;
    }
  }
  return [title, ...changed].join(" · ");
}

function parseSnapshotSettings(content: string | undefined): { packages?: PackageEntry[] } | null {
  if (!content) return null;
  try {
    return JSON.parse(content) as { packages?: PackageEntry[] };
  } catch {
    return null;
  }
}

/** npm's own gallery: every package tagged with the `pi-package` keyword. */
const SEARCH_URL =
  "https://registry.npmjs.org/-/v1/search?text=keywords:pi-package&size=100";

export interface RegistryPkg {
  name: string;
  version: string;
  description?: string;
  publisher?: string;
  date?: string;
  links?: { npm?: string; homepage?: string; repository?: string };
}

interface NpmSearchResult {
  objects: {
    package: {
      name: string;
      version: string;
      description?: string;
      publisher?: { username?: string };
      date?: string;
      links?: { npm?: string; homepage?: string; repository?: string };
    };
  }[];
}

const MOCK_REGISTRY: RegistryPkg[] = [
  {
    name: "pi-skills",
    version: "1.4.0",
    description: "Curated skill collection for pi",
    publisher: "badlogic",
  },
  {
    name: "@juanibiapina/pi-powerbar",
    version: "0.9.2",
    description: "Status powerbar extension",
    publisher: "juanibiapina",
  },
];

/**
 * npm name → `dist-tags.latest`, shared across mounts. What the registry
 * publishes does not change between two visits to the plugins page, and the
 * page is navigated away from and back to constantly; without this every visit
 * re-asked the registry about every installed package.
 */
// A lookup started by a previous mount must also update the current list.
const useLatestVersions = create<{ versions: Map<string, string> }>(() => ({ versions: new Map() }));
/** names already looked up, successfully or not, so a mount does not re-ask. */
const latestVersionsRequested = new Set<string>();

interface PackageView {
  mode?: "installed" | "discover";
  scope: SettingsScope;
  installedQuery: string;
  discoverQuery: string;
}

// Remember the last view across route changes, but never copy a search or
// install scope to another project. Source drafts and confirmations stay local.
const defaultView: PackageView = { scope: "global", installedQuery: "", discoverQuery: "" };
const useLastPackageView = create<{ key: string | null; view: PackageView }>(() => ({
  key: null, view: defaultView,
}));

/** One row of the installed list — a settings entry plus everything derived. */
export interface InstalledPackage {
  scope: SettingsScope;
  entry: PackageEntry;
  source: string;
  info: PackageSourceInfo;
  /** the same package identity is also declared in the other scope */
  duplicate: boolean;
  /** the settings entry is an object with a resource filter, not a bare string */
  filtered: boolean;
  /** the source type permits `pi update` at all — not that an update exists */
  updatable: boolean;
  /** version on disk, read from the scope's npm lock (npm packages only) */
  installedVersion?: string;
  /** `dist-tags.latest` from the registry (npm packages only) */
  latestVersion?: string;
  /** both versions are known and the registry has a newer one */
  outdated: boolean;
  /**
   * Provably current, so the row has nothing to offer. False whenever either
   * version is unknown: a package we cannot assess keeps its update button
   * rather than being declared current on evidence we do not have.
   */
  upToDate: boolean;
}

/** A row before version data is layered on — everything settings.json can tell. */
type BasePackage = Omit<
  InstalledPackage,
  "installedVersion" | "latestVersion" | "outdated" | "upToDate"
>;

export interface PackageManager {
  view: PackageView;
  changeView: (patch: Partial<PackageView>) => void;
  scope: SettingsScope;
  setScope: (scope: SettingsScope) => void;
  /** `scope`, forced back to global when no project is open */
  activeScope: SettingsScope;
  hasProject: boolean;

  packages: InstalledPackage[];
  hasPackages: boolean;
  /** bare npm names of everything installed, for Discover's installed badges */
  installedNpmNames: Set<string>;

  installing: string | null;
  removing: string | null;
  updating: string | null;
  updatingAll: boolean;
  progress?: PackageProgress;
  /** any mutation in flight — every action is mutually exclusive */
  busy: boolean;

  status: { ok: boolean; text: string } | null;
  clearStatus: () => void;
  /** post to the shared banner from a row-level action (copy, etc.) */
  notify: (ok: boolean, text: string) => void;

  install: (rawSource: string) => Promise<boolean>;
  remove: (pkg: InstalledPackage) => Promise<void>;
  requestUpdate: (pkg: InstalledPackage) => void;
  updateAll: () => Promise<void>;

  pendingUpdate: InstalledPackage | null;
  confirmPendingUpdate: () => Promise<void>;
  cancelPendingUpdate: () => void;

  registry: RegistryPkg[] | null;
  registryError: string | null;
  loadRegistry: () => void;
}

/** `{err}` for a failed `pi` invocation, in the caller's wording. */
function failure(
  t: TFunc,
  key: "plugins.installFailed" | "plugins.removeFailed" | "plugins.updateFailed",
  result: { code: number; stdout: string; stderr: string }
) {
  return t(key, { code: result.code, err: cliError(result, t("plugins.noErrorDetail")) });
}

/** `{err}` for a throw on the way to `pi` — the CLI never ran. */
function thrown(
  t: TFunc,
  key: "plugins.installUnexpected" | "plugins.removeUnexpected" | "plugins.updateUnexpected",
  error: unknown
) {
  return t(key, { err: error instanceof Error ? error.message : String(error) });
}

export function usePackageManager(): PackageManager {
  const { refresh } = usePi();
  const settings = usePiSettings();
  const management = usePiManagement();
  const t = useT();
  const root = useWorkspace((state) => state.root);

  const { targetKey, progress, status } = usePackageActivity();
  const view = useLastPackageView((state) => state.key === targetKey ? state.view : defaultView);
  const changeView = useCallback((patch: Partial<PackageView>) => {
    useLastPackageView.setState(({ key, view }) => ({
      key: targetKey,
      view: { ...(key === targetKey ? view : defaultView), ...patch },
    }));
  }, [targetKey]);
  const { scope } = view;
  const action = progress?.action;
  const [pendingUpdate, setPendingUpdate] = useState<InstalledPackage | null>(null);
  const [registry, setRegistry] = useState<RegistryPkg[] | null>(null);
  const [registryError, setRegistryError] = useState<string | null>(null);
  const registryRequested = useRef(false);
  const latestVersions = useLatestVersions((state) => state.versions);
  const installedVersions = useMemo(() => {
    const locks = management.snapshot?.packageLocks;
    const versions = new Map<string, string>();
    for (const scope of ["global", "project"] as const) {
      const raw = locks?.[scope];
      if (!raw) continue;
      for (const [name, version] of parseLockVersions(raw)) {
        versions.set(`${scope}:${name}`, version);
      }
    }
    return versions;
  }, [management.snapshot]);

  useEffect(() => {
    setPendingUpdate(null);
  }, [targetKey]);

  const hasProject = management.context().binding.kind === "ssh" || root !== null;
  const activeScope: SettingsScope = hasProject ? scope : "global";
  const busy = settings.busy || management.loading || management.targetKey !== targetKey || !!progress;

  const globalData = management.snapshot
    ? parseSnapshotSettings(management.snapshot.globalSettings.content)
    : settings.global.data;
  const projectData = management.snapshot
    ? parseSnapshotSettings(management.snapshot.projectSettings.content)
    : settings.project.data;
  const basePackages = useMemo<BasePackage[]>(() => {
    const bySc: [SettingsScope, PackageEntry[]][] = [
      ["global", (globalData?.packages ?? []) as PackageEntry[]],
      ["project", (projectData?.packages ?? []) as PackageEntry[]],
    ];

    // identity, not source string: `npm:x` and `npm:x@2` are the same package
    // declared twice, and `pi update` would touch both
    const identityScopes = new Map<string, Set<SettingsScope>>();
    for (const [sc, entries] of bySc) {
      for (const entry of entries) {
        const { identity } = packageSourceInfo(packageSource(entry));
        const seen = identityScopes.get(identity) ?? new Set<SettingsScope>();
        seen.add(sc);
        identityScopes.set(identity, seen);
      }
    }

    return bySc.flatMap(([sc, entries]) =>
      entries.map((entry) => {
        const source = packageSource(entry);
        const info = packageSourceInfo(source);
        return {
          scope: sc,
          entry,
          source,
          info,
          duplicate: (identityScopes.get(info.identity)?.size ?? 0) > 1,
          filtered: typeof entry !== "string",
          updatable: info.updateMode !== "local" && info.updateMode !== "npm-pinned",
        };
      })
    );
  }, [globalData, projectData]);

  const installedNpmNames = useMemo(
    () =>
      new Set(
        basePackages
          .filter((pkg) => pkg.info.kind === "npm")
          .map((pkg) => pkg.info.name)
      ),
    [basePackages]
  );

  /**
   * Layer the two version sources onto each row. Both are best-effort: a
   * missing lock file, an unpublished package, or a failed registry lookup
   * leaves the row exactly as it behaved before — offering an update — instead
   * of asserting it is current.
   */
  const packages = useMemo<InstalledPackage[]>(
    () =>
      basePackages.map((pkg) => {
        const isNpm = pkg.info.kind === "npm";
        const installedVersion = isNpm
          ? installedVersions.get(`${pkg.scope}:${pkg.info.name}`)
          : undefined;
        const latestVersion = isNpm ? latestVersions.get(pkg.info.name) : undefined;
        const comparable = installedVersion !== undefined && latestVersion !== undefined;
        const outdated =
          installedVersion !== undefined &&
          latestVersion !== undefined &&
          isOutdated(installedVersion, latestVersion);
        return {
          ...pkg,
          installedVersion,
          latestVersion,
          outdated,
          upToDate: pkg.updatable && comparable && !outdated,
        };
      }),
    [basePackages, installedVersions, latestVersions]
  );

  /** Look up `dist-tags.latest` for names not asked about yet. */
  const refreshLatestVersions = useCallback(async (names: string[]) => {
    const pending = names.filter((name) => !latestVersionsRequested.has(name));
    if (pending.length === 0) return;
    for (const name of pending) latestVersionsRequested.add(name);

    const record = (found: Map<string, string>) => {
      if (found.size === 0) return;
      useLatestVersions.setState(({ versions }) => ({ versions: new Map([...versions, ...found]) }));
    };

    if (usePiSettings.getState().mock) {
      const mocked = new Map(MOCK_REGISTRY.map((pkg) => [pkg.name, pkg.version]));
      record(
        new Map(
          pending
            .map((name) => [name, mocked.get(name)] as const)
            .filter((pair): pair is readonly [string, string] => pair[1] !== undefined)
        )
      );
      return;
    }

    const fetched = await fetchLatestVersions(pending);
    // drop names that did not resolve so a later settings change retries them;
    // the guard exists to stop refetching what is already known, not to make a
    // transient network failure permanent
    for (const name of pending) {
      if (!fetched.has(name)) latestVersionsRequested.delete(name);
    }
    record(fetched);
  }, []);

  // a joined key rather than the Set itself: the memo's identity changes on
  // every settings reload, its contents rarely do, and each change would
  // otherwise be another round of registry lookups
  const npmNameKey = useMemo(() => [...installedNpmNames].sort().join("\n"), [installedNpmNames]);
  useEffect(() => {
    if (!npmNameKey) return;
    void refreshLatestVersions(npmNameKey.split("\n"));
  }, [npmNameKey, refreshLatestVersions]);

  const mutate = useCallback(async (action: PackageAction) => {
    const state = usePiManagement.getState();
    const { snapshot, availability } = management;
    const context = state.context();
    if (busy || context.targetKey !== targetKey) return false;
    if (
      !snapshot || state.snapshot !== snapshot || state.targetKey !== targetKey || snapshot.targetKey !== targetKey ||
      (context.binding.kind === "ssh" &&
        !availability?.capabilities.includes("pi-packages-mutate-v1"))
    ) {
      setPackageStatus(targetKey, { ok: false, text: t("remoteManagement.mutationUnavailable") });
      return false;
    }

    return runPackageAction(targetKey, action, async (refreshing) => {
      const verb = action.operation === "updateAll" ? "update" : action.operation;
      try {
        const result = await context.port.mutatePackage({
          ...action,
          expectedState: snapshot.stateToken,
        });
        refreshing();
        // Only the originating target may receive this snapshot. Its result
        // remains available even if the user is now viewing a different host.
        const applied = state.applySnapshot(targetKey, result.snapshot);
        if (!applied && usePiManagement.getState().targetKey === targetKey) {
          // The user switched targets outside a management page. Don't reuse
          // the old, pre-mutation snapshot when they eventually come back.
          usePiManagement.setState({ loaded: false, snapshot: null });
        }
        state.markDirty("scope" in action ? action.scope : "global", context);
        if (applied && context.binding.kind === "local") {
          usePiSettings.setState({ dirtyRestart: true });
          await usePiSettings.getState().load();
        }
        if (applied && state.context().targetKey === targetKey) void refresh();
        if (result.code !== 0) {
          return { ok: false, text: failure(t, `plugins.${verb}Failed`, result) };
        }
        if (action.operation === "install" || action.operation === "remove") {
          const key = action.operation === "install" ? "plugins.installed" : "plugins.removed";
          return { ok: true, text: t(key, { source: action.source }) };
        }
        const title = action.operation === "updateAll"
          ? t("plugins.updatedAll")
          : t("plugins.updated", { source: action.source });
        return { ok: true, text: updateSummary(title, snapshot.packageLocks, result.snapshot.packageLocks) };
      } catch (error) {
        return { ok: false, text: thrown(t, `plugins.${verb}Unexpected`, error) };
      }
    });
  }, [busy, management, refresh, t, targetKey]);

  const install = useCallback(async (rawSource: string) => {
    const source = normalizePackageSource(rawSource);
    if (!source) {
      setPackageStatus(targetKey, { ok: false, text: t("plugins.installSourceInvalid") });
      return false;
    }
    return mutate({ operation: "install", scope: activeScope, source });
  }, [activeScope, mutate, t, targetKey]);

  const remove = useCallback(async (pkg: InstalledPackage) => {
    await mutate({ operation: "remove", scope: pkg.scope, source: pkg.source });
  }, [mutate]);

  const requestUpdate = useCallback(
    (pkg: InstalledPackage) => {
      if (busy || !pkg.updatable) return;
      // one `pi update <source>` rewrites every entry sharing that identity, so
      // a package declared in both scopes needs the user to agree to both
      if (pkg.duplicate) {
        setPendingUpdate(pkg);
        return;
      }
      void mutate({ operation: "update", source: pkg.source });
    },
    [busy, mutate]
  );

  const confirmPendingUpdate = useCallback(async () => {
    if (!pendingUpdate) return;
    setPendingUpdate(null);
    await mutate({ operation: "update", source: pendingUpdate.source });
  }, [pendingUpdate, mutate]);

  const updateAll = useCallback(async () => {
    if (packages.length) await mutate({ operation: "updateAll" });
  }, [mutate, packages.length]);

  /**
   * Fetched on Discover's first paint, not on page load: the registry is a
   * network round-trip, and the page now opens on Installed. Idempotent so
   * switching tabs back and forth neither refetches nor drops the list.
   */
  const loadRegistry = useCallback(() => {
    if (registryRequested.current) return;
    registryRequested.current = true;

    if (usePiSettings.getState().mock) {
      setRegistry(MOCK_REGISTRY);
      return;
    }
    fetch(SEARCH_URL)
      .then((response) => {
        if (!response.ok) throw new Error(`npm registry: HTTP ${response.status}`);
        return response.json() as Promise<NpmSearchResult>;
      })
      .then((json) =>
        setRegistry(
          json.objects.map((object) => ({
            name: object.package.name,
            version: object.package.version,
            description: object.package.description,
            publisher: object.package.publisher?.username,
            date: object.package.date,
            links: object.package.links,
          }))
        )
      )
      .catch((error) => {
        registryRequested.current = false; // a retry is worth allowing
        setRegistryError(error instanceof Error ? error.message : String(error));
      });
  }, []);

  return {
    view,
    changeView,
    scope,
    setScope: (scope) => changeView({ scope }),
    activeScope,
    hasProject,

    packages,
    hasPackages: packages.length > 0,
    installedNpmNames,

    installing: action?.operation === "install" ? action.source : null,
    removing: action?.operation === "remove" ? action.source : null,
    updating: action?.operation === "update" ? action.source : null,
    updatingAll: action?.operation === "updateAll",
    progress,
    busy,

    status,
    clearStatus: useCallback(() => setPackageStatus(targetKey, null), [targetKey]),
    notify: useCallback((ok: boolean, text: string) => setPackageStatus(targetKey, { ok, text }), [targetKey]),

    install,
    remove,
    requestUpdate,
    updateAll,

    pendingUpdate,
    confirmPendingUpdate,
    cancelPendingUpdate: useCallback(() => setPendingUpdate(null), []),

    registry,
    registryError,
    loadRegistry,
  };
}

