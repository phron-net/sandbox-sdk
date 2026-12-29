import { runConformance } from "@opencoredev/sandbox-sdk/testing";
import { describe, vi } from "vitest";
import { phron } from "../src/index.js";

// Cleanup hooks cross the network too.
vi.setConfig({ hookTimeout: 120_000 });

// Creates real, billed sandboxes. Skipped without a key, so no run reaches an account by accident.
describe.skipIf(!process.env.PHRON_API_KEY)("Phron live (billable)", () => {
  runConformance(() => phron(), { live: true });
});
