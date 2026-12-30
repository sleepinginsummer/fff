import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { FileFinderApi, InitOptions, Result } from "@ff-labs/fff-node";

const METHODS = [
  "grep",
  "multiGrep",
  "fileSearch",
  "directorySearch",
  "glob",
  "mixedSearch",
  "getScanProgress",
  "healthCheck",
  "scanFiles",
] as const;
type Method = (typeof METHODS)[number];
export type AsyncFinder = {
  [K in Method]: (
    ...args: Parameters<FileFinderApi[K]>
  ) => Promise<ReturnType<FileFinderApi[K]>>;
} & { readonly isDestroyed: boolean; readonly isBusy: boolean; destroy(): void };

const SEARCH_METHODS = new Set<Method>([
  "grep",
  "multiGrep",
  "fileSearch",
  "directorySearch",
  "glob",
  "mixedSearch",
]);
const WARMUP_WAIT_MS = 2_500;
const WARMUP_POLL_MS = 150;
const INDEXING_ERROR = "FFF 索引仍在构建中";

type Reply = { id: number; ok: boolean; value?: unknown; error?: string };

export class FinderProcess {
  private child: ChildProcess;
  private sequence = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private failure: Error | null = null;
  private deliberateClose = false;
  private stderr = "";
  private onExit = () => this.close(new Error("FFF 宿主已退出"));

  constructor(
    entry = fileURLToPath(new URL("./finder-child.mjs", import.meta.url)),
    private timeoutMs = 30_000,
  ) {
    this.child = fork(entry, [], {
      execArgv: [],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    this.child.unref();
    this.child.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-4_096);
    });
    this.child.on("message", (message) => this.receive(message as Reply));
    this.child.on("error", (error) => this.close(error));
    this.child.on("exit", (code, signal) =>
      this.close(
        new Error(
          `FFF 子进程已退出 (${code ?? signal})${this.stderr ? `: ${this.stderr}` : ""}`,
        ),
      ),
    );
    this.child.channel?.unref?.();
    (this.child.stderr as typeof this.child.stderr & { unref?: () => void })?.unref?.();
    process.once("exit", this.onExit);
  }

  get closed(): boolean {
    return this.failure !== null;
  }

  request(message: Record<string, unknown>): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.pending.size >= 128 && message.type !== "release")
      return Promise.reject(new Error("FFF 请求队列已满，请稍后重试"));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close(
          new Error(`FFF ${String(message.type)} 请求超时，已终止子进程；请重新搜索`),
        );
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.send({ ...message, id }, (error) => {
          if (error) this.close(error);
        });
      } catch (error) {
        this.close(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(error?: Error): void {
    if (this.failure) return;
    this.deliberateClose = error === undefined;
    this.failure = error ?? new Error("FFF 子进程已关闭");
    process.removeListener("exit", this.onExit);
    this.child.kill("SIGKILL");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(this.failure);
    }
    this.pending.clear();
  }

  async acquire(
    options: InitOptions,
    onDbFailure?: (error: string) => void,
  ): Promise<AsyncFinder> {
    const lease = randomUUID();
    const metadata = (await this.request({ type: "acquire", lease, options })) as {
      dbFailure?: string;
    };
    let released = false;
    let activeCalls = 0;
    const finder = {
      get isDestroyed() {
        return released || isClosed();
      },
      get isBusy() {
        return activeCalls > 0;
      },
      destroy: () => {
        if (released) return;
        released = true;
        if (!this.closed)
          void this.request({ type: "release", lease }).catch((error) => {
            if (!this.deliberateClose)
              console.error("[fff] 释放索引租约失败:", error.message);
          });
      },
    } as AsyncFinder;
    const isClosed = () => this.closed;
    for (const method of METHODS) {
      Object.assign(finder, {
        [method]: async (...args: unknown[]): Promise<Result<unknown>> => {
          if (finder.isDestroyed)
            return { ok: false, error: "FFF 租约已释放或索引进程已重启，请重新搜索" };
          activeCalls++;
          try {
            const deadline = SEARCH_METHODS.has(method)
              ? Date.now() + Math.min(WARMUP_WAIT_MS, Math.max(0, this.timeoutMs - WARMUP_POLL_MS))
              : 0;
            for (;;) {
              const result = (await this.request({
                type: "call",
                lease,
                method,
                args,
              })) as Result<unknown>;
              // 在途请求完成前租约可能已释放，不能把旧续页交回调用方。
              if (finder.isDestroyed)
                return { ok: false, error: "FFF 租约已释放，请重新搜索" };
              // 冷启动索引构建通常很快完成，短暂轮询等待可避免首次搜索直接失败。
              if (
                !result.ok &&
                SEARCH_METHODS.has(method) &&
                typeof result.error === "string" &&
                result.error.includes(INDEXING_ERROR) &&
                Date.now() < deadline
              ) {
                await new Promise((resolve) => setTimeout(resolve, WARMUP_POLL_MS));
                if (finder.isDestroyed)
                  return { ok: false, error: "FFF 租约已释放，请重新搜索" };
                continue;
              }
              return result;
            }
          } catch (error) {
            return {
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          } finally {
            activeCalls--;
          }
        },
      });
    }
    try {
      if (metadata.dbFailure) onDbFailure?.(metadata.dbFailure);
    } catch (error) {
      finder.destroy();
      throw error;
    }
    return finder;
  }

  private receive(message: Reply): void {
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.value);
    else pending.reject(new Error(message.error ?? "FFF 子进程操作失败"));
  }
}

export function acquireFinder(
  options: InitOptions,
  onDbFailure?: (error: string) => void,
): Promise<AsyncFinder> {
  // 新版声明搜索需要新版绑定，重载后不能借用仍服务旧会话的 V1 进程。
  const shared = globalThis as typeof globalThis & { __piFffProcessV2?: FinderProcess };
  if (!shared.__piFffProcessV2 || shared.__piFffProcessV2.closed)
    shared.__piFffProcessV2 = new FinderProcess();
  return shared.__piFffProcessV2.acquire(options, onDbFailure);
}
