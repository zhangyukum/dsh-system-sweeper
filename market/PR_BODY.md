## Add plugin: dsh-system-sweeper 2.0.0（体系医生）

**Repo:** https://github.com/zhangyukum/dsh-system-sweeper
**Release:** https://github.com/zhangyukum/dsh-system-sweeper/releases/tag/v2.0.0
**Category:** workflow

### 简介
**体系医生（dsh-system-sweeper 2.0.0）——给 AI 体系请个按目标与标准治病的家庭医生：用 `rules.json` 定义目标、规则与评分，支持 `file_fresh / file_exists / forbidden / temp_archive / command` 五类规则，每 30 分钟巡检并输出“目标达成 x/y”；每条发现带根因、规则依据、最小动作、权限与复验读数。可逆项自动改名归档、绝不删除；显式授权（`permission=auto` + `repair`）且脚本在信任根内的规则可自动修复——先备份、无 shell、超时、复扫该规则确认消除才销项；不能自动处理的写明原因、责任方与最小一步。红线内置：不删除、不改生产阈值、不自动下单、不抢前台。**

### 功能（v2.0.0）
- **目标与标准评分**：`rules.json` 顶层可配 `goals`（`id / name / target / rule_ids`），或规则上配 `goal_id`；每轮巡检/医生处置输出“目标达成 x/y”、规则通过/失败数与失败规则清单；未配 `goals` 时自动把全部规则归为一个“标准全通过”目标。
- **五类规则**：`file_fresh`（产物须在 `maxAgeMin` 内更新）、`file_exists`（必需文件存在）、`forbidden`（禁止模式命中；**不自动改写，auto 降级 confirm**）、`temp_archive`（过期件改名归档）、`command`（只读检查命令，按退出码 + 可选 `failPattern`/`passPattern` 判定）。
- **显式授权自动修复 `repair`**：仅当规则 `permission=auto`（或 `confirm=true`）且修复脚本位于 `doctor.json.trustedRepairRoots` 信任根内时执行；修复前把 `repair.backup` 指定文件复制到 `~/.dsh/system-sweeper/backups/<时间>/`；`spawnSync` **无 shell**、`windowsHide`、超时、输出脱敏截断。
- **复扫销项，不假绿**：修复后必须复扫该规则、确认不再命中才标记 resolved；否则保持 open 并记录读数。单轮自动修复上限 `maxRepairPerRun` 默认 5（可在 `doctor.json` 配置）；`report_only` 永不执行。
- **第六个工具 `sweeper_doctor`**：执行“体检→授权修复→复扫→销项”全量闭环；`sweeper_fix` 兼容旧名并升级为同一闭环；`sweeper_scan` 只读巡检、`sweeper_handle` 单条处置与三分类台账、`sweeper_clean` 默认 dry-run、`sweeper_status`。
- **每 30 分钟自动巡检 + 每日医生报告**：`reports/latest_doctor.md` 与 `reports/doctor_daily_YYYYMMDD.md` 记录目标表、本轮处置前后对比、每条规则的动作/执行/复验/备份读数、待确认与只报告清单；`latest_fix.md` 与 `ledger.jsonl` 同步留痕。
- **保留既有内置巡检**：跨会话任务串话、无归属/重复/受阻任务、过期临时件、过期结论、停摆心跳（区分真停摆与心跳非实时）、疑似凭据、定时任务产物缺失；P1–P3 出报告，每条发现带根因、规则依据、最小动作、权限与复验读数。
- **红线内置**：只改名归档绝不删除；不改生产阈值；不自动下单；不抢前台不弹窗。跨会话/疑似凭据/需外部权限/改阈值只报告，写明原因、责任方与最小一步，不越权。

### 验证（2026-12-31 本机实测）
- `node --check index.js` → exit 0
- `node smoke_test.mjs` → **76 PASS / 0 FAIL**（覆盖 goals 评分、五类规则求值、command 检查、显式授权 repair 的备份/信任根越权拒绝/无 shell/超时/复扫销项、confirm 需确认、report_only 拒执行、每日报告与二次复跑）
- `npm pack`：7 文件（LICENSE、index.js、package.json、CHANGELOG.md、README.md、smoke_test.mjs、cordis.patch.yml）；tgz **30,730 B**
- tgz SHA256：`69F1DC7F3CB46F2959908A9CD327C5E14CC34C5A75423344849D2DDBE4784F60`
- npm integrity：`sha512-0a2QExoBa08lJH5zeHz8wiodWgUl0vTecZ5Xk5WSROTxyf+VWrWoyNFNOryo47lmLpRCVwpQhZd/SWmsvjC/XQ==`
- 隐私脱敏扫描：0 命中（无本机路径/会话 id/令牌/端口）

### 兼容
DSH `>=0.4.0-rc.1 <0.5.0-0`，Node ≥18；MIT License。

### Checklist
- [x] package.json has `dsh.bundle.patch`
- [x] `npm pack --dry-run` clean (7 files)
- [x] README + LICENSE + CHANGELOG
- [x] Local smoke test passed (76 PASS / 0 FAIL)
