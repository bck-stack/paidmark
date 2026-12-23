import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/**
 * Component and logic tests for the web app: jsdom, no browser binary.
 * `fetch` is stubbed per test (src/test/fetchMock.ts), so nothing touches
 * the network.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    testTimeout: 15_000,
  },
});
