import { createJiti } from "jiti";
import { fileURLToPath } from "node:url";
const jiti = createJiti(import.meta.url);
const { FinderProcess } = await jiti.import("../../src/finder-process.ts");
const host = new FinderProcess(
  fileURLToPath(new URL("./finder-child.mjs", import.meta.url)),
);
await host.acquire({ basePath: process.argv[2] });
console.log(host.child.pid);
