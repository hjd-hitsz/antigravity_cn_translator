import path from "node:path";

process.env.CN_TRANSLATOR_PLUGIN_ROOT =
  process.env.CN_TRANSLATOR_TEST_REPO_ROOT || path.resolve(import.meta.dirname, "..");
