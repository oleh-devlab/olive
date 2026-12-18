import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["node_modules/", ".npm/", "test-results/", "playwright-report/"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  // The page's own code; the tests' `use` is Playwright's, not a hook.
  { ...reactHooks.configs.flat.recommended, files: ["src/**"] },
  { languageOptions: { globals: globals.browser } },
  // The page tests and their config run in Node, driving a browser; the unit
  // tests' config sets the time zone they run in.
  { files: ["e2e/**", "playwright.config.ts", "vitest.config.ts"], languageOptions: { globals: globals.node } },
);
