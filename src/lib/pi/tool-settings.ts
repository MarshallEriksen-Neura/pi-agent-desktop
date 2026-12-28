export const CORE_TOOLS = ["read", "bash", "edit", "write"];

export function isDelta(names: string[]) {
  return names.length > 0 && names.every((s) => typeof s === "string" && /^[+-].+/.test(s));
}

export function activeTools(names?: string[], inherited = CORE_TOOLS) {
  if (!Array.isArray(names)) return [...inherited];
  const plain = names.filter((s) => typeof s === "string" && !/^[+-]/.test(s));
  const tools = new Set(isDelta(names) ? inherited : plain);
  for (const name of names) {
    if (typeof name !== "string") continue;
    if (name.startsWith("-")) tools.delete(name.slice(1));
    else if (name.startsWith("+")) tools.add(name.slice(1));
  }
  return [...tools];
}

/** Keep unrelated extension modifiers, including exclusions of currently absent tools. */
export function editTools(own: string[], shown: string[], next: string[]) {
  if (!isDelta(own)) return next;
  const added = next.filter((key) => !shown.includes(key));
  const removed = shown.filter((key) => !next.includes(key));
  const changed = new Set([...added, ...removed]);
  return [...own.filter((key) => !changed.has(key.slice(1))), ...added.map((key) => "+" + key), ...removed.map((key) => "-" + key)];
}

export function parseSetting(key: string, text?: string): unknown {
  if (!text) return undefined;
  const data = JSON.parse(text);
  if (key === "modelThinkingLevels") {
    if (data && typeof data === "object" && !Array.isArray(data) && Object.entries(data).every(([id, level]) =>
      id.includes("/") && typeof level === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level))) return data;
  } else if (key === "compaction.modelOverrides") {
    if (data && typeof data === "object" && !Array.isArray(data) && Object.entries(data).every(([id, item]) =>
      id.includes("/") && item && typeof item === "object" && !Array.isArray(item) && Object.entries(item).every(([k,v]) =>
        ["reserveTokens", "keepRecentTokens"].includes(k) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0))) return data;
  } else if (Array.isArray(data) && data.every((s) => typeof s === "string" && s.trim() && !s.includes(String.fromCharCode(0)))) {
    if (key === "selfUpdateCommand" && data.length) return data;
    if (key === "defaultTools" && data.every((s) => s.trim() === s && !/^[+-]$/.test(s) && !s.includes("*"))) return data;
  }
  throw new Error(key);
}
