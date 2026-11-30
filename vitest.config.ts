import { defineConfig } from "vitest/config";
import { TEST_DATABASE_URL } from "./test/test-db.js";

export default defineConfig({
  test: {
    // Runs once before all tests: wipes the test database and rebuilds the tables.
    globalSetup: "./test/global-setup.ts",
    // Point the app at the separate test database, so tests never touch dev data.
    env: { DATABASE_URL: TEST_DATABASE_URL },
  },
});
