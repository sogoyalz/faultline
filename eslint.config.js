import js from "@eslint/js";
import tseslint from "typescript-eslint";
export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      // Local Python environments for the Freqtrade and Hummingbot adapters.
      ".freqtrade/**",
      ".hummingbot/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
);
