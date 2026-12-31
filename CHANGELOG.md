# Changelog

## 2.0.0 — 2026-12-29

- **升级为「体系医生」**：在保留全部旧能力与旧规则兼容的基础上，增加「目标/标准 → 检查 → 授权修复 → 备份 → 复扫销项 → 每日医生报告」完整闭环。
- **目标与标准评分**：`rules.json` 顶层新增可选 `goals`（`id / name / target / rule_ids`）或规则上用 `goal_id` 关联；每次巡检/医生处置输出「目标达成 x/y」、规则通过/失败数和失败规则清单（无 `goals` 时自动把全部规则归成一个标准全通过目标）。
- **新增规则类型 `command`（别名 `command_check`）**：运行配置的只读检查命令（`check.command/args/cwd/...`，无 shell、`windowsHide`、超时），按退出码 + 可选 `failPattern`/`passPattern` 判定；命令不通过生成「规则违规」finding。
- **新增显式授权修复 `repair`**：`repair.kind=command` + `repair.command/args/cwd`，仅当规则 `permission=auto`（或 confirm 经 `confirm=true`）且脚本位于 `doctor.json.trustedRepairRoots` 内时执行；`forbidden` 规则不会被自动改写（auto 降级 confirm）；`report_only` 永不执行；跨会话/改阈值/凭据类仍只报告。
- **修复安全护栏**：修复前把 `repair.backup` 指定文件（`file_fresh/file_exists` 默认备份目标文件）复制到 `~/.dsh/system-sweeper/backups/<时间>/`；使用 `spawnSync` 无 shell、`windowsHide:true`、超时、输出脱敏截断；修复后必须复扫该规则不再命中才标 resolved，否则保持 open 并记录读数；单轮自动修复上限 `maxRepairPerRun`（默认 5，可在 `doctor.json` 配置）。
- **新增工具 `sweeper_doctor`**（第 6 个工具）：执行完整医生闭环并输出目标达成与修复/销项读数；`sweeper_fix` 兼容旧名并升级为同一闭环；每 30 分钟自动巡检同步执行。
- **新增每日医生报告**：`reports/latest_doctor.md` 与 `reports/doctor_daily_YYYYMMDD.md`，包含目标表、本轮处置前后对比、每条规则的动作/执行/复验/备份读数、待确认与只报告清单、规则明细；`latest_fix.md` 与 `ledger.jsonl` 同步记录。
- 冒烟测试 57 → **76 PASS / 0 FAIL**（新增 goals 评分、command 检查、auto 修复、备份旧内容、信任根越权拒绝、confirm 需确认、report_only 拒执行、每日报告与二次复跑）。

## 1.3.0 — 2026-12-29

- **按用户要求/规矩/设计/目的查错并修复目标体系（项目）**：新增规则引擎 `~/.dsh/system-sweeper/rules.json`（可用 config `rulesFile` 覆盖），每条规则可声明 `id / name / type / level / permission / root_cause / rule_basis / minimal_action / owner_session`，支持四类规则：
  - `file_fresh`：要求某产物在 `maxAgeMin` 内更新（超时/缺失 → 规则违规 finding，给根因「产物过期/缺失」）。
  - `file_exists`：要求某文件/产物存在（缺失 → 规则违规，permission 可配 confirm）。
  - `forbidden`：某文件/目录中不得命中禁止模式（如明文密钥/本机路径；命中 → 规则违规 P1，只报不显示内容）。
  - `temp_archive`：某目录下某模式文件过期 ≥ `staleDays` → 规则违规 permission auto，`sweeper_handle` 自动改名归档 `*.sweeper_archived_<时间>` 并复扫销项（绝不删除）。
- **新增「过期结论」巡检**：workspace 内「最新/结论」类 `.md`（文件名含 最新/结论）超过 `conclusionStaleDays`（默认 7 天，可配）未更新 → P2 过期结论 finding（permission=confirm，最小动作「复核该结论是否仍成立，必要时重跑并更新」）。
- `sweeper_scan` 摘要与 `last.json` 增加 `rulesChecked` 与 `conclusionStaleDays`；`sweeper_handle` 支持规则类 `temp_archive` 自动执行并复验 resolved。
- 冒烟 46 → **57 PASS / 0 FAIL**（含过期结论检出、四类规则求值、规则 auto 归档复验销项、规则 confirm 不越权执行）。

## 1.2.0 — 2026-12-29

- **从「巡检」升级为「巡检→根因→按规矩最小修复→复验→销项」**：
  - 每条 finding 升级为机器可读：`id / level / category / title / evidence / root_cause / rule_basis / minimal_action / permission(auto|confirm|report_only) / owner_session / executed / verify_reading / resolution_status`。
  - **新增 `sweeper_handle` 工具**：不带 `finding_id` 返回「已解决 / 待确认 / 只报告」三分类台账（`reports/latest_handle.md` + `ledger.jsonl`）；传 `finding_id` 或 `category` 按权限判定：`auto` 自动执行可逆修复并复验（过期临时文件改名归档 → 复扫 → 写读数与状态 resolved），`confirm` 需人工确认，`report_only` 说明规则依据与最小动作不越权。
  - **心跳根因识别**：心跳超时但 `tasks.json` 更新时间更近 → 判「心跳非实时（插件功能在）」，最小动作「派单给插件每次工具调用刷新心跳」，不再误报停摆。
  - **调度产物缺失识别（只读）**：读取 `~/.dsh/autonomy-core/schedule.json`（可配置 `scheduleFile`），检查 enabled 自动任务 verify 产物存在性（支持 `{YYYYMMDD}`/`{YYYY-MM-DD}`/`{WORKSPACE}`/`{DATA_DIR}` 占位符与 `*` 通配），缺失则给出「重跑/补采并验证下一交易日」最小动作。
  - 新增「任务无归属 → confirm + 回填 sessionId」「产物缺失 → report_only」等权限/规则依据判定。
- 冒烟测试 29 → **46 PASS / 0 FAIL**（覆盖需求卡 4 类用例 + handle 自动/只报告/未知 id/台账）。
- 仍守红线：不删除（只改名归档）、不改生产阈值、不自动下单、不抢前台不弹窗、跨会话只报告不执行。

## 1.1.0 — 2026-12-29

- **New `sweeper_fix` tool**: full closed loop — scan → auto-fix reversible items (rename-archive stale temp files as `*.sweeper_archived_<ts>`, never delete) → re-scan to verify → write `latest_fix.md` with before/after counts and append an `autofix` entry to `ledger.jsonl`.
- 30-minute periodic auto-fix loop (configurable `intervalMin`, default 30) in addition to the read-only scan.
- Items that cannot be safely auto-fixed are listed with reason / responsible party / minimal action; never over-reaches across sessions, never displays secret values.
- Desensitized default config: `workspace` left empty to use the current working directory (no machine-specific path).

## 1.0.0 — 2026-12-29

- First local release: `sweeper_scan` (read-only audit: cross-session red-task leak, plaintext credential hints, stale temp files, stale heartbeats, unowned/blocked/duplicate tasks), `sweeper_clean` (dry-run by default, `confirm=true` rename-archive only), `sweeper_status`.
- Red lines built in: never delete (rename-archive only), never change thresholds, never place orders, never steal focus or pop up windows.
