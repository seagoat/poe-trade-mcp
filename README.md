# poe-trade-mcp — 流放之路 1 国服网页市集的本地 MCP

把 `poe.game.qq.com` 网页市集（trade）的「查询 / 搜索 / 询价」做成一个本地 MCP 服务，注册进 DSH 后
**任何 session 都能直接用**，不用每次重新摸索接口、字段和筛选规则。

- 端点：`https://poe.game.qq.com`
- 凭证：浏览器里的 `POESESSID`（登录后从 Cookie 复制，几周有效）
- 传输：MCP stdio（由 `@deepseek-ai/dsh-mcp-client` 拉起）
- 工具名：`mcp__poe_trade__*`

## 为什么需要它

网页市集有两个门槛，每次新会话都要重新踩一遍：

1. **必须带 `POESESSID`**，否则 `POST /api/trade/search/<联赛>` 直接 401 `{"code":8,"message":"Unauthorized"}`，
   而匿名请求还会拿到一个**新的匿名 POESESSID**（这是"匿名"的常态，不是你的 cookie 失效了）。
2. **筛选字段是另一套 schema**：`/api/trade/data/filters` 给出 12 个过滤组、上百个 filter id 和枚举值；
   词缀还得用 `/api/trade/data/stats` 里的 `stat id`（中文模板 `+# 最大生命`），不能拿中文原文直接搜。

这个 MCP 把两者都固化下来了：凭证自动读取，目录（leagues/stats/items/static/filters）本地缓存并建索引，
字段定义通过 `reference` 工具随时可查。

## 已注册到

`C:\Users\Brian\.dsh\profiles\web\cordis.patch.yml` 的 `mcp-poe-trade` 条目：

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
| `mcp__poe_trade__price_check` | **询价**：贴游戏内 `Ctrl+C` 的物品文本，自动匹配词缀→搜索→按货币汇总价格 |
| `mcp__poe_trade__find_stat` | 中文词缀 → `stat id`（模糊搜索，带 explicit/pseudo/implicit 分组） |
| `mcp__poe_trade__find_item` | 基底名 / 分类 id 查询 |
| `mcp__poe_trade__trade_url` | 市集链接 ↔ query JSON 互转（看懂别人贴的链接） |
| `mcp__poe_trade__reference` | 字段定义：filters 全量枚举（可用 `{group, search}` 收窄）、categories、stat 分组、query DSL、推荐流程 |
| `mcp__poe_trade__status` | 赛季列表、目录新鲜度、限流额度、凭证有效性；`action:"refresh-catalog"` 重建目录 |

> `reference({topic:"filters"})` 一次返回全部 12 个过滤组，体积较大；
> 查单个组用 `{topic:"filters", group:"trade_filters"}`，按关键字找 filter 用 `{topic:"filters", search:"ilvl"}`。

### 例子

```jsonc
// 1) 搜装备：稀有宝饰细剑，生命≥80，一口价≤30混沌
{ "type": "宝饰细剑", "rarity": "rare",
  "stats": [{ "text": "最大生命", "min": 80 }],
  "price": { "max": 30, "currency": "chaos" } }

// 2) 看懂别人贴的链接
{ "action": "decode", "url": "https://poe.game.qq.com/trade/search/S31%E8%B5%9B%E5%AD%A3/H4sI..." }

// 3) 询价：直接把物品文本塞进去
{ "itemText": "物品类别: 单手剑\n稀有度: 稀有\n毁灭之刺\n宝饰细剑\n--------\n物品等级: 83\n--------\n+80 最大生命\n--------\n已腐化" }
```

`search` 的简写字段：`name` `type` `term` `category` `rarity` `status` `stats[]`
`statGroups` `filters` `price{min,max,currency}` `ilvl` `quality` `gemLevel` `links` `sockets`
`corrupted` `identified` `fractured` `indexed` `account` `sort` `limit`(1–40) `includeMods` `showQuery`。

## 国服与「国际服」的差异（实测，别照抄 pathofexile.com 的玩法）

| 项 | 国服 | 说明 |
| --- | --- | --- |
| `status.option` | **只支持 `securable` / `any`** | `online` 会**静默返回 0 条**；`search` 会自动把 `online` 改写成 `securable` 并给出 note |
| 通货兑换（bulk exchange） | **没有** | 没有 `/api/trade/exchange`，所以拿不到官方汇率；`price_check` 按币种分别统计，不做换算 |
| 目录端点 | 与国际服同路径 | `/api/trade/data/{leagues,items,stats,static,filters}` 免登录，`stats` ≈2.8 MB / 18k 条 |
| 限流 | `X-Rate-Limit-Account: 3:5:60`，`-Ip: 8:10:60,15:60:120,…` | 账户级 **3 请求 / 5 秒**；本服务留 1 个余量并跨进程排队 |

## 凭证

默认按顺序读取，命中即用：

1. `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\poe1_cn\session.txt`（现有文件，`POESESSID=<32 hex>`）
2. `E:\worksrc\PathOfBuildingCommunity\_bdanalysis\cookie.txt`
3. 环境变量 `POE_TRADE_SESSION_FILE` / `POESESSID`

**过期了怎么办**：浏览器登录 <https://poe.game.qq.com/> → F12 → Application → Cookies → `poe.game.qq.com`
→ 复制 `POESESSID` 的值 → 覆盖 `session.txt` 里那一行。**不要重启 MCP**：每次请求都会按文件 mtime 重新读。

用 `mcp__poe_trade__status` 加 `{"action":"verify"}` 可以直接验一次（会消耗 1 个限流额度）。

## 目录缓存

- 位置：`cache/catalog/*.json`（带 `fetchedAt` 封装），默认 24 小时过期后自动刷新。
- 冷启动避免重新下载：`node tools/seed.mjs [源目录]` 可从已有的
  `_bdanalysis/poe1_cn/data/probe/trade-catalog/` 复制一份。
- 游戏版本更新后：`mcp__poe_trade__status {"action":"refresh-catalog"}` 或删掉 `cache/catalog`。

## 自测

```powershell
cd E:\worksrc\poe-trade-mcp
node test/unit.mjs        # 离线：URL 编解码、物品解析、词缀归一化、query 构造
node test/mcp-smoke.mjs   # 端到端：用与 DSH 相同的 MCP client 拉起服务并逐个调工具（会打真实接口）
node test/eof.mjs         # 客户端断开（stdin EOF）后服务会自行退出，不留孤儿进程
```

## 结构

```
src/index.mjs      MCP 入口（stdio）
src/tools.mjs      8 个工具的定义与实现
src/query.mjs      query 构造/校验、URL code 的 gzip+base64 编解码、摘要
src/http.mjs       凭证、动态限流（跨进程锁）、重试、响应缓存
src/catalog.mjs    目录下载/缓存/索引
src/stats.mjs      中文词缀 → stat id（精确 + 模糊）
src/item.mjs       游戏内物品文本解析（中英客户端）
src/listings.mjs   挂单压缩、价格汇总
src/price.mjs      询价降级链（精确→主要→仅基底→全部挂单）
```

## 坑位备忘

- 市集 code 是 **gzip** 后的 base64url（`H4sI…`），不是 zlib（`eJ…`）；两种都解，写回用 gzip。
- `search` 返回的 `result` 只是 **id 列表**，价格/词缀要再 `fetch/<ids>?query=<id>`；`fetch` 一次最多 10 个。
- 词缀过滤是**同时满足**（`stats[0].type="and"`）；想"任意一条"用 `"or"`，想"至少 N 条"用 `"count"` + `value.min`。
- 基底名写错会得到 `{"error":{"code":2,"message":"Unknown item base type"}}`；用 `find_item` 确认真名。
- 价格是卖家挂的**一口价**，`securable` 会过滤掉"议价"挂单，所以稀有物品可能查不到价。
