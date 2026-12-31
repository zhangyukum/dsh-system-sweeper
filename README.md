# dsh-system-sweeper — 体系医生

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

## 工具（v2.0.0 共 6 个）
- `sweeper_handle`（v1.2.0 起）：按 finding 权限判定并处置（详见下文）。
- `sweeper_doctor`（v2.0.0）：**体系医生全量闭环**——按 `goals`/规则标准扫描→执行显式授权的 `auto` 修复（备份→修复→复扫销项）→写 `latest_doctor.md` 与 `doctor_daily_YYYYMMDD.md`；输出「目标达成 x/y」与复验读数。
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
在 `~/.dsh/system-sweeper/rules.json`（`config.rulesFile` 可覆盖）写下你对自己项目的要求、规矩与目的，体系医生每次巡检都会逐条检查并在违规时给出 finding（含根因/规则依据/最小动作/权限/复验读数）：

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

## 体系医生模式（v2.0.0：目标→检查→授权修复→备份→复扫销项→每日报告）

### 1. goals：目标和标准评分
`rules.json` 顶层可加 `goals`，把规则归到目标下；每次 `sweeper_scan` / `sweeper_doctor` 输出达成情况（未提供 `goals` 时自动把全部规则归成「标准全通过」一个目标）：

```json
{
  "project": "我的项目",
  "goals": [
    { "id": "g_data", "name": "数据每日齐备", "target": "日报新鲜且必需产物存在", "rule_ids": ["r_daily", "r_final"] }
  ],
  "rules": [
    { "id": "r_daily", "name": "日报 24h 内更新", "type": "file_fresh", "path": "D:/project/日报_最新.md", "maxAgeMin": 1440, "permission": "auto", "goal_id": "g_data",
      "repair": { "kind": "command", "command": "python", "args": ["D:/project/scripts/build_daily.py"], "cwd": "D:/project", "timeoutMs": 120000, "backup": ["D:/project/日报_最新.md"] },
      "minimal_action": "重跑日报生成脚本", "rule_basis": "项目标准：每日 09:00 前更新" }
  ]
}
```

### 2. command：把现有检查脚本接成规则
`type: "command"`（`command_check` 同义）可调用项目现有检查命令；检查应只读：

```json
{ "id": "r_gate", "name": "门禁检查", "type": "command", "permission": "auto", "goal_id": "g_data",
  "check": { "command": "python", "args": ["D:/project/check_gate.py"], "cwd": "D:/project", "timeoutMs": 60000 },
  "failPattern": "FAIL", "passPattern": "PASS",
  "repair": { "kind": "command", "command": "python", "args": ["D:/project/repair_gate.py"], "cwd": "D:/project", "timeoutMs": 120000, "backup": ["D:/project/out/final.csv"] },
  "minimal_action": "运行修复脚本", "rule_basis": "项目标准：门禁必须 PASS" }
```

- 判定：退出码须在 `successExitCodes`（默认 `[0]`）；若给 `failPattern` 命中判不通过；若给 `passPattern` 未命中判不通过。
- `args[0]` 必须是脚本路径（禁止 `-e/-c` 内联代码）；相对 `cwd` 解析；脚本必须存在且位于允许的修复根目录内。
- `repair` 只在 `permission: "auto"` 时由医生自动执行；`confirm` 须 `sweeper_handle(finding_id, confirm=true)`；`report_only` 永不执行；`forbidden` 命中即使配 `auto` 也降级为 `confirm`。

### 3. doctor.json：信任根与安全边界
在 `~/.dsh/system-sweeper/doctor.json`（可用 config `doctorFile` 覆盖）配置允许执行修复脚本的根目录：

```json
{
  "trustedRepairRoots": ["D:/project", "C:/Users/me/project"],
  "maxRepairPerRun": 5,
  "repairTimeoutMs": 120000
}
```

- 脚本路径不在 `trustedRepairRoots`（以及 `workspace`、`dataDir`）内 → 拒绝执行并写明确错误。
- 修复前备份：`repair.backup` 列表里的文件/目录复制到 `~/.dsh/system-sweeper/backups/<时间>/`；`file_fresh` / `file_exists` 默认备份目标文件。**备份失败则不执行修复**。
- 执行：`spawnSync` 无 shell、`windowsHide: true`、超时、stdout/stderr 脱敏截断；不使用前台窗口、不弹窗。
- 复验：修复命令退出码 0 **不等于**成功——必须复扫该规则不再命中才标 `resolved`；否则保持 `open` 并记录复验读数。
- 安全红线：跨会话任务只报告不执行；改生产阈值/判据、凭据、交易/下单永远不自动执行；不删除（只改名归档 `*.sweeper_archived_<时间>`）。

### 4. 每日医生报告
`sweeper_doctor` / `sweeper_fix` / 30 分钟定时闭环都会写：
- `~/.dsh/system-sweeper/reports/latest_doctor.md`（最近一次）
- `~/.dsh/system-sweeper/reports/doctor_daily_YYYYMMDD.md`（当日累计覆盖更新）

报告含：目标达成表、处置前后 P1/P2/P3 对比、每条规则的 action/执行/复验/备份读数、待确认与只报告清单、规则 PASS/FAIL 明细。

## 安装

```bash
dsh plugin --profile <你的profile> add dsh-system-sweeper
```
或在 DSH 插件页搜索 `dsh-system-sweeper`。

配置（`cordis.patch.yml`）：`workspace` 留空即默认巡检当前工作目录（也可填你要巡检的目录）、`intervalMin` 默认 30；`dataDir` 默认 `~/.dsh/system-sweeper`、`tasksFile` 默认 `~/.dsh/taskbar-reminder/tasks.json`、`heartbeats` 默认任务栏心跳日志。如不想改 `cordis.patch.yml`，可在 `~/.dsh/system-sweeper/config.json` 写 `{"workspace": "<要巡检的目录>"}` 本地覆盖（优先级：`cordis` 配置 > 本地 config.json > 当前工作目录）。

## 验证
`node --check index.js` + `node smoke_test.mjs`：mock ctx + 临时工作区，验证跨会话/临时件/心跳/明文检测、dry-run 不落盘、confirm=true 只改名归档且新鲜临时件与 node_modules 不动、`sweeper_fix` 扫描→自动处置→复扫→报告/台账。

2.0.0 实测（2026-12-31）：`node --check index.js` rc=0；`node smoke_test.mjs` → PASS 76 / FAIL 0（覆盖 goals 目标评分、五类规则求值、显式授权 repair 的备份/信任根/超时/复扫销项、report_only 不越权）。

## 升级

- 语义化版本；GitHub Release（`dsh-system-sweeper-<version>.tgz`）与 npm 同步发布；配置文件向后兼容。
- 升级前先备份 `~/.dsh/system-sweeper/`；升级后复跑 `node --check index.js` 与 `node smoke_test.mjs`（应全 PASS）。
