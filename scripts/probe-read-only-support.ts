import { probeReadOnlySupport, SupportProbeSetupError } from "./lib/read-only-support-probe.js";
try {
  const results = await probeReadOnlySupport(process.env);
  console.table(results);
  if (results.some((result) => result.outcome === "failed")) process.exitCode = 1;
} catch (error: unknown) {
  console.error(error instanceof SupportProbeSetupError ? `唯讀測試設定有誤。 ${error.message}` : "唯讀測試失敗。");
  process.exitCode = 1;
}
