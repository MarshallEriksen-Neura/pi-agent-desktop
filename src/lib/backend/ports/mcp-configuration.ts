import type { ExecutionBinding } from "./execution-target";
import type { PiConfigurationPort, SettingsScopeFileDto } from "./pi-configuration";
import type { SettingsScope } from "../../pi/settings";

/** Bound to one host/project; an SSH port never calls local configuration APIs. */
export type McpConfigurationPort = Pick<PiConfigurationPort,
  "discoverMcpSources" | "openMcpConfigDirectory"
 > & {
  readMcpConfig(scope: SettingsScope): Promise<McpConfigScopeDto>;
  writeMcpConfig(scope: SettingsScope, content: string, expectedState?: string): Promise<McpConfigScopeDto | void>;
  inspectStatus?(): Promise<McpInspectionDto>;
};

export type McpConfigScopeDto = SettingsScopeFileDto & { stateToken?: string };

export type McpConfigurationPortFactory = (binding: ExecutionBinding, projectRoot?: string | null) => McpConfigurationPort;

export interface McpInspectionDto {
  agentDirectory: string;
  nativeEnabled?: boolean | null;
  sources: Array<{
    path: string;
    exists: boolean;
    error: "unreadable" | "unsupported" | null;
    servers: Array<{ name: string; enabled: boolean }>;
  }>;
  runtimeStatus: "unverified";
}

export function localMcpConfiguration(port: PiConfigurationPort, root?: string | null): McpConfigurationPort {
  return {
    readMcpConfig: (scope) => port.readMcpConfig(scope, root),
    writeMcpConfig: (scope, content) => port.writeMcpConfig(scope, content, root),
    discoverMcpSources: () => port.discoverMcpSources(root),
    openMcpConfigDirectory: (scope) => port.openMcpConfigDirectory(scope, root),
  };
}
