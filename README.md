# poe-trade-mcp — 流放之路国服网页市集的本地 MCP（PoE1 + PoE2）

把 `poe.game.qq.com` 网页市集的「查询 / 搜索」做成一个本地 MCP 服务，注册进 DSH 后
**任何 session 都能直接用**，不用每次重新摸索接口、字段和筛选规则。**同时覆盖 PoE1 与 PoE2**，
一套工具、一个 `game` 参数切换。

- 端点：`https://poe.game.qq.com`（PoE1 `/api/trade/...`，PoE2 `/api/trade2/...`）
- 凭证：浏览器里的 `POESESSID`（登录后从 Cookie 复制，几周有效）——两个游戏共用同一个 cookie
- 传输：MCP stdio（由 `@deepseek-ai/dsh-mcp-client` 拉起）
- 工具名：`mcp__poe_trade__*`

## 为什么需要它

网页市集有两个门槛，每次新会话都要重新踩一遍：

1. **必须带 `POESESSID`**，否则 `POST /api/trade/search/<联赛>` 直接 401 `{"code":8,"message":"Unauthorized"}`，
   而匿名请求还会拿到一个**新的匿名 POESESSID**（这是"匿名"的常态，不是你的 cookie 失效了）。
2. **筛选字段是另一套 schema**：PoE1 有 12 个过滤组、PoE2 只有 7 个且**归属不同**（`ilvl` 在 `type_filters`、
   武器/护甲合并成 `equipment_filters`、没有 `links`）；
   词缀还得用 `/api/trade/data/stats` 里的 `stat id`（中文模板），不能拿中文原文直接搜。

这个 MCP 把两者都固化下来了：凭证自动读取，**每个游戏各一份**目录（leagues/stats/items/static/filters）
本地缓存并建索引，字段定义通过 `reference` 工具随时可查。

## 两个 MCP

| MCP | 条目 | 工具 | 职责 |
| --- | --- | --- | --- |
| 市集 | `mcp-poe-trade` | `mcp__poe_trade__*`（7 个） | 按条件搜市集、取挂单、字段字典 |
| 估价 | `mcp-poe-appraisal` | `mcp__poe_appraisal__*`（4 个） | 拿自己的一件物品/一叠通货，问"值多少" |

两者独立进程、独立工具面，共用同一份 `src/http.mjs`（凭证 + 限流）和 `src/catalog.mjs`（词缀目录）。

`C:\Users\Brian\.dsh\profiles\web\cordis.patch.yml` 里的两条：

```yaml
- insert:
    - id: mcp-poe-trade
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: poe_trade
        transport: stdio
        command: 'C:\Program Files\nodejs\node.exe'
        args: ['E:\worksrc\poe-trade-mcp\src\index.mjs']
        cwd: 'E:\worksrc\poe-trade-mcp'
        failOnStartupError: true
        toolCallTimeoutMs: 180000
- insert:
    - id: mcp-poe-appraisal
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: poe_appraisal
        transport: stdio
        command: 'C:\Program Files\nodejs\node.exe'
        args: ['E:\worksrc\poe-trade-mcp\appraisal\index.mjs']
        cwd: 'E:\worksrc\poe-trade-mcp'
        toolCallTimeoutMs: 300000   # 首次为该 base 建池 ≈40 秒
```

要挂到别的 profile（例如 `dsh-tui`），把同一段贴进那个 profile 的 `cordis.patch.yml` 即可。

## 给非 DSH 的 agent / 客户端

这是一个标准 MCP stdio 服务器，不依赖 DSH。任何能拉起子进程的 MCP 客户端（Claude Code / Codex / Cursor /
Cline / VS Code …）或自己实现 JSON-RPC 的框架都能用：

- 启动契约、各客户端配置片段、裸 JSON-RPC 帧、工具契约、给 agent 的规则与提示块：
  **[AGENT-GUIDE.md](E:/worksrc/poe-trade-mcp/AGENT-GUIDE.md)**
- 机器可读的工具清单与 JSON Schema：[docs/tools.json](E:/worksrc/poe-trade-mcp/docs/tools.json)
  （`node tools/dump-schema.mjs` 重新生成）
- 自检：`node src/index.mjs --selftest`，加 `--verify` 会真打一次接口

## 工具

| 工具 | 作用 |
| --- | --- |
| `mcp__poe_trade__search` | 搜索（支持 URL / 原始 query / 简写三种入参），返回带价格、卖家、仓库页的紧凑列表 |
| `mcp__poe_trade__fetch` | 按结果 id 取挂单（≤10 条），刷新价格或读完整词缀 |
| `mcp__poe_trade__find_stat` | 中文词缀 → `stat id`（模糊搜索，带 explicit/pseudo/implicit 分组） |
| `mcp__poe_trade__find_item` | 基底名 / 分类 id 查询 |
| `mcp__poe_trade__trade_url` | 市集链接 ↔ query JSON 互转（看懂别人贴的链接，自动识别 poe1/poe2） |
| `mcp__poe_trade__reference` | 字段定义：filters 全量枚举（可用 `{group, search}` 收窄）、categories、stat 分组、query DSL、`games` 差异表 |
| `mcp__poe_trade__status` | 赛季列表、目录新鲜度、限流额度、凭证有效性；`action:"refresh-catalog"` 重建目录 |

除 `reference` 的 `games` 话题外，**每个工具都接受 `game: "poe1" | "poe2"`**（默认 `poe1`）。
`search`/`trade_url` 拿到 PoE2 链接时会自动切到 poe2，不用手动传。

> `reference({topic:"filters"})` 一次返回该游戏全部过滤组，体积较大；
> 查单个组用 `{topic:"filters", group:"trade_filters"}`，按关键字找 filter 用 `{topic:"filters", search:"ilvl"}`。

### 例子

```jsonc
// 1) 搜装备：稀有宝饰细剑，生命≥80，一口价≤30混沌
{ "type": "宝饰细剑", "rarity": "rare",
  "stats": [{ "text": "最大生命", "min": 80 }],
  "price": { "max": 30, "currency": "chaos" } }

// 2) 看懂别人贴的链接
{ "action": "decode", "url": "https://poe.game.qq.com/trade/search/S31%E8%B5%9B%E5%AD%A3/H4sI..." }

// 3) 估价不在这里：见 appraisal/（独立工具，用 poe1cn 快照的结构化物品 + 挂单池邻居匹配）

// 4) 同一个工具查 PoE2：加 game 即可（赛季/基底/词缀都会换成 PoE2 那份）
{ "game": "poe2", "type": "皮革背心", "rarity": "rare",
  "stats": [{ "text": "生命上限", "min": 60 }],
  "price": { "max": 5, "currency": "exalted" } }
```

`search` 的简写字段：`name` `type` `term` `category` `rarity` `status` `stats[]`
`statGroups` `filters` `price{min,max,currency}` `ilvl` `quality` `gemLevel` `links` `sockets`
`corrupted` `identified` `fractured` `indexed` `account` `sort` `limit`(1–40) `includeMods` `showQuery`。

## 估价（独立 MCP，不在市集 MCP 里）

`price_check` 已从市集 MCP 移除。它回答的是"这件值多少"，不是"按条件搜市集"，而且正确做法不是把全部词缀塞进筛选。

估价现在是一个**独立的 MCP**：`mcp__poe_appraisal__{list_items, appraise, currency_prices, status}`，输入是你自己物品的 `itemKey`
（来自本地 poe1cn 快照，不是粘贴文本）。

核心做法：**价格 = 有深度的最低价**，不是中位数。

1. 同 base 按价格分档拉挂单池（8 档 × 10 条 ≈ 16 请求）；
2. 把物品的词缀按市场价值排序，**逐条加进筛选，直到可比挂单跌破深度 K（默认 3）** —— 停下的前一组就是"有效词缀"；
   传奇的 roll、星团的洞数按"变体值"单独分组；
3. 在该组内按货币分桶，取**最低的密集价位**作为估价；
4. 最低 1–2 条若远低于密集档 → 标为"捡漏"；组内只有 1–2 条 → 标为"极稀缺，只报挂单"。

**通货**（精华/棱镜/溶液等）不在网页市集里，走 `poecurrency.top`（`version=1` 才是 PoE1），
单位 `c/d` 归一到混沌石，`currency_prices` 可批量查，`appraise` 会自动识别通货物品并按"单价 × 堆叠"算总价。

细节与实测见 [appraisal/README.md](E:/worksrc/poe-trade-mcp/appraisal/README.md)。

## PoE1 / PoE2 差异（实测）

| 项 | PoE1 | PoE2 |
| --- | --- | --- |
| API 根 | `/api/trade/...` | `/api/trade2/...`（路径含 `poe2`） |
| 网页路径 | `/trade/search/<league>/<code>` | `/trade2/search/poe2/<league>/<code>` |
| 当前赛季示例 | `S31赛季` | `周年庆巅峰挑战` |
| 过滤组 | 12 | 7 |
| `ilvl` / `quality` | `misc_filters` | **`type_filters`** |
| 武器/护甲/插槽 | `weapon_filters` / `armour_filters` / `socket_filters` | 合并为 **`equipment_filters`**（含 `rune_sockets`、`spirit`） |
| 连结 `links` | `socket_filters.links` | **没有**（插符文，不连线） |
| 价格主货币 | 混沌石 `chaos` | 崇高石 `exalted` |
| 词缀目录 | ≈18k（explicit 7.6k） | ≈7.9k（explicit 3k，另有 `rune` / `desecrated` / `skill` 组） |
| bulk exchange API | 无（404） | 无（404） |

查询 JSON 结构两边**完全一致**，简写也一致；换游戏通常只改 `game`，再用
`reference({topic:"filters", game:"poe2"})` 查对方的枚举。
PoE2 的词缀模板不带前导 `+`（`# 生命上限`），解析时已统一抹掉符号，中文物品文本可直接贴。

## 国服与国际服的差异（实测，别照抄 pathofexile.com 的玩法）

| 项 | 国服 | 说明 |
| --- | --- | --- |
| `status.option` | **只支持 `securable` / `any`** | `online` 在两个游戏都**静默返回 0 条**；`search` 会自动改写成 `securable` 并给出 note |
| 通货兑换（bulk exchange） | **没有** | PoE1 `/api/trade/exchange`、PoE2 `/api/trade2/exchange/*` 全部 404；`search` 返回的价格按币种原样给出，不做换算 |
| 目录端点 | 与国际服同路径 | `/api/trade/data/*`、`/api/trade2/data/*` 免登录；PoE1 stats ≈2.8 MB，PoE2 ≈0.75 MB |
| 限流 | `X-Rate-Limit-Account: 3:5:60`，`-Ip: 8:10:60,15:60:120,…` | 账户级 **3 请求 / 5 秒**，**两个游戏共用这一份额度**；本服务留 1 个余量并跨进程排队 |

## 凭证

默认按顺序读取，命中即用：

1. `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe1_cn\session.txt`（现有文件，`POESESSID=<32 hex>`）
2. `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\cookie.txt`
3. 环境变量 `POE_TRADE_SESSION_FILE` / `POESESSID`

**过期了怎么办**：浏览器登录 <https://poe.game.qq.com/> → F12 → Application → Cookies → `poe.game.qq.com`
→ 复制 `POESESSID` 的值 → 覆盖 `session.txt` 里那一行。**不要重启 MCP**：每次请求都会按文件 mtime 重新读。

用 `mcp__poe_trade__status` 加 `{"action":"verify"}` 可以直接验一次（会消耗 1 个限流额度）。

## 目录缓存

- 位置：`cache/catalog/poe1/*.json`、`cache/catalog/poe2/*.json`（带 `fetchedAt` 封装），默认 24 小时过期后自动刷新。
- 冷启动避免重新下载：`node tools/seed.mjs [源目录] [game]` 可从已有的
  `_bdanalysis/poe1_cn/data/probe/trade-catalog/` 复制 PoE1 那份。
- 游戏版本更新后：`mcp__poe_trade__status {"action":"refresh-catalog","game":"poe2"}` 或删掉对应目录。

## 自测

```powershell
cd E:\worksrc\poe-trade-mcp
node src/index.mjs --selftest          # 两个游戏的目录 + 赛季 + 凭证（离线）
node src/index.mjs --selftest --verify # 再对默认游戏打一次真实接口
node test/unit.mjs        # 离线：URL 编解码、物品解析、词缀归一化、query 构造、双游戏过滤映射
node test/mcp-smoke.mjs   # 端到端：拉起服务，PoE1 + PoE2 各跑一遍 search / fetch（会打真实接口）
node test/eof.mjs         # 客户端断开（stdin EOF）后服务会自行退出，不留孤儿进程
node test/raw-protocol.mjs # 不依赖 SDK，裸 JSON-RPC 调通
```

## 结构

```
src/index.mjs      MCP 入口（stdio）+ --selftest/--version
src/tools.mjs      8 个工具的定义与实现（每个都接受 game 参数）
src/config.mjs     端点/过滤组/凭证路径；两个游戏的 profile
src/query.mjs      query 构造/校验（按 game 落过滤组）、URL code 的 gzip+base64 编解码
src/http.mjs       凭证、动态限流（跨进程锁、两游戏共享）、重试、响应缓存
src/catalog.mjs    每个游戏一份目录：下载/缓存/索引
src/stats.mjs      中文词缀 → stat id（精确 + 模糊）
src/listings.mjs   挂单压缩、价格汇总
appraisal/         物品估价（独立 CLI，见 appraisal/README.md）
```

## 坑位备忘

- 市集 code 是 **gzip** 后的 base64url（`H4sI…`），不是 zlib（`eJ…`）；两种都解，写回用 gzip。
- `search` 返回的 `result` 只是 **id 列表**，价格/词缀要再 `fetch/<ids>?query=<id>`；`fetch` 一次最多 10 个。
- 词缀过滤是**同时满足**（`stats[0].type="and"`）；想"任意一条"用 `"or"`，想"至少 N 条"用 `"count"` + `value.min`。
- 基底名写错会得到 `{"error":{"code":2,"message":"Unknown item base type"}}`；用 `find_item` 确认真名。
- 价格是卖家挂的**一口价**，`securable` 会过滤掉"议价"挂单，所以稀有物品可能查不到价。
- 两个游戏**共用**同一个账户限流额度；同时跑 PoE1 + PoE2 搜索会被同一个闸排队。
- `cache/.rate-limit.lock` 是跨进程锁；Windows 偶发 `EPERM` 会自动降级为"不共享预算"继续执行，不会让请求失败。
