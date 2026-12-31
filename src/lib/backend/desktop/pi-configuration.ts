import type {
  CliResultDto,
  PiConfigurationPort,
  PiSkillDirectoryEntryDto,
  SettingsScopeFileDto,
  SkillCatalogHitDto,
  McpDiscoverySourceDto,
} from "../ports";
import type { ProviderConfig } from "../../pi/models";
import type { SettingsScope } from "../../pi/settings";
import type { PiCliUpdateInfo } from "../../pi/cli-update";
import type { ExecutionBinding } from "../ports/execution-target";
import { desktopInvoke } from "./invoke";

export const desktopPiConfigurationPort: PiConfigurationPort = {
  saveToolImage: (dataUrl) => desktopInvoke<void>("save_tool_image", { dataUrl }),
  listImageModels: () => desktopInvoke<string[]>("pi_image_models"),
  imageCatalog: (action, binding) => desktopInvoke("pi_image_catalog", { action, binding }),
  async generateImage(request, signal, binding) {
    if (signal.aborted) throw new Error("cancelled");
    const requestId = crypto.randomUUID();
    const cancel = () => { void desktopInvoke("pi_cancel_image", { requestId }).catch(() => {}); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await desktopInvoke<string[]>("pi_generate_image", { requestId, request, binding });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  },
  listThinkingModels: () => desktopInvoke("pi_thinking_models"),
  refreshThinkingModels: () => desktopInvoke("pi_thinking_models", { refresh: true }),
  compareAndWriteModels: (expectedContent, content) =>
    desktopInvoke<void>("pi_settings_write", { scope: "models", root: null, expectedContent, content }),
  readSettings: (scope: SettingsScope | "models", root?: string | null) =>
    desktopInvoke<SettingsScopeFileDto>("pi_settings_read", {
      scope,
      root: root ?? null,
    }),

  writeSettings: (scope: SettingsScope | "models", content: string, root?: string | null) =>
    desktopInvoke<void>("pi_settings_write", {
      scope,
      content,
      root: root ?? null,
    }),

  readMcpConfig: (scope: SettingsScope, root?: string | null) =>
    desktopInvoke<SettingsScopeFileDto>("mcp_config_read", {
      scope,
      root: root ?? null,
    }),

  writeMcpConfig: (scope: SettingsScope, content: string, root?: string | null) =>
    desktopInvoke<void>("mcp_config_write", {
      scope,
      content,
      root: root ?? null,
    }),

  openMcpConfigDirectory: (scope: SettingsScope, root?: string | null) =>
    desktopInvoke<void>("mcp_config_open_dir", {
      scope,
      root: root ?? null,
    }),


  discoverMcpSources: (root?: string | null) =>
    desktopInvoke<McpDiscoverySourceDto[]>("mcp_config_discover", { root: root ?? null }),

  fetchModels: (config: ProviderConfig) =>
    desktopInvoke<string[]>("pi_fetch_models", {
      baseUrl: config.baseUrl,
      api: config.api,
      apiKey: config.apiKey ?? null,
    }),

  runPiCli: (args: string[], cwd?: string | null) =>
    desktopInvoke<CliResultDto>("pi_cli", {
      args,
      cwd: cwd ?? null,
    }),

  removeLocalSkill: (scope, entry, root) =>
    desktopInvoke<void>("skills_remove_local", { scope, entry, root }),

  runSkillsCli: (args: string[], cwd?: string | null) =>
    desktopInvoke<CliResultDto>("skills_cli", {
      args,
      cwd: cwd ?? null,
    }),

  searchSkills: (query: string, limit: number) =>
    desktopInvoke<SkillCatalogHitDto[]>("skills_search", { query, limit }),

  checkPiCliUpdate: (binding: ExecutionBinding) =>
    desktopInvoke<PiCliUpdateInfo>("pi_cli_update_check", { binding }),
  applyPiCliUpdate: (binding: ExecutionBinding) =>
    desktopInvoke<{ output: string | null }>("pi_cli_update_apply", { binding }),

  readSkillFile: (path: string) => desktopInvoke<string>("fs_read_file", { path }),

  listSkillDirectory: (path: string) =>
    desktopInvoke<PiSkillDirectoryEntryDto[]>("fs_list_dir", { path }),

  readPackageLock: async (path: string) => {
    try {
      return await desktopInvoke<string>("fs_read_file", { path });
    } catch {
      // a scope with nothing installed through npm has no tree to read
      return null;
    }
  },
};

export function createDesktopPiConfigurationPort(): PiConfigurationPort {
  return desktopPiConfigurationPort;
}
