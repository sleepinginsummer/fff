import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFinderService } from "../src/finder-child.mjs";

test("六个搜索入口在未就绪与探测失败时均不进入原生搜索", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fff-guard-"));
  let ready = false;
  let fail = false;
  let calls = 0;
  const methods = [
    "grep",
    "multiGrep",
    "fileSearch",
    "directorySearch",
    "glob",
    "mixedSearch",
  ];
  const finder = {
    getScanProgress: () =>
      fail
        ? { ok: false, error: "probe failed" }
        : { ok: true, value: { isScanning: !ready, isWarmupComplete: ready } },
    destroy() {},
    ...Object.fromEntries(
      methods.map((method) => [
        method,
        () => {
          calls++;
          return { ok: true, value: [] };
        },
      ]),
    ),
  };
  const service = createFinderService({ create: () => ({ ok: true, value: finder }) });
  try {
    service.handle({ type: "acquire", lease: "a", options: { basePath: root } });
    for (const method of methods)
      expect(service.handle({ type: "call", lease: "a", method, args: [] }).ok).toBe(
        false,
      );
    expect(calls).toBe(0);
    fail = true;
    expect(
      service.handle({ type: "call", lease: "a", method: "grep", args: [] }),
    ).toEqual({ ok: false, error: "probe failed" });
    expect(calls).toBe(0);
    fail = false;
    ready = true;
    for (const method of methods)
      expect(service.handle({ type: "call", lease: "a", method, args: [] }).ok).toBe(
        true,
      );
    expect(calls).toBe(6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("共享池只回收无引用索引，回收后旧租约不能复活", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fff-service-"));
  let clock = 0;
  let destroys = 0;
  let creates = 0;
  const service = createFinderService(
    {
      create: () => {
        creates++;
        return {
          ok: true,
          value: {
            destroy() {
              destroys++;
            },
          },
        };
      },
    },
    { maxEntries: 1, idleMs: 100, now: () => clock },
  );
  const acquire = (lease, basePath) =>
    service.handle({ type: "acquire", lease, options: { basePath } });
  try {
    const other = path.join(root, "other");
    mkdirSync(other);
    const a = acquire("a", root);
    const b = acquire("b", root);
    expect(a.indexId).toBe(b.indexId);
    expect(creates).toBe(1);
    expect(() => acquire("c", other)).toThrow("上限");
    service.handle({ type: "release", lease: "a" });
    clock = 200;
    service.sweep();
    expect(destroys).toBe(0);
    service.handle({ type: "release", lease: "b" });
    clock = 301;
    service.sweep();
    expect(destroys).toBe(1);
    const fresh = acquire("d", root);
    expect(fresh.indexId).not.toBe(a.indexId);
    expect(() =>
      service.handle({ type: "call", lease: "a", method: "grep", args: [] }),
    ).toThrow("已释放");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LMDB 打开失败保留诊断，替代索引跨会话复用", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fff-db-"));
  let attempts = 0;
  const service = createFinderService({
    create(options) {
      attempts++;
      return options.frecencyDbPath
        ? { ok: false, error: "db locked" }
        : { ok: true, value: { destroy() {} } };
    },
  });
  try {
    const a = service.handle({
      type: "acquire",
      lease: "a",
      options: { basePath: root, frecencyDbPath: "/unused" },
    });
    const b = service.handle({
      type: "acquire",
      lease: "b",
      options: { basePath: root, frecencyDbPath: "/unused" },
    });
    expect(a.dbFailure).toBe("db locked");
    expect(b.dbFailure).toBe("db locked");
    expect(a.indexId).toBe(b.indexId);
    expect(attempts).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
