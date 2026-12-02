import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEARCH_METHODS = new Set([
  "grep",
  "multiGrep",
  "fileSearch",
  "directorySearch",
  "glob",
  "mixedSearch",
]);
const METHODS = new Set([
  ...SEARCH_METHODS,
  "getScanProgress",
  "healthCheck",
  "scanFiles",
]);

export function createFinderService(
  FileFinder,
  { maxEntries = 8, idleMs = 30_000, now = Date.now } = {},
) {
  const entries = new Map();
  const leases = new Map();
  let nextIndex = 0;

  function remove(key, entry) {
    entries.delete(key);
    entry.finder.destroy();
  }

  function sweep() {
    for (const [key, entry] of entries) {
      if (entry.refs === 0 && now() - entry.idleSince >= idleMs) remove(key, entry);
    }
  }

  function handle(request) {
    if (request.type === "acquire") {
      sweep();
      const options = {
        ...request.options,
        basePath: realpathSync(request.options.basePath),
      };
      const key = JSON.stringify(
        Object.entries(options).sort(([a], [b]) => a.localeCompare(b)),
      );
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= maxEntries) {
          const idle = [...entries]
            .filter(([, value]) => value.refs === 0)
            .sort((a, b) => a[1].idleSince - b[1].idleSince)[0];
          if (!idle) throw new Error("FFF 索引数量已达上限，请关闭其他目录的会话后重试");
          remove(...idle);
        }
        let result = FileFinder.create(options);
        let dbFailure;
        if (!result.ok && (options.frecencyDbPath || options.historyDbPath)) {
          dbFailure = result.error;
          const { frecencyDbPath, historyDbPath, ...withoutDb } = options;
          const fallback = FileFinder.create(withoutDb);
          if (fallback.ok) result = fallback;
        }
        if (!result.ok)
          throw new Error(
            `Failed to create FFF file picker for ${options.basePath}: ${result.error}`,
          );
        entry = {
          finder: result.value,
          refs: 0,
          idleSince: 0,
          indexId: ++nextIndex,
          dbFailure,
        };
        entries.set(key, entry);
      }
      if (leases.has(request.lease)) throw new Error("FFF 重复租约");
      leases.set(request.lease, { key, entry });
      entry.refs++;
      return { indexId: entry.indexId, dbFailure: entry.dbFailure };
    }
    const lease = leases.get(request.lease);
    if (!lease) throw new Error("FFF 租约已释放，请重新搜索");
    if (request.type === "release") {
      leases.delete(request.lease);
      if (--lease.entry.refs === 0) lease.entry.idleSince = now();
      return null;
    }
    if (request.type !== "call" || !METHODS.has(request.method))
      throw new Error("FFF 未知操作");
    const finder = lease.entry.finder;
    if (SEARCH_METHODS.has(request.method)) {
      const progress = finder.getScanProgress();
      if (!progress.ok) return progress;
      if (progress.value.isScanning || !progress.value.isWarmupComplete) {
        return {
          ok: false,
          error: "FFF 索引仍在构建中，请稍后重试，或使用内置 grep/find",
        };
      }
    }
    return finder[request.method](...request.args);
  }

  return {
    handle,
    sweep,
    get size() {
      return entries.size;
    },
  };
}

export function serveFinder(FileFinder, options) {
  const service = createFinderService(FileFinder, options);
  // 所有原生操作只在本进程串行执行；退出由父进程监督，不在主进程调用 destroy。
  process.on("message", (request) => {
    try {
      process.send?.({ id: request.id, ok: true, value: service.handle(request) });
    } catch (error) {
      process.send?.({
        id: request.id,
        ok: false,
        error: String(error.message ?? error),
      });
    }
  });
  process.on("disconnect", () => process.exit(0));
  const timer = setInterval(() => {
    service.sweep();
    if (service.size === 0) process.exit(0);
  }, 1_000);
  timer.unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { FileFinder } = await import("@ff-labs/fff-node");
  serveFinder(FileFinder);
}
