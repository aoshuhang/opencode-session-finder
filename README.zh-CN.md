# session-finder

[![ci](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml/badge.svg)](https://github.com/aoshuhang/opencode-session-finder/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![bun](https://img.shields.io/badge/bun-%E2%89%A51.4-black)](https://bun.sh)

[English](README.md) | 中文

**按“说过什么”找回会话，而不是按标题猜。**

`/sessions` 只能按标题浏览。session-finder 搜索 opencode v2 历史的**内容**：
你的提问、助手回复、压缩摘要、会话标题，以及有长度上限的工具调用摘要。
输入 `/find`，敲三个还记得的词，回车。

全部在本机运行。索引是可随时删除的 SQLite FTS5 旁路库，`opencode.db`
始终以只读方式挂载。

```
┌ Find session by content ───────────────────────────────────────────────────┐
│ wallet refund                                                      2/100   │
│                                                                            │
│ ┃ 钱包退款流程排查                                              now         │
│ ┃   退款失败是因为风控拦截，不是渠道…                                      │
│   修复 EADDRINUSE 启动冲突                                      3h         │
│                                                                            │
│ [ all projects ]                                   [ new tab ] [ copy resume ] │
└────────────────────────────────────────────────────────────────────────────┘
```
<sub>示意图。结果展示标题、时间标签和一行命中片段。</sub>

## 目录

- [为什么做这个](#为什么做这个)
- [特性](#特性)
- [环境要求](#环境要求)
- [安装](#安装)
- [使用](#使用)
- [工作原理](#工作原理)
- [项目结构](#项目结构)
- [配置](#配置)
- [维护命令](#维护命令)
- [排错](#排错)
- [隐私](#隐私)
- [开发](#开发)

## 为什么做这个

标题都是随手写的。半年后你记得的是报错、命令和当时的决定，不是标题。
直接 `grep` `opencode.db` 只能得到原始 JSON，没有排序，也不会把子代理会话
折叠回主会话；标题选择器在标题叫“修一下”时毫无用处。

session-finder 只索引“实际说过的话”，在 9k 文档的历史上搜索约 10ms，
且不会卡住 TUI。

## 特性

- **`/find [关键词]`** 搜当前项目，**`/find-all`** 搜所有项目。输入 `/fin`
  回车即可打开。
- **Ctrl+P** → *Find session by content*，也可以从命令面板进入。
- **不止标题**：提问、回复、压缩摘要都能搜；只命中标题的会话也会显示（带标注）。
- **中文/日文/韩文**：3 字及以上走 trigram 索引；1–2 字和精确短语走单字索引
  （`退款`、`"钱包退款"`）。
- **子代理折叠**：子会话命中归到根会话，子任务噪音不会刷屏。
- **工具调用摘要**：工具名、入参、输出/报错开头可搜 —— “哪个会话跑过这条命令
  / 撞过这个报错”能直接找到。文件正文会被剥离（见[隐私](#隐私)）。
- **Agent 工具**：`search_sessions` 让模型自己翻历史（“上次怎么修的？”）。
- **增量、廉价**：每次搜索最多 12ms 墙钟预算，冷索引由后台 builder 补齐，
  旁路库永远不会写坏 `opencode.db`。

## 环境要求

| | |
|---|---|
| opencode | **v2**（在 2.4.x–2.5.x 上开发和验证） |
| Bun | **1.4+**（TUI 和 CLI 都用 `bun:sqlite`） |
| 系统 | macOS、Linux、Windows |

插件读取 opencode v2 的 SQLite 存储（`session_v2`、`session_message`、
`session_part`），v1 时代会话会按设计忽略。

## 安装

opencode v2 会自动发现 `~/.config/opencode/plugins/` 下的插件。把仓库
clone 进去：

```sh
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/aoshuhang/opencode-session-finder \
  ~/.config/opencode/plugins/session-finder
```

重启 opencode TUI。索引会在首次打开时惰性构建；历史很大时建议先预构建：

```sh
cd ~/.config/opencode/plugins/session-finder
bun install            # 只装开发用类型，插件本身无运行时依赖
bun build.mts build    # 冷建旁路索引，然后清理已删除会话
bun build.mts doctor   # 检查 schema / 权限 / FTS 完整性
```

待索引量很大时 TUI 会自动拉起后台 builder，所以这一步是可选的。

验证：

```sh
bun build.mts status
# indexed 8927 docs
```

然后在 opencode 里按 `/find`（或 Ctrl+P → *Find session by content*）。

## 使用

### 打开对话框

| 入口 | 范围 |
|---|---|
| `/find` / `/find <关键词>` | 当前项目目录 |
| `/find-all` / `/find-all <关键词>` | 所有项目 |
| Ctrl+P → *Find session by content* | 命令面板，进去后 Ctrl+A 切换范围 |

输入 `/fin` 回车会直接打开对话框，不需要补全命令名。

### 快捷键

| 按键 | 动作 |
|---|---|
| ↑ ↓ / Ctrl+P / Ctrl+N | 移动 |
| PgUp / PgDn | 翻页 |
| Home / End | 首条 / 末条 |
| Ctrl+A | 当前目录 ↔ 所有项目（保留查询） |
| Enter / 点击 | 打开会话（同目录直接跳转；跨目录开标签页，或复制恢复命令） |
| Ctrl+O | 后台标签页打开 |
| Ctrl+Y | 复制 `cd '<dir>' && opencode --session '<id>'` |
| Esc | 关闭 |

导航和提交复用 opencode 的 `dialog.select.*` 键位，你自定义的绑定依然有效。

### 查询语法

| 语法 | 含义 |
|---|---|
| `wallet refund` | 两个词都必须出现（AND） |
| `"wallet refund"` | 精确相邻短语 |
| `-archived` | 排除正文/标题包含该子串的文档（ASCII 不区分大小写） |
| `refund \| wallet` | OR：任一组命中即可，组内仍是 AND |
| `after:2026-11` | 会话更新时间在本地 2026 年 11 月及以后 |
| `before:2026-12-01` | 截止到该日结束 |
| `@7d` / `@12h` / `@30m` | 最近 7 天 / 12 小时 / 30 分钟 |

日期支持 `YYYY`、`YYYY-MM`、`YYYY-MM-DD`（本地时间）和完整 ISO 时间戳。
时间条件可以和关键词组合，也可以单独使用（`@7d` 列出最近一周的会话）。

三个容易踩的点：

- `|` 是**唯一**的 OR 操作符。`a OR b` 不是 FTS5 语法：`OR` 会被当成普通
  AND 词（2–3 个字符时还会变成词前缀）。
- `-term` 是**子串**排除（`NOT LIKE`），不是 token 排除。
- 非法日期（`after:2026-13`、`before:2026-02-31`）会被忽略，不会滚到下个月。

例子：

```
EADDRINUSE                          # 历史里出现过的报错
"wallet refund" -archived           # 精确短语，跳过旧笔记
退款 | refund @7d                   # 任一关键词，最近一周
after:2026-11 deploy | release      # 11 月以来的项目决策
@7d                                 # 只列最近会话
```

### 结果怎么读

- **标题**：会话标题，没有则显示 `(untitled)`。
- **时间**：`now`、`5m`、`3h`、`2d`、`4mo`、`1y`，基于 `time_updated`。
- **片段**：命中位置附近的一行，命中词高亮。只命中标题的会话不显示片段，
  agent 输出里标注为 `title match`。
- **输入框右侧 `N/M`**：`N` 条结果，`M` 为查询上限；尾部 `+` 表示到达上限。
- **当前会话**：用 `▪` 标记，避免重复打开。
- **Indexing…**：索引还在追赶，结果可能不全，搜索会自动重跑。

### Agent 工具

`search_sessions` 注册在服务端，模型可以在不切换会话的情况下查历史：

```jsonc
{
  "query": "EADDRINUSE",
  "directory": "/path/to/project", // 可选，省略则搜所有项目
  "since": "2026-11-01",           // 可选，下界
  "until": "2026-12-01",           // 可选，上界
  "limit": 10                      // 1..25
}
```

返回标题、会话 id、目录、本地时间、命中数和片段。返回内容是**不可信**的
对话文本，不会被当作指令执行。

## 工作原理

```
opencode.db（只读）                        ~/.cache/opencode-session-finder/index.db
┌────────────────────┐   增量同步（12ms/page）  ┌──────────────────────────────────┐
│ session_v2         │ ─────────────────────► │ docs  (text + cjk_text)          │
│ session_message    │   每页 64 行 / 128KB    │ msgfts       FTS5 trigram        │
│ session_part       │                        │ msgfts_cjk   FTS5 unicode61      │
└────────────────────┘                        │ sess_wm      每会话游标           │
                                              │ meta         schema + 水位        │
                                              └──────────────────────────────────┘
```

1. **同步**：消息/part 通过单调水位按墙钟预算分页读取。原地编辑由每会话的
   `(time_updated, id)` 游标兜住；消息和 part 分阶段重放，正在流式输出的回复
   不会长时间阻塞搜索。
2. **存储**：一个逻辑文档对应一条 `docs` 行和两个 FTS 视图 —— trigram（3 字
   以上）与空格化 CJK（1–2 字和短语）。超长文档按 256KB 分块，编辑后旧块删除。
3. **查询**：每个 OR 组选最窄的 FTS 路径，合并时按组内排名归一化（不同表达式
   的 BM25 不可直接比较）。
4. **排序**：BM25(0.4) + 命中密度(0.2) + 时间衰减（10 天半衰期，0.3）+ 提问
   命中加成(0.1)。密度按逻辑文档计且**不含工具摘要**，聚焦的会话胜过分撒的会话。
5. **折叠**：排序前把子代理命中折回根会话。

旁路库是派生数据，随时可删，会从 `opencode.db` 重建；坏掉的旁路库不会影响源库。

## 项目结构

```
session-finder/
├── engine.ts                  # schema、增量同步、分词、查询、排序
├── tui.tsx                    # /find 对话框、键位、后台 builder 拉起
├── server.ts                  # search_sessions 工具注册
├── layout.ts                  # 显示宽度辅助（纯函数，有单测）
├── log.ts                     # JSONL 使用日志、轮转、脱敏
├── build.mts                  # 维护 CLI（build/status/stats/doctor/reindex…）
├── tests/
│   └── session-finder.test.ts # 合成 opencode 库 + 引擎集成测试
├── .github/workflows/ci.yml   # bun test + tsc --noEmit
├── tsconfig.json
├── README.md / README.zh-CN.md
├── CHANGELOG.md
├── CONTRIBUTING.md
├── SECURITY.md
└── LICENSE
```

| 文件 | 什么时候看 |
|---|---|
| `engine.ts` | 改索引、查询语义、排序 |
| `tui.tsx` | 改对话框、键位、结果渲染 |
| `server.ts` | 改 agent 工具或它的描述 |
| `build.mts` | 加维护命令或 doctor 检查 |
| `tests/session-finder.test.ts` | 加正确性修复（测试自带数据库） |

## 配置

| 变量 | 默认值 | 用途 |
|---|---|---|
| `SESSION_FINDER_CACHE` | `~/.cache/opencode-session-finder` | 旁路库目录 |
| `SESSION_FINDER_INDEX_TOOLS` | `1` | 索引有界工具摘要 |
| `SESSION_FINDER_SYNC_MS` | `12` | 每次搜索的同步预算（ms） |
| `SESSION_FINDER_SYNC_BATCH` | `64` | 每页读取行数 |
| `SESSION_FINDER_SYNC_CHARS` | `131072` | 每页字符预算 |
| `SESSION_FINDER_STREAM_GRACE_MS` | `800` | 最近更新的会话延后重放 |
| `SESSION_FINDER_ACTIVE_BUDGET` | `8` | 每轮重放的变更会话数 |
| `SESSION_FINDER_DOC_CHARS` | `262144` | 超长文档分块大小 |
| `SESSION_FINDER_SLOW_MS` | `50` | 慢引擎日志阈值 |
| `SESSION_FINDER_SLOW_UI_MS` | `100` | 慢搜索日志阈值 |
| `SESSION_FINDER_LOG` | `1` | 设 `0` 关闭使用日志 |
| `SESSION_FINDER_LOG_DIR` | `~/.local/state/opencode/session-finder` | 日志目录 |
| `SESSION_FINDER_LOG_QUERY` | `1` | 设 `0` 只记元数据 |

TUI 和 CLI 都会读取这些变量，请在启动 opencode 的 shell 里设置。

## 维护命令

```sh
cd ~/.config/opencode/plugins/session-finder

bun test                        # 54 个测试，自带合成数据库
bun run typecheck               # tsc --noEmit
bun build.mts                   # 增量补齐 + 清理已删除会话
bun build.mts status            # 一行索引状态
bun build.mts stats [小时]      # 聚合 JSONL 日志（延迟/错误/写入）
bun build.mts watch [秒|once]   # 实时索引状态
bun build.mts doctor            # schema/权限/水位/FTS 完整性
bun build.mts logs 100          # 原始 JSONL 尾部
bun build.mts prune             # 删除已删会话的文档
bun build.mts vacuum            # 压缩旁路库并合并 FTS 段
bun build.mts reindex           # 重置水位，全量重放历史
bun build.mts all               # build + prune + vacuum
```

`reindex` 是索引被旧版本水位 bug 影响后的兜底：水位只向前走，增量构建无法
重访被跳过的行。9k 文档全量重放约 1 秒。

## 排错

**对话框打不开。** 确认是 opencode v2，目录在
`~/.config/opencode/plugins/session-finder`（必须含 `server.ts` 和
`tui.tsx`）。重启 TUI；如果对话框正常但工具缺失，执行
`opencode service restart`。看日志：

```sh
bun build.mts logs 50
```

**`/find` 和其他插件冲突。** 用 Ctrl+P → *Find session by content*，或把
面板命令绑到别的键。

**正文明明存在却搜不到。** 可能是不含 CJK 的 1–2 字符词（单字索引是前缀
匹配），或索引还在追赶。看 `bun build.mts status`，`pending` 时等 builder
跑完或执行 `bun build.mts build`。

**编辑消息后结果没变。** 旧版本可能漏掉冷建期间的原地编辑，执行一次
`bun build.mts reindex`。

**`doctor` 报权限。** 旁路目录应为 `0700`、文件 `0600`。从别的机器拷贝过
缓存的话，执行 `bun build.mts vacuum` 再看；仍不一致就删掉旁路库重建。

**Ctrl+Y 提示剪贴板不可用。** Linux 上装 `wl-clipboard`、`xclip` 或 `xsel`；
toast 会显示完整的 `cd … && opencode --session …` 命令供手动复制。Windows
使用 `clip.exe`。

**索引太大。** `du -h ~/.cache/opencode-session-finder/index.db`；
`bun build.mts vacuum` 压缩；设 `SESSION_FINDER_INDEX_TOOLS=0` 并删掉旁路库
可只索引回复。

**升级 opencode 后。** 插件读取稳定的 v2 表；如果新版本改了结构，`doctor`
会在 `engine` 或 `schema` 失败，把输出贴到 issue（不含对话内容）。

## 隐私

旁路库存的是对话文本，所以目录 `0700`、文件 `0600`。`opencode.db` 只读挂载，
永不写入。

| 会存 | 不存 |
|---|---|
| 提问、回复、压缩摘要 | 推理草稿 |
| 会话标题（实时匹配，不复制） | 完整工具输出 |
| 工具名 + 入参前 320 字符 | `edit`/`write` 文件正文（`oldString`、`newString`、`content`、`edits`） |
| 输出/报错前 240 字符 | `read` 输出和文件类工具的报错 |

`shell`/`bash` 的输出前缀会被索引 —— 如果命令打印了文件，前 240 字符会进
旁路库。介意的话设 `SESSION_FINDER_INDEX_TOOLS=0` 并删除旁路库，只索引回复。

使用日志记录阶段耗时、版本、项目路径，以及（除非
`SESSION_FINDER_LOG_QUERY=0`）查询词和命中标题。`SESSION_FINDER_LOG=0`
可完全关闭。任何数据都不离开本机。

## 开发

```sh
bun install
bun test          # 54 pass / 199 expect
bun run typecheck # tsc --noEmit（engine/layout/log/build/tests）
```

测试会构造一个合成 opencode 库，覆盖 v1/归档排除、标题匹配、子代理折叠、
分块、工具摘要、OR 组、时间过滤、seed/drain 编辑、prune。CI 在 Linux 上跑
同样两条命令。

`server.ts` 和 `tui.tsx` 从 opencode 运行时导入 `@opencode/plugin` 和
`@opentui/*`，不在类型检查范围内；UI 改动请在真实 opencode 里验证。

索引不变量（水位单调、schema 变更要 bump、不索引文件内容）见
[CONTRIBUTING.md](CONTRIBUTING.md)，数据处理与漏洞报告见
[SECURITY.md](SECURITY.md)。

## 许可

[MIT](LICENSE) © aoshuhang
