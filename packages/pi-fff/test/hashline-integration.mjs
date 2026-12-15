import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [hashline, vault] = process.argv.slice(2);
assert.ok(hashline, "请传入 pi-hashline-edit-pro 的 index.ts 路径");
const root = await mkdtemp(join(await realpath(tmpdir()), "pi-fff-hashline-"));
const cwd = join(root, "workspace");
const agentDir = join(root, "agent");
const target = join(cwd, "hit.ts");
const external = join(root, "external");
let session;
try {
  Object.assign(process.env, {
    PI_CODING_AGENT_DIR: agentDir,
    PI_HASHLINE_DIR: join(root, "hashline"),
    PI_FFF_MODE: "tools-only",
    PI_FFF_MULTIGREP: "1",
    FFF_FRECENCY_DB: join(root, "frecency"),
    FFF_HISTORY_DB: join(root, "history"),
  });
  await Promise.all([cwd, agentDir, external].map((path) => mkdir(path)));
  await writeFile(target, "export function demoSymbol() {\n  return demoSymbol;\n}\n");
  const reorder = join(cwd, "order.ts");
  await writeFile(reorder, "const moveFirst = 1;\nconst moveSecond = 2;\n");
  await writeFile(join(external, "hit.ts"), "export const externalSymbol = 1;\n");
  const {
    createAgentSession, createCodemodeExtension, DefaultResourceLoader,
    ModelRuntime, SessionManager, SettingsManager,
  } = await import(process.env.PI_FFF_TEST_SDK_PATH ?? "@earendil-works/pi-coding-agent");
  const settingsManager = SettingsManager.inMemory({});
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [
      fileURLToPath(new URL("../src/index.ts", import.meta.url)),
      ...(vault ? [resolve(vault)] : []),
      resolve(hashline),
    ],
    extensionFactories: [createCodemodeExtension({ models: false })],
  });
  await resourceLoader.reload();
  assert.deepEqual(resourceLoader.getExtensions().errors, []);
  ({ session } = await createAgentSession({
    cwd, agentDir, settingsManager, modelRuntime, resourceLoader,
    sessionManager: SessionManager.inMemory(cwd), tools: ["+grep", "+find", "+codemode"],
  }));
  await session.bindExtensions({ mode: "rpc" });
  const active = session.getActiveToolNames();
  for (const name of ["grep", "find", "grep_ff", "find_ff", "multi_grep_ff", "insert", "replace", "move", "codemode"]) {
    assert.ok(active.includes(name), `未激活 ${name}`);
  }
  assert.ok(!active.includes("ffgrep") && !active.includes("fffind"));
  assert.ok(session.systemPrompt.includes("prefer grep_ff over grep"));
  assert.ok(session.systemPrompt.includes("prefer find_ff over find"));

  // 只模拟发出调用的助手消息，嵌套工具、事件、搜索进程和文件写入都由 SDK 实际执行。
  async function run(id, code) {
    const tool = session.agent.state.tools.find((t) => t.name === "codemode");
    session.agent.state.messages = [{
      role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: { code } }],
      stopReason: "toolUse", timestamp: Date.now(),
    }];
    const result = await tool.execute(id, { code }, new AbortController().signal);
    const output = result.content.map((block) => block.text).join("\n");
    assert.ok(output.includes("CHECK_PASSED"), output);
  }
  await run("edit", `
    const found = await tools.find_ff({ pattern: "**/hit.ts" });
    if (found.kind !== "find" || found.results[0].path !== "hit.ts") throw Error("文件路径不正确");
    const data = await tools.grep_ff({ pattern: "demoSymbol", path: found.results[0].path, context: 1 });
    const file = data.results[0];
    const [head, body, tail] = file.lines;
    if (data.matches !== 2 || file.lines.length !== 3 || file.matchLines.join() !== "1,2") throw Error("重复上下文");
    if (body.text !== "  return demoSymbol;" || !data.text.includes("3-│ " + tail.anchor + "│}")) throw Error("缩进或上下文锚点错误");
    await tools.replace({ remove_from: body.anchor, remove_to: body.anchor, text: "  return 42;" });
    await tools.insert({ anchor: tail.anchor, direction: "after", text: "demoSymbol();" });
    const legacy = await tools.grep({ pattern: "demoSymbol", literal: true });
    if (!(legacy.text ?? legacy).includes(head.anchor + "│export function")) throw Error("原 grep 的锚点不一致");
    return "CHECK_PASSED";
  `);
  assert.equal(await readFile(target, "utf8"), "export function demoSymbol() {\n  return 42;\n}\ndemoSymbol();\n");
  await run("move", `
    const data = await tools.multi_grep_ff({ patterns: ["moveFirst", "moveSecond"] });
    const [a, b] = data.results[0].lines;
    if (!a.anchor || !b.anchor) throw Error("多模式搜索缺少锚点");
    await tools.move({ source_from: b.anchor, source_to: b.anchor, anchor: a.anchor, direction: "before" });
    return "CHECK_PASSED";
  `);
  assert.equal(await readFile(reorder, "utf8"), "const moveSecond = 2;\nconst moveFirst = 1;\n");
  await run("outside", `
    const found = await tools.find_ff({ pattern: "*.ts", path: ${JSON.stringify(external)} });
    const path = found.results[0].path;
    const text = await tools.read({ path });
    if (!text.includes("externalSymbol")) throw Error("读到了工作区里的同名文件");
    const page = await tools.grep_ff({ pattern: "externalSymbol", path, definitions_only: true });
    const row = page.results[0].lines[0];
    if (!row.anchor || !page.text.includes(row.anchor)) throw Error("未找到可编辑的外部定义");
    await tools.replace_match({ replace_from: row.anchor, replace_to: row.anchor, match: "1", replacement: "2" });
    return "CHECK_PASSED";
  `);
  assert.equal(await readFile(join(external, "hit.ts"), "utf8"), "export const externalSymbol = 2;\n");
  assert.ok(!(await readFile(target, "utf8")).includes("externalSymbol"));
  console.log("Pi SDK + Codemode 联测通过，find_ff 路径可直接读取和搜索，原 grep 与 find 并存，锚点可直接替换、插入、移动及跨目录编辑");
} finally {
  await session?.dispose();
  globalThis.__piFffProcessV2?.close();
  await rm(root, { recursive: true, force: true });
}
