import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

async function runDesktopImageHelper() {
  const signal = AbortSignal.timeout(295000);
  let runtime;
  try {
    const request = JSON.parse(readFileSync(0, "utf8"));
    const pi = await import(pathToFileURL(process.argv[2]).href);
    runtime = await pi.ModelRuntime.create({ refreshOnCreate: false });
    const images = await runImageRequest(runtime, request, signal);
    return { images };
  } catch (error) {
    // Pi and network errors may contain provider secrets. Only forward known codes.
    const safe = /^(?:http:\d{3}|unsupportedOptions|noImages|invalidImage|invalidResponse|missingMainModel|unsupportedApi|network|tooLarge|missingModel|credentials|unsupportedInput|invalidRequest|cancelled)$/;
    return { error: signal.aborted ? "timeout" : safe.test(error?.message) ? error.message : "failed" };
  } finally {
    await runtime?.dispose?.();
  }
}
runDesktopImageHelper().catch(() => ({ error: "failed" })).then(result => {
  process.stdout.write(JSON.stringify(result) + "\n", () => process.exit(0));
});
