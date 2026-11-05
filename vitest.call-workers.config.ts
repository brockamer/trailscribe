import { callBindings } from "./tests/helpers/call.js";
import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
export default defineWorkersConfig({
  test: {
    include: ["tests/**/*.workers.test.ts"],
    poolOptions: {
      workers: {
        singleWorker: true,
        isolatedStorage: false,
        main: "./src/index.ts",
        miniflare: {
          bindings: { ...callBindings(), IPC_INBOUND_DRY_RUN: "true", APPEND_COST_SUFFIX: "false" },
          compatibilityDate: "2024-10-11",
          compatibilityFlags: ["nodejs_compat"],
          durableObjects: { TS_CALLS: { className: "CallCoordinator", useSQLite: true } },
          r2Buckets: ["TS_CALL_AUDIO"],
        },
      },
    },
  },
});
