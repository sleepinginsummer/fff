import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const root = await mkdtemp(path.join(tmpdir(), "pi-fff-native-"));
const cwd = path.join(root, "workspace");
const sessions = [];
try {
  await mkdir(cwd);
  await mkdir(path.join(root, "agent"));
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  process.env.PI_FFF_MULTIGREP = "1";
  await Promise.all(
    Array.from({ length: 60 }, (_, i) =>
      writeFile(
        path.join(cwd, `sample-${String(i).padStart(2, "0")}.ts`),
        `export function needle${i}() { return "native_token"; }\nneedle${i}();\n`,
      ),
    ),
  );
  for (const dir of ["src", "nested/src"]) {
    await mkdir(path.join(cwd, dir), { recursive: true });
    await writeFile(path.join(cwd, dir, "guide.md"), "guide\n");
  }
  const jiti = createJiti(import.meta.url, { moduleCache: false });
  const { default: extension } = await jiti.import("../src/index.ts");
  function makeSession() {
    const events = new Map();
    const tools = new Map();
    const errors = [];
    extension({
      getFlag: () => undefined,
      registerFlag() {},
      registerCommand() {},
      on: (event, handler) => events.set(event, handler),
      registerTool: (tool) => tools.set(tool.name, tool),
      getActiveTools: () => ["read"],
      setActiveTools() {},
      appendEntry() {},
    });
    const ctx = {
      cwd,
      sessionManager: { getEntries: () => [] },
      ui: {
        notify: (text, level) => {
          if (level === "error") errors.push(text);
        },
        setStatus() {},
      },
    };
    const session = { events, tools, ctx, errors };
    sessions.push(session);
    return session;
  }
  const batch = Array.from({ length: 7 }, makeSession);
  const start = performance.now();
  await Promise.all(
    batch.map((session) => session.events.get("session_start")({}, session.ctx)),
  );
  for (const session of batch) assert.deepEqual(session.errors, []);
  console.log(
    `七个扩展实例（真实原生库）初始化: ${Math.round(performance.now() - start)}ms`,
  );
  const run = (session, name, params) =>
    session.tools.get(name).execute("native-test", params, new AbortController().signal);
  const found = await run(batch[0], "find_ff", { pattern: "sample", limit: 5 });
  assert.equal(found.details.totalMatched, 60);
  assert.equal(found.details.hasMore, true);
  const findCursor = found.content[0].text.match(/cursor="([^"]+)"/)[1];
  const page = await run(batch[0], "find_ff", { pattern: "sample", cursor: findCursor });
  assert.equal(page.details.pageIndex, 1);
  assert.equal(new Set([found, page].flatMap(entry => entry.structuredContent.results.map(row => row.path))).size, 10);
  // 纯 glob 的原生分数可能为零，仍须按请求的页长完整列出。
  const names = [];
  let findPage = await run(batch[0], "find_ff", { pattern: "*.ts", limit: 7 });
  assert.doesNotMatch(findPage.content[0].text, /weak scattered/);
  for (let n = 0; n < 9; n++) {
    const data = findPage.structuredContent;
    assert.equal(data.matches, 60);
    assert.equal(data.results.length, n < 8 ? 7 : 4);
    assert.equal(data.weak, false);
    assert.equal(findPage.details.hasMore, Boolean(data.cursor));
    names.push(...data.results.map(row => row.path));
    if (!data.cursor) break;
    findPage = await run(batch[0], "find_ff", { pattern: "*.ts", cursor: data.cursor });
  }
  assert.equal(names.length, 60);
  assert.equal(new Set(names).size, 60);
  const one = await run(batch[0], "find_ff", { pattern: "", path: "sample-12.ts" });
  assert.deepEqual(one.structuredContent.results.map(row => row.path), ["sample-12.ts"]);
  for (const scope of ["src/", "src/**", "src/guide.md"]) {
    const scoped = await run(batch[0], "find_ff", { pattern: "", path: scope });
    assert.deepEqual(scoped.structuredContent.results.map(row => row.path), ["src/guide.md"]);
  }
  console.log("真实原生库: 文件名与目录过滤，模糊搜索续页，通配符 60 个文件分 9 页无重漏 ✓");
  const grep = await run(batch[0], "grep_ff", { pattern: "native_token", limit: 5 });
  assert.ok(grep.details.totalMatched >= 5);
  const grepCursor = grep.content[0].text.match(/cursor="([^"]+)"/)[1];
  const next = await run(batch[0], "grep_ff", {
    pattern: "native_token",
    cursor: grepCursor,
  });
  assert.ok(next.details.totalMatched > 0);
  // 真实子进程必须按声明过滤，并让普通匹配的续页保留回退阶段。
  const defs = await run(batch[0], "grep_ff", {
    pattern: "needle42",
    definitions_only: true,
  });
  assert.match(defs.content[0].text, /export function needle42/);
  assert.doesNotMatch(defs.content[0].text, /needle42\(\);|No matching definitions/);
  const fallback = await run(batch[0], "grep_ff", {
    pattern: "native_token",
    definitions_only: true,
    limit: 5,
  });
  assert.match(fallback.content[0].text, /Showing other matches/);
  const cursor = fallback.content[0].text.match(/cursor="([^"]+)"/)[1];
  const more = await run(batch[0], "grep_ff", { pattern: "native_token", cursor });
  assert.match(more.content[0].text, /native_token/);
  await assert.rejects(
    run(batch[0], "multi_grep_ff", { patterns: ["native_token"], cursor }),
    /cursor expired/,
  );
  console.log("真实原生库: 声明过滤、回退分页和跨工具游标隔离 ✓");
  const multi = await run(batch[0], "multi_grep_ff", {
    patterns: ["native_token"],
    limit: 5,
  });
  assert.ok(multi.details.totalMatched > 0);
  await assert.rejects(
    run(batch[1], "grep_ff", { pattern: "native_token", cursor: grepCursor }),
    /cursor expired/,
  );
  await assert.rejects(
    run(batch[1], "find_ff", { pattern: "sample", cursor: findCursor }),
    /cursor expired/,
  );
  const externalRoots = Array.from({ length: 4 }, (_, i) =>
    path.join(root, `external-${i}`),
  );
  for (const directory of externalRoots) {
    await mkdir(directory);
    for (let i = 0; i < 3; i++)
      await writeFile(path.join(directory, `sample-${i}.ts`), "native_token\n");
  }
  const outsideGrep = await run(batch[0], "grep_ff", {
    pattern: "native_token",
    path: externalRoots[0],
    limit: 1,
  });
  const outsideCursor = outsideGrep.content[0].text.match(/cursor="([^"]+)"/)[1];
  const outsideFind = await run(batch[0], "find_ff", {
    pattern: "sample",
    path: externalRoots[0],
    limit: 1,
  });
  const outsideFindCursor = outsideFind.content[0].text.match(/cursor="([^"]+)"/)[1];
  const outsideMore = await run(batch[0], "find_ff", {
    pattern: "sample", cursor: outsideFindCursor, path: externalRoots[1],
  });
  for (const entry of [outsideFind, outsideMore]) {
    const hit = entry.structuredContent.results[0];
    assert.equal(path.dirname(hit.path), externalRoots[0]);
    assert.ok(entry.content[0].text.startsWith(hit.path));
  }
  assert.notEqual(outsideFind.structuredContent.results[0].path, outsideMore.structuredContent.results[0].path);
  await run(batch[1], "find_ff", { pattern: "sample", path: externalRoots[0] });
  for (const directory of externalRoots.slice(1))
    await run(batch[0], "find_ff", { pattern: "sample", path: directory });
  await assert.rejects(
    run(batch[0], "grep_ff", { pattern: "native_token", cursor: outsideCursor }),
    /cursor expired/,
  );
  await assert.rejects(
    run(batch[0], "find_ff", { pattern: "sample", cursor: outsideFindCursor }),
    /cursor expired/,
  );
  assert.equal(
    (await run(batch[1], "find_ff", { pattern: "sample", path: externalRoots[0] })).details
      .totalMatched,
    3,
  );
  console.log("辅助池淘汰: 原租约双类游标失效，另一会话仍可使用共享索引 ✓");
  await batch[0].events.get("session_shutdown")({}, batch[0].ctx);
  await assert.rejects(
    run(batch[0], "grep_ff", { pattern: "native_token", cursor: grepCursor }),
    /cursor expired/,
  );
  assert.equal(
    (await run(batch[1], "find_ff", { pattern: "sample" })).details.totalMatched,
    60,
  );
  const beforeCwdChange = await run(batch[2], "find_ff", { pattern: "sample", limit: 1 });
  const oldCwdCursor = beforeCwdChange.content[0].text.match(/cursor="([^"]+)"/)[1];
  batch[2].ctx.cwd = externalRoots[0];
  await batch[2].events.get("session_start")({}, batch[2].ctx);
  await assert.rejects(
    run(batch[2], "find_ff", { pattern: "sample", cursor: oldCwdCursor }),
    /cursor expired/,
  );
  assert.equal(
    (await run(batch[2], "find_ff", { pattern: "sample" })).details.totalMatched,
    3,
  );
  console.log(
    "真实原生库: find_ff/grep_ff/multi-grep、双类分页、跨会话拒绝游标、关闭租约后其余会话继续搜索 ✓",
  );
  globalThis.__piFffProcessV2.close();
  assert.equal(
    (await run(batch[1], "find_ff", { pattern: "sample" })).details.totalMatched,
    60,
  );
  console.log("真实 Node 宿主: 原生进程重启后重新建立索引 ✓");
} finally {
  for (const session of sessions)
    await session.events.get("session_shutdown")({}, session.ctx);
  globalThis.__piFffProcessV2?.close();
  await rm(root, { recursive: true, force: true });
}
