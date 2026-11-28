import { configDefaults, defineConfig } from "vitest/config";

// Agent worktrees live under .claude/worktrees; never collect their tests here.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".claude/**", ".superpowers/**"],
  },
});
