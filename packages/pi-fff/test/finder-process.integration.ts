import { afterEach, expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FinderProcess } from "../src/finder-process";

const fixture = fileURLToPath(new URL("./fixtures/finder-child.mjs", import.meta.url));
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "fff-process-")));
const hosts: FinderProcess[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
});
process.on("exit", () => rmSync(root, { recursive: true, force: true }));
function host(timeout = 3_000) {
  const value = new FinderProcess(fixture, timeout);
  hosts.push(value);
  return value;
}

test("阻塞原生调用期间，宿主 HTTP 仍响应", async () => {
  const processHost = host();
  const finder = await processHost.acquire({ basePath: root });
  const server = createServer((_request, response) => response.end("alive"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    let finished = false;
    const search = finder.grep("block:700").then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    const address = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/login`, {
      signal: AbortSignal.timeout(300),
    });
    expect(await response.text()).toBe("alive");
    expect(finished).toBe(false);
    expect((await search).ok).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
    finder.destroy();
  }
});

test("七个会话同目录只建一个索引，租约独立失效", async () => {
  const processHost = host();
  const metadata = (await Promise.all(
    Array.from({ length: 7 }, (_, i) =>
      processHost.request({
        type: "acquire",
        lease: `session-${i}`,
        options: { basePath: root },
      }),
    ),
  )) as { indexId: number }[];
  expect(new Set(metadata.map((entry) => entry.indexId)).size).toBe(1);
  const a = await processHost.acquire({ basePath: root });
  const b = await processHost.acquire({ basePath: root });
  a.destroy();
  expect(a.isDestroyed).toBe(true);
  expect((await a.grep("needle")).ok).toBe(false);
  expect((await b.grep("needle")).ok).toBe(true);
  b.destroy();
});

test("真实路径别名共享，但配置不同的索引不混用", async () => {
  const processHost = host();
  const link = `${root}-link`;
  symlinkSync(root, link);
  try {
    const acquire = (lease: string, basePath: string, followSymlinks = false) =>
      processHost.request({
        type: "acquire",
        lease,
        options: { basePath, followSymlinks },
      }) as Promise<{ indexId: number }>;
    const a = await acquire("a", root);
    const b = await acquire("b", link);
    const c = await acquire("c", root, true);
    expect(a.indexId).toBe(b.indexId);
    expect(c.indexId).not.toBe(a.indexId);
  } finally {
    rmSync(link);
  }
});

test("超时终止子进程，所有旧租约失效，新进程可恢复", async () => {
  const processHost = host(500);
  const a = await processHost.acquire({ basePath: root });
  const b = await processHost.acquire({ basePath: root });
  const blocked = a.grep("block:2000");
  const queued = b.grep("needle");
  expect((await blocked).ok).toBe(false);
  expect((await queued).ok).toBe(false);
  expect(a.isDestroyed).toBe(true);
  expect(b.isDestroyed).toBe(true);
  expect((await (await host().acquire({ basePath: root })).grep("needle")).ok).toBe(true);
});

test("子进程崩溃返回工具错误，释放中的在途结果不再交回", async () => {
  const processHost = host();
  const a = await processHost.acquire({ basePath: root });
  const search = a.grep("block:100");
  a.destroy();
  expect((await search).ok).toBe(false);
  const b = await processHost.acquire({ basePath: root });
  expect((await b.grep("crash")).ok).toBe(false);
  expect(b.isDestroyed).toBe(true);
});

test("冷启动索引构建中短暂等待后自动重试成功", async () => {
  const processHost = host();
  const finder = await processHost.acquire({
    basePath: root,
    frecencyDbPath: "__warmup_2__",
  });
  try {
    const result = await finder.grep("needle");
    expect(result.ok).toBe(true);
  } finally {
    finder.destroy();
  }
});

test("Node 宿主无其他工作时可以退出，并终止索引子进程", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const entry = fileURLToPath(new URL("./fixtures/host-exit.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)("node", [entry, root], { timeout: 3_000 });
  const pid = Number(stdout.trim());
  expect(Number.isInteger(pid)).toBe(true);
  expect(pid).toBeGreaterThan(0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(() => process.kill(pid, 0)).toThrow();
});
