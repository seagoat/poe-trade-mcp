# 给非 DSH 的 agent / MCP 客户端的接入说明

这份文档面向**不经过 DSH** 的调用方：其他 MCP 客户端（Claude Code / Codex / Cursor / Cline / VS Code …），
或者自己实现协议、甚至只会"起进程 + 读写管道"的 agent 框架。

结论先说：`poe-trade-mcp` 是一个**标准 MCP stdio 服务器**，不依赖 DSH、不监听端口、不需要守护进程。
谁有能力用 `node` 拉起一个子进程并说 MCP（或裸 JSON-RPC 2.0），谁就能用它。

---

## 1. 启动契约（所有客户端通用，这一节是权威）

| 项 | 值 |
| --- | --- |
| command | `C:\Program Files\nodejs\node.exe`（或 PATH 里的 `node`） |
| args | `["E:\\worksrc\\poe-trade-mcp\\src\\index.mjs"]` |
| cwd | 任意（可省略）——服务内部全部用绝对路径，实测在 `%TEMP%` 下启动正常 |
| env | **无需任何变量**；可选 `POE_TRADE_BASE_URL` / `POE_TRADE_LEAGUE` / `POE_TRADE_SESSION_FILE` / `POESESSID` |
| 传输 | stdio：**stdout 是 JSON-RPC（每行一个 JSON），stderr 是日志**，两者不能混 |
| capabilities | 只有 `tools`（**没有** resources / prompts / sampling） |
| 认证 | 无 MCP 层认证；市集凭证（POESESSID）由服务自己从文件读 |
| 生命周期 | stdin 关闭即退出（不留孤儿进程，已用 `test/eof.mjs` 验证） |

协议版本：客户端要 `2025-06-18` / `2025-11-25` / `2026-07-28` 都可以，服务按请求回同一个版本（实测 `2025-06-18`、`2025-11-25` 均正常）。
只有 `initialize` + `notifications/initialized` + `tools/list` + `tools/call` 四类消息，没有别的扩展。

> Windows 注意：JSON 里的路径要用双反斜杠 `E:\\worksrc\\...`；TOML 里同样。

---

## 2. 各客户端怎么填

下面按"配置文件"给片段。**格式会随客户端版本变化，以各自官方文档为准**；不变的是上面那组 command/args。

### 通用 `mcpServers` JSON（Claude Code / Claude Desktop / Cursor / Windsurf / Cline / Roo / Gemini CLI 都是这个形状）

```json
{
  "mcpServers": {
    "poe-trade": {
      "command": "node",
      "args": ["E:\\worksrc\\poe-trade-mcp\\src\\index.mjs"]
    }
  }
}
```

常见落点：

| 客户端 | 文件 |
| --- | --- |
| Claude Code | 项目根 `.mcp.json`，或 `claude mcp add poe-trade -- node "E:\worksrc\poe-trade-mcp\src\index.mjs"` |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` |
| Cursor | `%USERPROFILE%\.cursor\mcp.json` |
| Windsurf | `%USERPROFILE%\.codeium\windsurf\mcp_config.json` |
| Gemini CLI | `%USERPROFILE%\.gemini\settings.json` 的 `mcpServers` |

### Codex CLI（TOML）

```toml
[mcp_servers.poe_trade]
command = "node"
args = ["E:\\worksrc\\poe-trade-mcp\\src\\index.mjs"]
```

### VS Code（Copilot，`.vscode/mcp.json`）

```json
{
  "servers": {
    "poe-trade": {
      "type": "stdio",
      "command": "node",
      "args": ["E:\\worksrc\\poe-trade-mcp\\src\\index.mjs"]
    }
  }
}
```

### 超时设置（建议）

`price_check` 因为市集限流，单次可能要 **10–30 秒**。客户端默认工具超时 60s 通常够用；
如果你的客户端默认更短，把单次工具超时调到 **180s**。

---

## 3. 不是 MCP 客户端？用裸 JSON-RPC

只要能做到"起子进程 + 往 stdin 写行 + 从 stdout 读行"，就是这套帧（`test/raw-protocol.mjs` 已实测通过）：

```jsonc
// 1) 客户端 -> 服务
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-agent","version":"1.0"}}}
// 2) 服务 -> 客户端
{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"poe-trade-mcp","version":"0.1.0"}}}
// 3) 客户端 -> 服务（通知，无 id，无需响应）
{"jsonrpc":"2.0","method":"notifications/initialized"}
// 4) 取工具清单
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
// 5) 调工具
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"find_stat","arguments":{"text":"施法速度","limit":2}}}
```

约定：

- **一行一个 JSON**，不要 pretty-print，不要合并多行。
- `id` 自己递增，响应里的 `id` 与请求对应（服务可能乱序回）。
- 调不存在的工具返回 `{"error":{"code":-32602,...}}`，不是 HTTP 错误。
- 工具执行失败时**不是** JSON-RPC error，而是 `result.isError = true` + `result.content[0].text` 里写原因——两者都要判。

---

## 4. 工具契约

工具名（`tools/list` 实测）：`search`、`fetch`、`price_check`、`find_stat`、`find_item`、`trade_url`、`reference`、`status`。
可直接读 [docs/tools.json](E:/worksrc/poe-trade-mcp/docs/tools.json)（完整 JSON Schema，`node tools/dump-schema.mjs` 可重生成）。

| 工具 | 必填 | 关键可选 | 返回 | 典型耗时 |
| --- | --- | --- | --- | --- |
| `search` | 无（但至少要给一种查询） | `url` `query` `name` `type` `category` `rarity` `status` `stats[]` `filters` `price{min,max,currency}` `ilvl` `links` `corrupted` `limit` `includeMods` `showQuery` | `{total, returned, queryId, url, summary, listings[]}` | 2 请求 ≈ 3–6s |
| `fetch` | `ids`（≤10） | `queryId` `includeMods` | `{listings[]}`（含价格/卖家/词缀） | 1 请求 |
| `price_check` | `itemText` | `league` `minMatches` `maxListings` `sampleSize` | `{item, matchedStats, attempted[], queryTier, prices[], samples[]}` | 10–30s |
| `find_stat` | `text` | `type` `limit` | `{best, candidates[]}` | 0 请求（本地） |
| `find_item` | `text` | `group` `limit` | `{results[]}` | 0 请求（本地） |
| `trade_url` | `action` | `url`（decode）/`query`+`league`（encode） | `{league, code, url, summary, query}` | 0 请求 |
| `reference` | `topic` | `group` `search`（仅 filters） | 字段定义（filters/categories/stat-groups/query-dsl/item-groups/workflow） | 0 请求 |
| `status` | 无 | `action: show\|refresh-catalog\|verify` | 赛季/目录/限流/凭证 | 0–1 请求 |

**输出怎么取**：`result.content` 是数组，取所有 `type == "text"` 的 block 拼起来，**内容是一个 JSON 字符串**（个别工具返回 Markdown 文档，如 `reference(topic:"query-dsl")`）。

一句给 agent 的话：**`reference` 是你的字段字典，`find_stat` / `find_item` 是你的词表**——别凭记忆编 stat id 或基底名。

---

## 5. 三条标准流程

### A. 按条件找装备

```
find_item  {"text": "宝饰细剑"}                 -> 确认基底名与 category
find_stat  {"text": "最大生命"}                 -> explicit.stat_3299347043
search     {"type":"宝饰细剑","rarity":"rare",
            "stats":[{"id":"explicit.stat_3299347043","min":80}],
            "price":{"max":30,"currency":"chaos"},"limit":10}
```

### B. 给自己的装备估价

```
price_check {"itemText":"<游戏内 Ctrl+C 的整段文本>"}
```

返回里看 `prices[]`（按货币分组：`listings / min / median / max`）和 `samples[]`（真实挂单）。
`attempted[]` 告诉你它在哪一级匹配到的（精确词缀 → 主要词缀 → 仅基底 → 全部挂单）。

### C. 看懂别人贴的市集链接

```
trade_url {"action":"decode","url":"https://poe.game.qq.com/trade/search/S31.../H4sI..."}
```

拿到 `query` 后改条件，再 `search {"query": <改过的对象>}`；`search` 的返回自带 `url`，可以直接发回给人。

---

## 6. 必须遵守的约束（写进对方 agent 的规则里）

1. **限流是账户级的 3 请求 / 5 秒**。一次 `search` ≈ 2 个请求，`price_check` 最多 ~8 个。
   服务内部已串行排队（含跨进程锁），但**不要并发发起多个 `search`**，否则调用方会一直等锁。
2. **国服 `status:"online"` 无效**：会静默返回 0 条。用 `securable`（立即购买 / 一口价）或 `any`；服务会自动改写并给 `notes`。
3. **国服没有通货兑换接口**，拿不到官方汇率；`price_check` 按币种分开统计，**不要自己换算**成"混沌石等价"。
4. **价格是卖家的挂单一价**，`securable` 会过滤"议价"挂单，所以冷门物品可能查不到价——这是数据事实，不是故障。
5. **不要编 id**：`stats[].id` 必须来自 `find_stat`（18,165 条中文字缀模板），`type` 必须来自 `find_item`（6,355 个基底）。
   写错基底会得到 `{"error":{"code":2,"message":"Unknown item base type"}}`。
6. **词缀过滤是"同时满足"**：条件越多结果越少。想"任意一条"用 `statGroups:{or:[...]}`，"至少 N 条"用 `count` + `value.min`。

---

## 7. 排障

```powershell
node E:\worksrc\poe-trade-mcp\src\index.mjs --version
node E:\worksrc\poe-trade-mcp\src\index.mjs --selftest            # 配置/目录/凭证，离线
node E:\worksrc\poe-trade-mcp\src\index.mjs --selftest --verify   # 再打一次真实接口（消耗 1 个限流额度）
```

`--selftest` 输出 JSON，`ok:false` 时看 `error`；`--verify` 通过时是 `"verify": {"ok": true, "total": 10000}`。

| 现象 | 原因 | 处置 |
| --- | --- | --- |
| `HTTP 401 Unauthorized`，`result.isError` 或 error 文本提到 POESESSID | cookie 缺失/过期 | 浏览器登录 poe.game.qq.com → F12 → Cookies → 覆盖 `session.txt` 里那行（**不用重启**） |
| `HTTP 429` / 一直排队 | 撞限流 | 等 5–60s；别并发 |
| `code:2 Unknown item base type` | 基底名不对 | 先 `find_item` |
| `total: 0` 但参数看着正常 | 用了 `online`，或 `securable` 过滤掉了议价挂单 | 改 `status:"any"` 试 |
| 工具列表里没有这 8 个 | 客户端没连上 | 看客户端自己的 MCP 日志；先跑 `--selftest` |
| 客户端 60s 超时 | `price_check` 排队久 | 把工具超时调到 180s |

服务日志在 **stderr**（`[poe-trade-mcp] ...`），stdout 只有协议，不要往 stdout 打日志。

---

## 8. 可直接粘贴给另一个 agent 的提示块

```text
你可以使用一个本地 MCP 服务 poe_trade（流放之路1 国服网页市集）。
工具：search / fetch / price_check / find_stat / find_item / trade_url / reference / status。
规则：
- 查词缀先用 find_stat 拿 stat id，查基底先用 find_item，不要凭记忆编造。
- 国服 status 只能用 securable 或 any；online 会返回 0 条。
- 价格按货币分组，国服没有官方汇率，不要换算。
- 搜索是账户级限流 3 请求/5 秒，不要并发批量搜索；单次 price_check 可能 10–30 秒。
- 结果文本是 JSON 字符串，解析后再用；isError 为真时读 text 里的原因。
字段字典随时用 reference(topic) 查，不要猜。
```

---

## 9. 安全边界

- `POESESSID` **等价于账号登录态**，不要写进日志、不要提交到仓库、不要发给第三方。
- 服务只应本机使用（stdio，不监听端口）；不要包装成公网 HTTP 服务共享给别人。
- 服务对市集的写入操作为 **零**：只做 search/fetch 查询，不会挂单、改价、发消息。

---

## 10. 换一台机器部署（可选）

1. 复制整个 `E:\worksrc\poe-trade-mcp`（可排除 `cache/`、`node_modules/`）。
2. `npm install --omit=dev`（运行时只依赖 `@modelcontextprotocol/server@2.2.0`）。
3. 复制 `config.example.json` 为 `config.json`，把 `sessionFiles` 改成那台机器上的 cookie 文件路径。
4. 首次 `node src/index.mjs --selftest` 会下载目录（stats ≈2.8 MB），之后 24 小时自动刷新。
5. 在目标客户端里按第 2 节填 command/args（路径换成新机器上的）。
