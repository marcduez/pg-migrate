import eslint from "@eslint/js"
import { defineConfig } from "eslint/config"
import tseslint from "typescript-eslint"

export default defineConfig(
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Types must be imported with `import type`...
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { fixStyle: "separate-type-imports" },
      ],
      // ...and not inline, which the rule above allows.
      "no-restricted-syntax": [
        "error",
        {
          selector: "ImportSpecifier[importKind='type']",
          message:
            "Use a separate `import type { ... }` statement instead of an inline `type` specifier.",
        },
      ],
    },
  },
  {
    ignores: ["dist/**/*"],
  },
)
