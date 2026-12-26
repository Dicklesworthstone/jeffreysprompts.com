import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // The whole core package needs Node's crypto. One such import put 80 KB of stand-ins for it
    // on the home page.
    files: ["src/components/**", "src/hooks/**", "src/contexts/**"],
    ignores: ["**/*.test.*"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["@jeffreysprompts/core", "@jeffreysprompts/core/export"].map((name) => ({
            name,
            message: "Import the part you need, such as @jeffreysprompts/core/cost.",
          })),
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated artifacts
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
  ]),
]);

export default eslintConfig;
