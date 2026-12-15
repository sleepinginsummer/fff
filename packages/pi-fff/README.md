# @ff-labs/pi-fff

[pi](https://github.com/badlogic/pi-mono) 扩展，使用 [FFF](https://github.com/dmtrKovalenko/fff) 索引搜索文件和内容。默认与现有 `grep`、`find` 并存。

## What it does

| Built-in tool | pi-fff tool | Improvement |
|---|---|---|
| `find` (spawns `fd`) | `find_ff` (FFF `fileSearch`) | Fuzzy matching, frecency ranking, git-aware, pre-indexed |
| `grep` (spawns `rg`) | `grep_ff` (FFF `grep`) | SIMD-accelerated, frecency-ordered, isolated native process |
| *(none)* | `multi_grep_ff` (FFF `multiGrep`) | OR-logic multi-pattern search via Aho-Corasick |
| `@` file autocomplete (fd-backed) | `@` file autocomplete (FFF-backed, default) | Fuzzy ranking from FFF index/frecency |

### Key advantages over built-in tools

- **原生进程隔离** — FFF 在常驻子进程执行，创建、搜索和销毁都不会同步占用宿主事件循环。
- **共享文件索引** — 同一宿主内、真实目录和配置相同的会话共用索引，每个会话保留独立租约与分页游标。
- **Frecency ranking** — files you access often rank higher. Learns across sessions.
- **Query history** — remembers which files were selected for which queries. Combo boost.
- **Git-aware** — modified/staged/untracked files are boosted in results.
- **Smart case** — case-insensitive when query is all lowercase, case-sensitive otherwise.
- **模糊文件搜索** — `find_ff` 支持模糊匹配和 glob。
- **Cursor pagination** — grep results include a cursor for fetching the next page.

本 fork 的原生绑定固定为 `0.12.1`。默认关闭内容索引和 mmap 预热，保留文件索引、实时内容搜索与文件监听。共享池上限 8 个目录，最后一个租约释放后保留 30 秒。请求超过 30 秒会终止子进程，旧游标随即失效，新搜索会重新创建索引。辅助池仍最多 3 个目录，空闲 5 分钟后主动回收。详见 [fork 说明](../../FORK.md)。
## Install

Requirements:
- pi

### Install as a pi package

**上游 npm 包（不包含本 fork 的改动）：**

```bash
pi install npm:@ff-labs/pi-fff
```

Project-local install:

```bash
pi install -l npm:@ff-labs/pi-fff
```

**Via git:**

```bash
pi install git:github.com/sleepinginsummer/fff@fix/pi-fff-process-isolation
```

Pin to a release:

```bash
pi install git:github.com/dmtrKovalenko/fff@v0.3.0
```

### Local development / manual install

```bash
git clone https://github.com/dmtrKovalenko/fff.git
cd fff/packages/pi-fff
npm install
```

Then add to your pi `settings.json`:

```json
{
  "extensions": ["/path/to/fff/packages/pi-fff/src/index.ts"]
}
```

Or test directly:

```bash
pi -e /path/to/fff/packages/pi-fff/src/index.ts
```

默认工具名为 `grep_ff` 和 `find_ff`，设置 `PI_FFF_MULTIGREP=1` 后还会注册 `multi_grep_ff`。升级后请将脚本或自选工具列表中的 `ffgrep`、`fffind`、`fff-multi-grep` 改成对应的新名称。

## Tools

### `grep_ff`

查定义、引用和待编辑代码时优先使用 `grep_ff`。它自动识别正则，按大小写智能匹配。需要强制字面量匹配、严格的 ripgrep 语义或索引不可用时，可继续使用原有 `grep`。

安装支持联动的 pi-hashline-edit-pro 并开启 Anchor grep 后，命中行显示为 `12:│ abcde│正文`，上下文显示为 `11-│ fghij│正文`。可直接用五字母锚点调用编辑工具。没有锚点时，编辑前先用 `read` 读取目标行。原生结果被截短、与磁盘不一致或当前模型关闭了锚点时不会发放锚点。

Codemode 可从 `results[].lines[]` 取 `line`、`text` 和可选的 `anchor`。`matchLines` 是命中行号，`cursor` 用于翻页，`text` 保留所有提示。未加载 hashline 时也返回结构化搜索结果。凭据扩展遮蔽了输出时，脚本可能只收到文本。

Set `definitions_only: true` to try matching declarations, ordinary exact matches, fuzzy declarations, then fuzzy ordinary matches. Exact stages finish before fallback. An empty fuzzy stage can fall back after two seconds, before it has scanned the full index.

Fallback results carry a notice; fuzzy results say “Maybe you meant”. Cursors keep the current stage and file constraints. Once a stage returns matches, pagination stays in that stage.

If all four stages find nothing, the tool suggests up to three files elsewhere in the same index, preserving exclusions. Filename-only suggestions are labeled as unverified.

The optional `multi_grep_ff` tool accepts the same flag but only tries declarations and ordinary literal matches. Omitting the flag keeps ordinary search behavior.

Parameters:
- `pattern` — search text or regex
- `definitions_only` — try declarations first and report fallbacks
- `path` — directory/file constraint (e.g. `src/`, `*.ts`)
- `caseSensitive` — 强制区分大小写
- `exclude` — 排除路径或 glob，接受字符串和数组
- `context` — context lines around matches
- `limit` — 每页目标命中数，默认 20，读完当前文件可能超过此值
- `cursor` — pagination cursor from previous result

### `find_ff`

按文件名或目录找文件时优先用 `find_ff`。它对完整相对路径做模糊匹配，按 FFF 的原生顺序返回。查函数、类型或引用时用 `grep_ff`。

| 目的 | 参数 |
|---|---|
| 用一两个关键词找文件 | `{ "pattern": "sidebar rail" }` |
| 查找文件名完全匹配的文件 | `{ "pattern": "**/index.ts" }` |
| 只列出指定目录中的文件 | `{ "pattern": "", "path": "src/" }` |
| 按后缀搜索并排除测试文件 | `{ "pattern": "*.ts", "path": "src/", "exclude": "*.test.ts" }` |

`limit` 默认 30。只有模糊匹配很弱且未指定数量时，首屏才缩至 5 条。通配符搜索按正常页长返回。翻页时保留原 `pattern` 并传入 `cursor`，沿用首次搜索的目录、筛选条件和页长。

Codemode 返回 `matches`（匹配总数）、`results`（本页）、`weak`（是否为弱匹配）、展示文本 `text` 和可选的 `cursor`。`results[].path` 不包含 Git 标记，可直接传给 `read` 或 `grep_ff`。工作区内用相对路径，外部目录用绝对路径。凭据扩展遮蔽路径时，脚本可能只收到文本。

### `multi_grep_ff`

OR-logic multi-pattern content search. SIMD-accelerated Aho-Corasick.

Parameters:
- `patterns` — array of literal patterns (OR logic)
- `definitions_only` — prefer declarations; fall back to ordinary literal matches with a notice
- `constraints` — file constraints (e.g. `*.{ts,tsx} !test/`)
- `context` — context lines
- `limit` — 每页默认 20 个结果
- `cursor` — pagination cursor

## Commands

- `/fff-health` — show FFF status (indexed files, git info, frecency/history DB status)
- `/fff-rescan` — trigger a file rescan
- `/fff-mode <mode>` — switch mode (tool name changes require `/reload`)

## Modes

- `tools-and-ui`（默认）同时提供 `find_ff`、`grep_ff`、可选的 `multi_grep_ff` 与 FFF 驱动的 `@` 补全
- `tools-only`: additional tools only; keep pi's default `@` autocomplete
- `override` 用 FFF 接管 `find` 和 `grep`，可选的多模式工具名为 `multi_grep`，同时启用 `@` 补全

Startup mode precedence:
1. `--fff-mode <mode>` CLI flag
2. `PI_FFF_MODE=<mode>` environment variable
3. `mode` in the global config file
4. default (`tools-and-ui`)

When a session resumes, its most recent `/fff-mode` selection takes precedence over the startup resolution above. Switching to or from `override` takes effect after `/reload`, when the tools are registered again.

## Configuration

For persistent global configuration, create `pi-fff.json` in pi's agent directory (`~/.pi/agent/pi-fff.json` by default; `PI_CODING_AGENT_DIR` is respected):

```json
{
  "$schema": "https://raw.githubusercontent.com/dmtrKovalenko/fff/main/packages/pi-fff/pi-fff.schema.json",
  "mode": "override",
  "frecencyDbPath": "/path/to/frecency",
  "historyDbPath": "/path/to/history",
  "enableFsRootScanning": false,
  "enableHomeDirScanning": true,
  "warnOnHomeDirScan": true,
  "followSymlinks": true
}
```

All fields are optional:

| Field | Type | Default |
|---|---|---|
| `$schema` | non-empty string | none |
| `mode` | `tools-and-ui`, `tools-only`, or `override` | `tools-and-ui` |
| `frecencyDbPath` | non-empty string | See [Data](#data) |
| `historyDbPath` | non-empty string | See [Data](#data) |
| `enableFsRootScanning` | boolean | `false` |
| `enableHomeDirScanning` | boolean | `true` |
| `warnOnHomeDirScan` | boolean | `true` |
| `followSymlinks` | boolean | `true` |

Starting a session in a directory the config opts out of indexing (`$HOME` with `enableHomeDirScanning: false`, `/` with `enableFsRootScanning: false`) disables FFF workspace search for that session: the extension reports it once as a warning and keeps the `grep_ff`/`find_ff` names even in `override` mode, so pi's built-in `grep`/`find` stay reachable.

CLI flags take precedence over environment variables, which take precedence over this file. A missing file is ignored. Malformed JSON, unknown fields, and invalid values stop the extension from loading and report the file path and error. `/fff-mode` changes the current session; it does not edit this file.

The file is global only. Project-level config cannot safely control tool names because pi decides which tools an extension registers before project configuration can be trusted.

## Flags

- `--fff-mode <mode>` — set mode (see above)
- `--fff-frecency-db <path>` — path to frecency database (also: `FFF_FRECENCY_DB` env). Optional; see [Data](#data) for the default.
- `--fff-history-db <path>` — path to query history database (also: `FFF_HISTORY_DB` env). Optional; see [Data](#data) for the default.
- `--fff-enable-root-scan` — allow indexing when launched from `/` (also: `FFF_ENABLE_ROOT_SCAN=1` env). FFF refuses to init at the filesystem root by default.
- `--fff-enable-home-scan` — index the home directory when launched from `$HOME` (also: `FFF_ENABLE_HOME_SCAN` env). Enabled by default. Disable with `--fff-enable-home-scan=false` or `FFF_ENABLE_HOME_SCAN=0` if your `$HOME` contains huge trees (toolchains, kernel sources, build outputs) that make the background index run for a long time. When launched from `$HOME` with this enabled, pi shows a warning that the whole home tree is being indexed.
- `--fff-warn-home-scan` — show the warning notification when `$HOME` is indexed (also: `FFF_WARN_HOME_SCAN` env). Enabled by default. Disable with `--fff-warn-home-scan=false`, `FFF_WARN_HOME_SCAN=0`, or `"warnOnHomeDirScan": false` in `pi-fff.json`. Indexing and the footer status are unaffected.
- `--fff-follow-symlinks` — index through directory symlinks (also: `FFF_FOLLOW_SYMLINKS` env, or `"followSymlinks"` in `pi-fff.json`). Enabled by default: trees that reach their real files through links — a git worktree whose `docs/` links back to the main checkout, or a stowed dotfiles layout — would otherwise be missing from `@`-mentions and from find/grep with no visible sign. Disable with `--fff-follow-symlinks=false` or `FFF_FOLLOW_SYMLINKS=0` to keep the walk inside the real tree, which is worth doing when a linked target pulls in a large tree outside the workspace. Symlink cycles are detected and broken by the walker.

## Data

FFF uses two LMDB databases:
- frecency database - file access frequency/recency, used to rank results
- history database - query-to-file selection history

Each path is resolved independently, in this order:

1. CLI flag — `--fff-frecency-db` / `--fff-history-db`
2. Env var — `FFF_FRECENCY_DB` / `FFF_HISTORY_DB`
3. Global config — `frecencyDbPath` / `historyDbPath`
4. An existing [fff.nvim](https://github.com/dmtrKovalenko/fff.nvim) database, so pi reuses the frecency you built up in your editor:
   - frecency: `$XDG_CACHE_HOME/nvim/fff_nvim`
   - history: `$XDG_DATA_HOME/nvim/fff_queries`
   - `XDG_CACHE_HOME` defaults to `~/.cache` and `XDG_DATA_HOME` to `~/.local/share`; on Windows both fall back under `%LOCALAPPDATA%\nvim-data`. Only directories count — a plain file at those paths is ignored.
5. pi-local directory, created on demand — `$PI_CODING_AGENT_DIR/fff/{frecency,history}`, defaulting to `~/.pi/agent/fff/{frecency,history}`

The extension only reads these databases; it never records the agent's own searches into your Neovim history. If a database cannot be opened, the finder starts without persistence and pi shows a warning instead of failing.

No project files are uploaded anywhere by this extension. It runs locally and only uses the configured LLM through pi itself.

## 联测 hashline 与 Codemode

在 `packages/pi-fff` 目录中运行以下命令。最后一个参数是可选的凭据扩展入口。设置 `PI_FFF_TEST_SDK_PATH` 可指定宿主 SDK 的绝对入口路径，默认使用本地依赖。

```bash
node test/hashline-integration.mjs ../../../pi-hashline-edit-pro/index.ts ../../../pi-secret-vault/src/index.ts
```

脚本使用临时工作区和独立会话，在 Codemode 中将 `find_ff` 返回的路径交给 `read` 和 `grep_ff`，再直接用锚点替换、插入、移动和修改外部目录中的同名文件，同时检查原有 `grep`、`find` 是否可用。联测不调用模型。
## Security

- No shell execution
- No network calls in the extension code
- No telemetry
- No credential handling beyond whatever pi and your configured model provider already do
- Search state is stored locally under `~/.pi/agent/fff/`
