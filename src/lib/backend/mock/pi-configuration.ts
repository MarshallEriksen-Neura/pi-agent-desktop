import type {
  CliResultDto,
  McpDiscoverySourceDto,
  PiConfigurationPort,
  PiSkillDirectoryEntryDto,
  SettingsScopeFileDto,
  SkillCatalogHitDto,
} from "../ports";
import type { ModelsJson, ProviderConfig } from "../../pi/models";
import type { ImageCatalogModel, ImageProtocol } from "../../pi/image-generation";
import type { SettingsScope } from "../../pi/settings";
import type { PiCliUpdateInfo } from "../../pi/cli-update";

export interface MockPiConfigurationOptions {
  settings?: Partial<Record<SettingsScope | "models", SettingsScopeFileDto>>;
  skillFiles?: Record<string, string>;
  skillDirectories?: Record<string, PiSkillDirectoryEntryDto[]>;
  mcpSources?: McpDiscoverySourceDto[];
}

const DEFAULT_SETTINGS: Record<SettingsScope | "models", SettingsScopeFileDto> = {
  global: {
    path: "~/.pi/agent/settings.json",
    exists: true,
    content:
      JSON.stringify(
        {
          defaultProvider: "anthropic",
          defaultModel: "claude-sonnet-4-5",
          defaultThinkingLevel: "medium",
          theme: "dark",
          defaultProjectTrust: "ask",
          compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
          packages: [
            "npm:pi-skills",
            "npm:@juanibiapina/pi-powerbar",
            "git:github.com/user/pi-tools@v1",
          ],
        },
        null,
        2
      ) + "\n",
  },
  project: {
    path: ".pi/settings.json",
    exists: false,
    content: "",
  },
  models: {
    path: "~/.pi/agent/models.json",
    exists: true,
    content:
      JSON.stringify(
        {
          providers: {
            "my-proxy": {
              baseUrl: "https://api.example.com/v1",
              api: "openai-completions",
              apiKey: "sk-mock",
              models: [
                {
                  id: "gpt-5-mini",
                  name: "GPT-5 Mini (proxy)",
                  reasoning: true,
                  input: ["text", "image"],
                  contextWindow: 200000,
                  maxTokens: 16384,
                },
              ],
            },
          },
        },
        null,
        2
      ) + "\n",
  },
};

const MOCK_MODEL_IDS = [
  "gpt-4o-mini",
  "gpt-4o",
  "gpt-4-turbo",
  "o3-mini",
  "text-embedding-3-small",
];

/** Catalogue hits for browser preview — a name that several repos publish. */
const MOCK_CATALOG: SkillCatalogHitDto[] = [
  {
    id: "vercel-labs/agent-skills/frontend-design",
    skillId: "frontend-design",
    name: "frontend-design",
    source: "vercel-labs/agent-skills",
    installs: 673399,
  },
  {
    id: "anthropics/skills/pdf",
    skillId: "pdf",
    name: "pdf",
    source: "anthropics/skills",
    installs: 412800,
  },
  {
    id: "some-fork/skills/pdf",
    skillId: "pdf",
    name: "pdf",
    source: "some-fork/skills",
    installs: 1820,
  },
];

/**
 * Installed versions for the mock's npm packages, in npm lock shape. `pi-skills`
 * sits deliberately behind the version MOCK_REGISTRY publishes while the
 * powerbar matches it, so browser preview shows both an outdated row and an
 * up-to-date one.
 */
const MOCK_PACKAGE_LOCK = JSON.stringify(
  {
    name: "pi-extensions",
    lockfileVersion: 3,
    packages: {
      "": { name: "pi-extensions" },
      "node_modules/pi-skills": { version: "1.3.0" },
      "node_modules/@juanibiapina/pi-powerbar": { version: "0.9.2" },
    },
  },
  null,
  2
);

/** `skills add <source> --list` output, box-drawing prefixes and all. */
const MOCK_SKILLS_LIST = [
  "│",
  "◇  Found 3 skills",
  "",
  "◇  Available Skills",
  "Document Skills",
  "│",
  "│    pdf",
  "│",
  "│      Read, merge, split, and fill PDF files.",
  "│",
  "│    docx",
  "│",
  "│      Create and edit Word documents.",
  "",
  "General",
  "│",
  "│    frontend-design",
  "│",
  "│      Distinctive, intentional visual design guidance.",
  "",
  "└  Use --skill <name> to install specific skills",
  "",
].join("\n");

export function createMockPiConfigurationPort(
  options: MockPiConfigurationOptions = {}
): PiConfigurationPort {
  const settings = new Map<SettingsScope | "models", SettingsScopeFileDto>(
    (["global", "project", "models"] as const).map((scope) => [
      scope,
      { ...DEFAULT_SETTINGS[scope], ...options.settings?.[scope] },
    ])
  );
  const mcpSettings = new Map<SettingsScope, SettingsScopeFileDto>([
    [
      "global",
      {
        path: "~/.pi/agent/mcp.json",
        exists: false,
        content: "",
      },
    ],
    ["project", { path: ".pi/mcp.json", exists: false, content: "" }],
  ]);
  const skillFiles = new Map(Object.entries(options.skillFiles ?? {}));
  const skillDirectories = new Map(Object.entries(options.skillDirectories ?? {}));
  const protocols = new Map<string, ImageProtocol>();
  let protocolRevision = 0;
  return {
    async imageCatalog(action, binding) {
      if (binding?.kind === "ssh") throw Error("remoteUnavailable");
      if (action.operation === "discover") throw Error("unavailable");
      const config: ModelsJson = JSON.parse(settings.get("models")?.content || "{}");
      const models: ImageCatalogModel[] = [];
      for (const [provider, entry] of Object.entries(config.providers ?? {})) {
        for (const model of entry.models ?? []) {
          if (model.type !== "image" || !model.api) continue;
          const input = !!model.input?.includes("image");
          models.push({ provider, id: model.id, api: model.api, input, generate: true, edit: input });
        }
      }
      if (action.operation === "saveProtocol" || action.operation === "removeProtocol") {
        const id = action.operation === "saveProtocol" ? action.protocol.id : action.id;
        if ((protocols.get(id)?.revision ?? null) !== action.expectedRevision) throw Error("conflict");
        if (action.operation === "removeProtocol") {
          if (models.some(model => model.api === id)) throw Error("inUse");
          protocols.delete(id);
        } else {
          const revision = (++protocolRevision).toString(16).padStart(64, "0");
          protocols.set(id, structuredClone({ ...action.protocol, revision }));
        }
      }
      for (const model of models) {
        if (model.api.startsWith("custom-")) model.edit = model.input && !!protocols.get(model.api)?.editPath;
      }
      return { models, protocols: structuredClone([...protocols.values()]), issues: [] };
    },
    listThinkingModels: async () => [
      { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-8", reasoning: true,
        thinkingLevelMap: { xhigh: "xhigh", max: "max" }, compat: { forceAdaptiveThinking: true } },
      { provider: "openai", api: "openai-responses", id: "gpt-5.2", reasoning: true,
        thinkingLevelMap: { minimal: null, xhigh: "xhigh", max: null } },
    ],
    readSettings: async (scope) => ({ ...(settings.get(scope) ?? DEFAULT_SETTINGS[scope]) }),
    compareAndWriteModels: async (expected, content) => {
      const current = settings.get("models")!;
      if (current.content !== expected) throw new Error("modelConfigurationChanged");
      settings.set("models", { ...current, content });
    },

    writeSettings: async (scope, content) => {
      const current = settings.get(scope) ?? DEFAULT_SETTINGS[scope];
      settings.set(scope, { ...current, exists: true, content });
    },

    readMcpConfig: async (scope) => ({ ...(mcpSettings.get(scope) as SettingsScopeFileDto) }),

    writeMcpConfig: async (scope, content) => {
      const current = mcpSettings.get(scope) as SettingsScopeFileDto;
      mcpSettings.set(scope, {
        ...current,
        path: scope === "global" ? "~/.pi/agent/mcp.json" : ".pi/mcp.json",
        exists: true,
        content,
      });
    },

    openMcpConfigDirectory: async () => {},

    discoverMcpSources: async () => [...(options.mcpSources ?? [
      {
        id: "standard-global",
        label: "Standard MCP",
        path: "~/.config/mcp/mcp.json",
        scope: "global",
        format: "json",
        supported: true,
        content: JSON.stringify({ mcpServers: { docs: { command: "npx", args: ["-y", "example-mcp-server"] } } }),
        reason: null,
      },
    ])],

    fetchModels: async (_config: ProviderConfig) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return [...MOCK_MODEL_IDS];
    },

    runPiCli: async (args: string[]): Promise<CliResultDto> => ({
      code: 0,
      stdout: `(mock) pi ${args.join(" ")}\n`,
      stderr: "",
    }),

    removeLocalSkill: async (scope, entry) => {
      const dir = settings.get(scope)!.path.replace(/settings\.json$/, "skills");
      skillFiles.delete(`${dir}/${entry}/SKILL.md`);
    },

    runSkillsCli: async (args: string[]): Promise<CliResultDto> => ({
      code: 0,
      // `--list` drives the source picker, so the mock has to answer in the
      // real CLI's shape (see parseSkillList) rather than a bare echo.
      stdout: args.includes("--list")
        ? MOCK_SKILLS_LIST
        : `(mock) skills ${args.join(" ")}\n`,
      stderr: "",
    }),

    searchSkills: async (query: string) => {
      const needle = query.trim().toLowerCase();
      return MOCK_CATALOG.filter(
        (hit) =>
          hit.name.includes(needle) || hit.source.toLowerCase().includes(needle)
      );
    },

    checkPiCliUpdate: async (): Promise<PiCliUpdateInfo> => ({
      installed: null,
      latest: null,
      updateAvailable: false,
    }),
    applyPiCliUpdate: async () => ({ output: null }),

    readSkillFile: async (path: string) => {
      const content = skillFiles.get(path);
      if (content === undefined) throw new Error(`Mock skill file not found: ${path}`);
      return content;
    },

    listSkillDirectory: async (path: string) => skillDirectories.get(path) ?? [],

    readPackageLock: async (path: string) =>
      path.startsWith("~/.pi/agent/npm/") ? MOCK_PACKAGE_LOCK : null,
  };
}
