import { serveFinder } from "../../src/finder-child.mjs";

serveFinder(
  {
    create(options) {
      let destroyed = false;
      let warmupLeft = options.frecencyDbPath === "__warmup_2__" ? 2 : 0;
      return {
        ok: true,
        value: {
          getScanProgress: () => {
            if (warmupLeft > 0) {
              warmupLeft--;
              return {
                ok: true,
                value: { isScanning: true, isWarmupComplete: false },
              };
            }
            return {
              ok: true,
              value: { isScanning: false, isWarmupComplete: true },
            };
          },
          grep(query) {
            if (query === "crash") process.exit(23);
            if (query.startsWith("block:"))
              Atomics.wait(
                new Int32Array(new SharedArrayBuffer(4)),
                0,
                0,
                Number(query.slice(6)),
              );
            return {
              ok: true,
              value: { items: [], totalMatched: 0, totalFiles: 1, nextCursor: null },
            };
          },
          healthCheck: () => ({
            ok: true,
            value: { basePath: options.basePath, destroyed },
          }),
          destroy() {
            destroyed = true;
          },
        },
      };
    },
  },
  { idleMs: 50 },
);
