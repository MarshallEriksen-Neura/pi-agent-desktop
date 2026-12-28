import type { ExecutionBinding } from "../ports/execution-target";
import type { McpConfigurationPort, McpInspectionDto } from "../ports/mcp-configuration";
import type { McpDiscoverySourceDto, SettingsScopeFileDto } from "../ports/pi-configuration";
import { t } from "../../i18n";
import { remotePiManagementRequest, RemotePiManagementError, RemotePiManagementUnavailableError, type RemotePiManagementDependencies } from "./remote-pi-management";

type RemoteMcpFile = SettingsScopeFileDto & { stateToken: string };

export function createDesktopRemoteMcpConfiguration(
  binding: Extract<ExecutionBinding, { kind: "ssh" }>,
  dependencies?: RemotePiManagementDependencies,
): McpConfigurationPort {
  const request = async <T>(body: Record<string, unknown>): Promise<T> => {
    try { return await remotePiManagementRequest<T>(binding, body, dependencies); }
    catch (error) {
      if (error instanceof RemotePiManagementUnavailableError) throw new Error(t("mcp.remoteUpgrade"));
      const keys: Record<string, string> = {
        configurationChanged: "mcp.remoteConfigurationChanged", configurationBusy: "mcp.remoteConfigurationBusy",
        invalidMcpConfiguration: "mcp.invalidJson",
        mcpConfigTooLarge: "mcp.remoteConfigTooLarge", mcpConfigUnreadable: "mcp.remoteUnreadable",
        symlinkRejected: "mcp.remoteUnreadable",
      };
      throw new Error(t(error instanceof RemotePiManagementError ? keys[error.code] ?? "mcp.remoteConfigFailed" : "mcp.remoteConfigFailed"));
    }
  };
  const inspect = () => request<McpInspectionDto>({ operation: "inspectMcp" });
  return {
    inspectStatus: () => remotePiManagementRequest<McpInspectionDto>(binding, { operation: "inspectMcp" }, dependencies),
    readMcpConfig: (scope) => request<RemoteMcpFile>({ operation: "readMcpConfig", scope }),
    writeMcpConfig: async (scope, content, expectedState) => {
      if (!expectedState) throw new Error(t("mcp.remoteReloadBeforeSave"));
      return request<RemoteMcpFile>({ operation: "writeMcpConfig", scope, expectedState, content });
    },
    readNativeEnabled: async () => (await inspect()).nativeEnabled ?? null,
    discoverMcpSources: () => request<McpDiscoverySourceDto[]>({ operation: "discoverMcpSources" }),
    // A remote directory must never be routed to the local OS.
    openMcpConfigDirectory: async () => { throw new Error(t("mcp.remoteDirectoryUnavailable")); },
  };
}
