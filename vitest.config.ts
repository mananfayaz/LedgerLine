import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./test/test-db.js";

export default defineConfig({
  test: {
    // Runs once before all tests: wipes the test database and rebuilds the tables.
    globalSetup: "./test/global-setup.ts",
    // Point the app at the separate test database, so tests never touch dev data.
    env: { DATABASE_URL: TEST_DATABASE_URL },
    // The tests use a real database, so a busy computer needs more than the
    // usual 5 seconds. A test that is truly stuck still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
