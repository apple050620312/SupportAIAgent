import {
  CharacterizationSetupError,
  characterizeGetClientId
} from "./lib/get-client-id-characterization.js";

async function main(): Promise<void> {
  try {
    const results = await characterizeGetClientId(process.env);
    console.table(results);
  } catch (error: unknown) {
    if (error instanceof CharacterizationSetupError) {
      console.error(`GetClientID 測試設定有誤。 ${error.message}`);
    } else {
      console.error("GetClientID 測試失敗，未產生已遮蔽的結果。");
    }
    process.exitCode = 1;
  }
}

await main();
