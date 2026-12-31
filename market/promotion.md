# 推广描述（dsh-system-sweeper 2.0.0 · 体系医生）

## 主推（一句话）

**体系医生（dsh-system-sweeper 2.0.0）——给 AI 体系请个按目标与标准治病的家庭医生：用 `rules.json` 定义目标、规则与评分，支持 `file_fresh / file_exists / forbidden / temp_archive / command` 五类规则，每 30 分钟巡检并输出“目标达成 x/y”；每条发现带根因、规则依据、最小动作、权限与复验读数。可逆项自动改名归档、绝不删除；显式授权（`permission=auto` + `repair`）且脚本在信任根内的规则可自动修复——先备份、无 shell、超时、复扫该规则确认消除才销项；不能自动处理的写明原因、责任方与最小一步。红线内置：不删除、不改生产阈值、不自动下单、不抢前台。**

## 短版（朋友圈/群）

DSH 插件 **dsh-system-sweeper 2.0.0｜体系医生**：按你写下的目标、标准与规矩体检并修复项目——目标评分、五类规则、显式授权自动修复（备份→无 shell→超时→复扫销项）、每日医生报告；每条发现带根因、最小动作、权限与复验读数；能自动的只改名归档绝不删除，跨会话和疑似凭据只报告不越权。纯本地免费，DSH 插件页搜 `dsh-system-sweeper`。

## 英文说明（GitHub/npm 用）

System Sweeper 2.0.0 — a system doctor that audits and repairs your project against your goals, rules and standards: goal scoring, five rule types, explicit authorized auto-repair with backup, trusted roots, no shell, timeout and post-repair re-scan, plus daily doctor reports; never deletes, never changes thresholds, never places orders.
