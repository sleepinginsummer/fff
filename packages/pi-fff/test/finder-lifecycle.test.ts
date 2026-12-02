import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import type { AsyncFinder } from "../src/finder-process";

let acquire: () => Promise<AsyncFinder>;
mock.module("../src/finder-process", () => ({ acquireFinder: () => acquire() }));
const { FilePickerFactory } = await import("../src/file-picker");
const { AuxFinderPool, IDLE_TTL_MS, MAX_AUX } = await import("../src/aux-finders");
afterEach(() => setSystemTime());

function finder() {
  let destroyed = false;
  return {
    get isDestroyed() {
      return destroyed;
    },
    isBusy: false,
    destroy: mock(() => {
      destroyed = true;
    }),
    getScanProgress: async () => ({
      ok: true,
      value: { isScanning: false, isWarmupComplete: true },
    }),
  } as unknown as AsyncFinder;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function factory() {
  return new FilePickerFactory({ frecencyDbPath: "/unused", historyDbPath: "/unused" });
}
function pool(pickers = factory()) {
  return new AuxFinderPool({ enableFsRootScanning: false, pickers });
}

test("关闭 factory 后，迟到的 acquire 释放租约而不交出实例", async () => {
  const gate = deferred<AsyncFinder>();
  acquire = () => gate.promise;
  const pickers = factory();
  const late = finder();
  const pending = pickers.create({ basePath: "/a" });
  pickers.destroy();
  gate.resolve(late);
  await expect(pending).rejects.toThrow("closed");
  expect(late.destroy).toHaveBeenCalledTimes(1);
});

test("关闭辅助池时，创建中的实例不会复活", async () => {
  const gate = deferred<AsyncFinder>();
  acquire = () => gate.promise;
  const pickers = factory();
  const aux = pool(pickers);
  const late = finder();
  const pending = aux.acquire("/a");
  aux.destroy();
  gate.resolve(late);
  await expect(pending).rejects.toThrow("closed");
  expect(late.isDestroyed).toBe(true);
  expect(aux.size()).toBe(0);
  pickers.destroy();
});

test("辅助池容量包含创建中的实例，同路径并发仍合并", async () => {
  const gates: ReturnType<typeof deferred<AsyncFinder>>[] = [];
  acquire = () => {
    const gate = deferred<AsyncFinder>();
    gates.push(gate);
    return gate.promise;
  };
  const pickers = factory();
  const aux = pool(pickers);
  const first = aux.acquire("/a");
  const duplicate = aux.acquire("/a");
  const others = [aux.acquire("/b"), aux.acquire("/c")];
  await expect(aux.acquire("/d")).rejects.toThrow("忙");
  expect(gates.length).toBe(MAX_AUX);
  for (const gate of gates) gate.resolve(finder());
  const [a, same] = await Promise.all([first, duplicate, ...others]);
  expect(a.finder).toBe(same.finder);
  expect(aux.size()).toBe(MAX_AUX);
  aux.destroy();
  pickers.destroy();
});

test("辅助池空闲回收无需下一次搜索触发", async () => {
  acquire = async () => finder();
  const pickers = factory();
  const aux = pool(pickers);
  const lease = (await aux.acquire("/a")).finder;
  try {
    setSystemTime(Date.now() + IDLE_TTL_MS + 100);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(lease.isDestroyed).toBe(true);
  } finally {
    aux.destroy();
    pickers.destroy();
  }
});
