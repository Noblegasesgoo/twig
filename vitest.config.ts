import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./tests/setup.ts"],
    // 发布预演目录可能包含整份源码，不能让其中的副本和主测试并发写入同一套临时数据库。
    exclude: [...configDefaults.exclude, "release/**"],
  },
});
