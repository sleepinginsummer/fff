import { mock } from "bun:test";

// 原有工具行为测试仍用内存 SDK；子进程协议与隔离由独立集成测试覆盖。
export function mockFinderProcess(sdk: { FileFinder: { create(options: any): any } }) {
  mock.module("../src/sdk", () => ({ SCAN_TIMEOUT_MS: 0 }));
  mock.module("../src/finder-process", () => ({
    acquireFinder: async (options: any, onDbFailure?: (error: string) => void) => {
      let result = sdk.FileFinder.create(options);
      if (!result.ok && (options.frecencyDbPath || options.historyDbPath)) {
        const {
          frecencyDbPath: _frecencyDbPath,
          historyDbPath: _historyDbPath,
          ...withoutDb
        } = options;
        const fallback = sdk.FileFinder.create(withoutDb);
        if (fallback.ok) {
          onDbFailure?.(result.error);
          result = fallback;
        }
      }
      if (!result.ok)
        throw new Error(
          `Failed to create FFF file picker for ${options.basePath}: ${result.error}`,
        );
      await result.value.waitForScan?.(0);
      const finder = result.value;
      const overrides = new Map<PropertyKey, unknown>();
      return new Proxy(finder, {
        set(_target, property, value) {
          overrides.set(property, value);
          return true;
        },
        get(target, property) {
          if (overrides.has(property)) return overrides.get(property);
          if (property === "isBusy") return false;
          if (property === "getScanProgress" && !target[property])
            return async () => ({
              ok: true,
              value: { isScanning: false, isWarmupComplete: true },
            });
          const value = Reflect.get(target, property);
          if (typeof value !== "function") return value;
          if (property === "destroy") return value.bind(target);
          return async (...args: unknown[]) => value.apply(target, args);
        },
      });
    },
  }));
}
