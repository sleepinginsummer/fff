import type { InitOptions } from "@ff-labs/fff-node";
import { acquireFinder, type AsyncFinder } from "./finder-process";
import { SCAN_TIMEOUT_MS } from "./sdk";

export interface PickerOptions {
  basePath: string;
  enableHomeDirScanning?: boolean;
  enableFsRootScanning?: boolean;
  followSymlinks?: boolean;
}

export class FilePickerFactory {
  private dbDisabled = false;
  private closed = false;
  private leases = new Set<AsyncFinder>();

  constructor(
    private opts: {
      frecencyDbPath: string;
      historyDbPath: string;
      onDbFailure?: (error: string) => void;
    },
  ) {}

  get databasesDisabled(): boolean {
    return this.dbDisabled;
  }

  async create(options: PickerOptions): Promise<AsyncFinder> {
    if (this.closed) throw new Error("FFF picker factory is closed");
    for (const lease of this.leases) if (lease.isDestroyed) this.leases.delete(lease);
    // Web 宿主默认关闭内容索引与 mmap 预热，避免重复读取外置盘大目录。
    const init: InitOptions = {
      ...options,
      aiMode: true,
      disableContentIndexing: true,
      disableMmapCache: true,
    };
    if (!this.dbDisabled) {
      init.frecencyDbPath = this.opts.frecencyDbPath;
      init.historyDbPath = this.opts.historyDbPath;
    }
    const finder = await acquireFinder(init, (error) => {
      this.dbDisabled = true;
      this.opts.onDbFailure?.(error);
    });
    if (this.closed) {
      finder.destroy();
      throw new Error("FFF picker factory is closed");
    }
    this.leases.add(finder);
    const release = finder.destroy.bind(finder);
    finder.destroy = () => {
      this.leases.delete(finder);
      release();
    };
    try {
      // 只等待一次完整就绪条件；超时仍由每次搜索的子进程闸门拦截。
      const deadline = Date.now() + SCAN_TIMEOUT_MS;
      while (true) {
        if (this.closed) throw new Error("FFF picker factory is closed");
        const progress = await finder.getScanProgress();
        if (this.closed || finder.isDestroyed)
          throw new Error("FFF picker factory is closed");
        if (!progress.ok) throw new Error(progress.error);
        if (!progress.value.isScanning && progress.value.isWarmupComplete) return finder;
        if (Date.now() >= deadline) return finder;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } catch (error) {
      finder.destroy();
      throw error;
    }
  }

  destroy(): void {
    this.closed = true;
    for (const finder of this.leases) finder.destroy();
    this.leases.clear();
  }
}
