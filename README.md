# dsh-system-sweeper — 清道夫插件

按用户设计初衷与红线做体系运行时的本地巡检：清理垃圾、阻碍、跑偏、杂音，保持干净常新、稳定准确、安全健康。

## 红线（写进实现）
- **绝不删除**：清理只做同目录改名归档 `*.sweeper_archived_<YYYYMMDDHHMMSS>`，去掉后缀即可还原。
- **不改生产阈值、不自动下单、不双写、不抢前台、不弹窗**。
- 只归档「过期临时文件」（默认 mtime 早于 3 天的 `_tmp_*` / `*.tmp` / `_test_*_tmp_*.db` / `_ocr_cache_*`），正在用的新临时件不动。
- 跨会话/跨项目任务只报告不执行；疑似凭据只报文件名，不显示内容。

## 巡检项（`sweeper_scan`，只读）
| 项 | 级别 | 说明 |
|---|---|---|
| 串话风险 | P1 | 其他会话的未完成标红任务数量与短 id（本会话不得执行） |
| 疑似明文凭据 | P1 | workspace 内 .md/.txt/.log/.jsonl 文本匹配 `api_key/secret/token/password = ...`（不显示值） |
| 临时垃圾 | P2/P3 | 匹配临时文件总数与过期数、样本 |
| 停滞心跳 | P2 | 心跳文件超过 180 分钟未更新 |
| 任务无归属/受阻/重复 | P2 | 无 sessionId、paused 或失败≥2、同名任务组 |

每次巡检写：`~/.dsh/system-sweeper/reports/latest.md`、时间戳报告、`last.json`、`ledger.jsonl`。

## 工具
- `sweeper_handle`（v1.2.0 起）：按 finding 权限判定并处置（详见下文）。
- `sweeper_handle`（v1.2.0）：**单条处置按权限判定**。不带参数 → 返回「已解决 / 待确认 / 只报告」三分类台账（写 `reports/latest_handle.md`）；传 `finding_id`（或 `category`）→ `auto` 自动执行可逆修复并复验（过期临时文件改名归档→复扫→写读数与状态）；`confirm` 需 `confirm=true`；`report_only` 说明规则依据与最小动作不越权。
- `sweeper_fix`（v1.1.0）：执行「扫描→自动处置（过期临时文件改名归档）→复扫→写 latest_fix.md 与台账」的完整闭环，不等待人工操作；可逆项自动处理，不可安全自动处理的项在报告里写明原因与责任方。
- `sweeper_scan`：只读巡检，返回摘要 + 报告路径。
- `sweeper_clean`：默认 dry-run；`confirm=true` 才把过期临时文件改名归档（单次≤100）。
- `sweeper_status`：最近一次巡检摘要与配置。
- 周期：`intervalMin`（默认 30 分钟）自动闭环（`sweeper_fix`），报告落盘，不打扰用户（`timer.unref()`）。

## finding 结构（v1.2.0 机器可读）
`id / level / category / title / evidence / samples / root_cause / rule_basis / minimal_action / permission(auto|confirm|report_only) / owner_session / executed / verify_reading / resolution_status`

- 每条 finding 最终落到三态之一：**已解决**（auto 执行并带复验读数）、**待确认**（confirm，给出最小一步）、**只报告**（report_only，给规则依据与责任方）。
- 根因示例：心跳超时但 `tasks.json` 更新更近 → 判「心跳非实时（插件功能在）」并派单给插件刷新心跳；自动任务 verify 产物缺失（读 `~/.dsh/autonomy-core/schedule.json`，可配 `scheduleFile`）→ 「重跑/补采并验证下一交易日」；临时文件未满 `staleDays` 天 → 不归档，只提示。

## 用户规则引擎（v1.3.0：按你的要求/规矩/设计/目的查错并修复目标项目）
在 `~/.dsh/system-sweeper/rules.json`（`config.rulesFile` 可覆盖）写下你对自己项目的要求、规矩与目的，清道夫每次巡检都会逐条检查并在违规时给出 finding（含根因/规则依据/最小动作/权限/复验读数）：

```json
{
  "project": "我的项目",
  "rules": [
    { "id": "r1", "name": "日报必须在 24h 内更新", "type": "file_fresh", "path": "D:/project/日报_最新.md", "maxAgeMin": 1440, "level": "P2", "permission": "report_only", "minimal_action": "重跑日报生成", "rule_basis": "项目规矩：每日更新" },
    { "id": "r2", "name": "必需产物存在", "type": "file_exists", "path": "D:/project/out/final.csv", "level": "P2", "permission": "confirm", "minimal_action": "补跑产物生成", "rule_basis": "项目设计：交付物清单" },
    { "id": "r3", "name": "禁止明文密钥", "type": "forbidden", "path": "D:/project/docs", "pattern": "api_key\\s*=", "level": "P1", "permission": "report_only", "minimal_action": "移除明文密钥并改环境变量", "rule_basis": "安全红线" },
    { "id": "r4", "name": "过期临时件归档", "type": "temp_archive", "dir": "D:/project", "pattern": "^_tmp_.*\\.tmp$", "staleDays": 3, "level": "P2", "permission": "auto", "minimal_action": "改名归档 *.sweeper_archived_<时间>", "rule_basis": "项目规矩：可逆项自动处置、绝不删除" }
  ]
}
```

- `file_fresh` / `file_exists` / `forbidden` 默认只报告或需确认；`temp_archive` 配 `permission:auto` 时 `sweeper_handle` 会自动改名归档并复扫，规则不再命中才标 resolved。
- 内置「过期结论」巡检：workspace 内文件名含「最新/结论」的 `.md` 超过 `conclusionStaleDays`（默认 7 天）未更新 → P2 过期结论 finding（confirm）。
- 用户规矩只增检查与提示，不改生产阈值、不自动下单。

## 安装

```bash
dsh plugin --profile <你的profile> add dsh-system-sweeper
```
或在 DSH 插件页搜索 `dsh-system-sweeper`。

配置（`cordis.patch.yml`）：`workspace` 留空即默认巡检当前工作目录（也可填你要巡检的目录）、`intervalMin` 默认 30；`dataDir` 默认 `~/.dsh/system-sweeper`、`tasksFile` 默认 `~/.dsh/taskbar-reminder/tasks.json`、`heartbeats` 默认任务栏心跳日志。如不想改 `cordis.patch.yml`，可在 `~/.dsh/system-sweeper/config.json` 写 `{"workspace": "<要巡检的目录>"}` 本地覆盖（优先级：`cordis` 配置 > 本地 config.json > 当前工作目录）。

## 验证
`node --check index.js` + `node smoke_test.mjs`：mock ctx + 临时工作区，验证跨会话/临时件/心跳/明文检测、dry-run 不落盘、confirm=true 只改名归档且新鲜临时件与 node_modules 不动、`sweeper_fix` 扫描→自动处置→复扫→报告/台账。

## 升级

- 语义化版本；GitHub Release（`dsh-system-sweeper-<version>.tgz`）与 npm 同步发布；配置文件向后兼容。
- 升级前先备份 `~/.dsh/system-sweeper/`；升级后复跑 `node --check index.js` 与 `node smoke_test.mjs`（应全 PASS）。
