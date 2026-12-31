// smoke_test.mjs — 清道夫插件冒烟（mock ctx + 临时工作区，验证只改名归档、绝不删除）
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync, utimesSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name } from './index.js'

const root = mkdtempSync(join(tmpdir(), 'sweeper-'))
const ws = join(root, 'ws'); const data = join(root, 'data')
mkdirSync(join(ws, 'sub'), { recursive: true }); mkdirSync(join(ws, 'node_modules'), { recursive: true })
const old = Date.now() / 1000 - 10 * 86400
const oldA = join(ws, '_tmp_old.txt'); writeFileSync(oldA, 'old', 'utf8'); utimesSync(oldA, old, old)
const newTmp = join(ws, '_tmp_new.txt'); writeFileSync(newTmp, 'new', 'utf8')
const oldB = join(ws, 'sub', 'old.tmp'); writeFileSync(oldB, 'old', 'utf8'); utimesSync(oldB, old, old)
const skipC = join(ws, 'node_modules', 'skip_old.tmp'); writeFileSync(skipC, 'old', 'utf8'); utimesSync(skipC, old, old)
const hb = join(root, 'heartbeat.log'); writeFileSync(hb, 'hb', 'utf8'); utimesSync(hb, old, old)
writeFileSync(join(ws, 'note.md'), 'please rotate api_key=ABCDEFGHIJKLMNOP1234 soon\n', 'utf8')
const tasksFile = join(root, 'tasks.json')
writeFileSync(tasksFile, JSON.stringify({ tasks: [
  { id: 't0005', title: '指南针拟人操作', status: 'open', red: true, sessionId: 'sess-other-5c7f697b' },
  { id: 't0006', title: '指南针益盟永续', status: 'open', red: true, sessionId: 'sess-other-5c7f697b' },
  { id: 't0018', title: '脑轻松App', status: 'open', red: false, sessionId: 'sess-own-cf48293d' },
  { id: 't0099', title: '无归属任务', status: 'open', red: false, sessionId: null },
] }), 'utf8')

const tools = {}
let promptText = ''
const ctx = { tools: { register: (t) => { tools[t.name] = t } }, get: (k) => k === 'systemPrompt' ? { section: (s) => { promptText = s.text } } : null }
const scheduleFile = join(root, 'schedule.json')
apply(ctx, { workspace: ws, dataDir: data, tasksFile, scheduleFile, intervalMin: 0, staleDays: 3, heartbeats: [hb], heartbeatStaleMin: 180 })
const exec = { sessionId: 'sess-own-cf48293d' }
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m) } }

ok(name === 'dsh-system-sweeper', 'name')
ok(Object.keys(tools).length === 6, '6 tools: ' + Object.keys(tools).join(','))
ok(!!tools.sweeper_handle, 'sweeper_handle tool registered')
ok(!!tools.sweeper_doctor, 'sweeper_doctor tool registered')
ok(/不删除/.test(promptText) && /不改生产阈值/.test(promptText) && /自动改名归档/.test(promptText) && /复扫/.test(promptText), 'prompt has red lines + auto-remediation rule')

let r = await tools.sweeper_scan.execute({}, exec)
ok(/其他会话有 2 个未完成标红任务/.test(r.result), 'scan detects cross-session red tasks')
ok(/临时垃圾：workspace 下匹配临时文件 3 个（其中过期≥3天 2 个）/.test(r.result), 'scan temp count 3/old 2: ' + r.result.split('\n').find((x) => x.includes('临时垃圾')))
ok(/疑似明文凭据/.test(r.result), 'scan flags plaintext secret file (without value)')
ok(!r.result.includes('ABCDEFGHIJKLMNOP1234'), 'secret value is not echoed')
ok(/停滞心跳/.test(r.result), 'scan flags stale heartbeat')
ok(existsSync(join(data, 'reports', 'latest.md')), 'report latest.md written')
ok(existsSync(join(data, 'ledger.jsonl')), 'ledger written')
const last = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
ok(last.counts.P1 >= 2 && last.oldTempFiles === 2, 'last.json counts: P1=' + last.counts.P1 + ' oldTemp=' + last.oldTempFiles)

r = await tools.sweeper_clean.execute({ confirm: false }, exec)
let j = JSON.parse(r.result)
ok(j.dryRun === true && j.count === 2, 'dry-run counts 2: ' + r.result)
ok(existsSync(oldA) && existsSync(oldB), 'dry-run changes nothing')

r = await tools.sweeper_clean.execute({ confirm: true, limit: 20 }, exec)
j = JSON.parse(r.result)
ok(j.dryRun === false && j.archived === 2, 'confirm archives 2: ' + r.result)
ok(!existsSync(oldA) && !existsSync(oldB), 'old temp originals renamed away')
const wsNames = readdirSync(ws); const subNames = readdirSync(join(ws, 'sub'))
ok(wsNames.some((n) => n.startsWith('_tmp_old.txt.sweeper_archived_')), 'archive file exists in ws: ' + wsNames.join(','))
ok(subNames.some((n) => n.startsWith('old.tmp.sweeper_archived_')), 'archive file exists in sub')
ok(existsSync(newTmp), 'recent temp file untouched')
ok(existsSync(skipC), 'node_modules skipped')
r = await tools.sweeper_clean.execute({ confirm: true, limit: 20 }, exec)
j = JSON.parse(r.result)
ok(j.archived === 0, 'archived files are not archived again: ' + r.result)

r = await tools.sweeper_status.execute({}, exec)
ok(/清道夫巡检/.test(r.result), 'sweeper_status returns last scan')

// v1.1.0 sweeper_fix: scan -> auto archive expired temp -> rescan -> report
const oldFix = join(ws, '_tmp_old_autofix.txt'); writeFileSync(oldFix, 'old', 'utf8'); utimesSync(oldFix, old, old)
r = await tools.sweeper_fix.execute({}, exec)
ok(/自动归档过期临时件 1 个/.test(r.result), 'sweeper_fix archives 1 expired temp: ' + r.result.split('\n')[0])
ok(!existsSync(oldFix), 'expired file renamed away (not deleted)')
ok(readdirSync(ws).some((n) => n.startsWith('_tmp_old_autofix.txt.sweeper_archived_')), 'archived copy exists in ws')
ok(existsSync(join(data, 'reports', 'latest_fix.md')), 'latest_fix.md report written')
const last2 = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
ok(last2.oldTempFiles === 0 && last2.tempFiles === 1, `after rescan old=0/temp=1 (${last2.oldTempFiles}/${last2.tempFiles})`)
const fixMd = readFileSync(join(data, 'reports', 'latest_fix.md'), 'utf8')
ok(/处置前/.test(fixMd) && /处置后/.test(fixMd) && /绝不删除/.test(fixMd), 'fix report has before/after evidence')
const led = readFileSync(join(data, 'ledger.jsonl'), 'utf8')
ok(/"action":"autofix"/.test(led), 'autofix ledger written')
ok(existsSync(newTmp), 'fresh temp file still untouched after auto-fix')

// ---------- v1.2.0: structured findings + sweeper_handle + 4 morning cases ----------
const last3 = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
const allStructured = last3.findings.every((f) => f.id && f.root_cause && f.rule_basis && f.minimal_action && f.permission && f.owner_session && f.execution_status !== undefined ? true : (f.id && f.root_cause && f.rule_basis && f.minimal_action && f.permission && f.owner_session && 'executed' in f && 'verify_reading' in f && f.resolution_status))
ok(allStructured, 'every finding has machine-readable fields (id/root_cause/rule_basis/minimal_action/permission/executed/verify_reading/resolution_status)')
const hbF = last3.findings.find((f) => f.category === '停滞心跳')
ok(hbF && /非实时/.test(hbF.root_cause) && hbF.permission === 'report_only', 'case2: heartbeat non-realtime detected (tasks.json newer) -> report_only + root cause')
ok(/刷新心跳/.test(hbF.minimal_action), 'case2: minimal action routes to plugin heartbeat refresh')
const noOwnerF = last3.findings.find((f) => f.category === '任务无归属')
ok(noOwnerF && noOwnerF.permission === 'confirm' && /回填 sessionId/.test(noOwnerF.minimal_action), 'case1: unowned task -> confirm + fill sessionId action')
const tempF = last3.findings.find((f) => f.category === '临时垃圾')
ok(tempF && tempF.permission === 'report_only' && /未满|未过期/.test(tempF.root_cause), 'case3: fresh temp not archived -> report_only (未过期)')
ok(existsSync(newTmp), 'case3: fresh temp still exists')

// schedule missing verify artifact (case 4)
const existArt = join(root, 'ok_artifact.md'); writeFileSync(existArt, 'ok', 'utf8')
writeFileSync(scheduleFile, JSON.stringify({ tasks: [
  { id: 'ok_task', enabled: true, verify: existArt },
  { id: 'intraday_proof_final', enabled: true, verify: join(root, 'snap_20261229.csv') },
] }), 'utf8')
let hr = await tools.sweeper_handle.execute({}, exec)
let hj = JSON.parse(hr.result)
ok(hj.mode === 'list' && Array.isArray(hj.findings) && existsSync(join(data, 'reports', 'latest_handle.md')), 'handle list mode writes 三分类台账 latest_handle.md')
ok(hj.findings.some((x) => x.category === '产物缺失'), 'case4: missing verify artifact detected via schedule.json')
let mr = await tools.sweeper_scan.execute({}, exec)
ok(/产物缺失/.test(mr.result) && !mr.result.includes('ok_task→') && mr.result.includes('intraday_proof_final→snap_20261229.csv'), 'case4: only missing verify task reported')

// handle auto temp finding -> archive + verify + resolved
const oldFix2 = join(ws, '_tmp_old_handle.txt'); writeFileSync(oldFix2, 'old', 'utf8'); utimesSync(oldFix2, old, old)
mr = await tools.sweeper_scan.execute({}, exec)
const scanJson = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
const tf2 = scanJson.findings.find((f) => f.category === '临时垃圾')
ok(tf2 && tf2.permission === 'auto', 'expired temp finding -> permission auto')
hr = await tools.sweeper_handle.execute({ finding_id: tf2.id }, exec)
hj = JSON.parse(hr.result)
ok(hj.mode === 'one' && hj.finding.executed === true && hj.finding.resolution_status === 'resolved', 'handle auto archives and resolves: ' + JSON.stringify(hj.finding.resolution_status))
ok(/过期临时文件 1→0/.test(hj.finding.verify_reading), 'handle verify_reading has before→after: ' + hj.finding.verify_reading)
ok(!existsSync(oldFix2) && readdirSync(ws).some((n) => n.startsWith('_tmp_old_handle.txt.sweeper_archived_')), 'handle renamed old temp (not deleted)')

// handle report_only heartbeat
const scanJson2 = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
const hbF2 = scanJson2.findings.find((f) => f.category === '停滞心跳')
hr = await tools.sweeper_handle.execute({ finding_id: '停滞心跳' }, exec)
hj = JSON.parse(hr.result)
ok(hj.mode === 'one' && hj.outcome.action === 'report_only' && hj.finding.executed === false, 'handle report_only does not execute')
hr = await tools.sweeper_handle.execute({ finding_id: 'f_not_exist' }, exec)
ok(/未找到 finding/.test(hr.result), 'handle unknown finding returns friendly error')
const led2 = readFileSync(join(data, 'ledger.jsonl'), 'utf8')
ok(/"action":"handle"/.test(led2) && /"resolution_status":"resolved"/.test(led2), 'handle ledger entries written (incl resolved)')

// ---------- v1.3.0: 过期结论 + 用户规则引擎（rules.json） ----------
const oldConc = join(ws, '测试结论_旧.md'); writeFileSync(oldConc, '# 旧结论\n', 'utf8'); utimesSync(oldConc, old, old)
const ruleTmp = join(ws, 'old_rule_test.tmp'); writeFileSync(ruleTmp, 'old', 'utf8'); utimesSync(ruleTmp, old, old)
const rulesFile2 = join(data, 'rules.json')
writeFileSync(rulesFile2, JSON.stringify({ project: 'smoke-project', rules: [
  { id: 'r_fresh', name: '报告必须新鲜', type: 'file_fresh', path: oldConc, maxAgeMin: 60, level: 'P2', permission: 'report_only', minimal_action: '重跑并更新该报告', rule_basis: '用户要求：报告须在时限内更新' },
  { id: 'r_exists', name: '必需文件存在', type: 'file_exists', path: join(ws, '_required_missing.md'), level: 'P2', permission: 'confirm', minimal_action: '创建缺失文件', rule_basis: '用户要求：必需产物存在' },
  { id: 'r_forbidden', name: '禁止明文密钥', type: 'forbidden', path: join(ws, 'note.md'), pattern: 'api_key=', level: 'P1', permission: 'report_only', minimal_action: '移除明文密钥', rule_basis: '红线：禁止明文凭据' },
  { id: 'r_temp', name: '规则归档过期临时件', type: 'temp_archive', dir: ws, pattern: '^old_rule_.*\\.tmp$', staleDays: 3, level: 'P2', permission: 'auto', minimal_action: '改名归档 *.sweeper_archived_<时间>' },
] }), 'utf8')
mr = await tools.sweeper_scan.execute({}, exec)
ok(/过期结论/.test(mr.result), 'stale conclusion detected')
ok(/规则「报告必须新鲜」/.test(mr.result) && /规则「必需文件存在」/.test(mr.result) && /规则「禁止明文密钥」/.test(mr.result) && /规则「规则归档过期临时件」/.test(mr.result), 'rules engine evaluates all 4 rule types')
ok(/规则「报告必须新鲜」.*权限=report_only/.test(mr.result.replace(/\n/g, ' ')) || /权限=report_only/.test(mr.result), 'rule permission surfaced in scan text')
const lastRules = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
ok(lastRules.rulesChecked === 4, 'rulesChecked=4: ' + lastRules.rulesChecked)
const concF = lastRules.findings.find((f) => f.category === '过期结论')
ok(concF && concF.permission === 'confirm' && /复核/.test(concF.minimal_action), 'stale conclusion finding has confirm + review action')
const tempRuleF = lastRules.findings.find((f) => f.category === '规则违规' && f.rule_id === 'r_temp')
ok(tempRuleF && tempRuleF.permission === 'auto', 'temp_archive rule finding permission auto')
const freshRuleF = lastRules.findings.find((f) => f.category === '规则违规' && f.rule_id === 'r_fresh')
ok(freshRuleF && /产物过期/.test(freshRuleF.title) && /时限/.test(freshRuleF.root_cause), 'file_fresh rule flags stale artifact with root cause')
hr = await tools.sweeper_handle.execute({ finding_id: tempRuleF.id }, exec)
hj = JSON.parse(hr.result)
ok(hj.mode === 'one' && hj.finding.executed === true && hj.finding.resolution_status === 'resolved', 'handle executes temp_archive rule -> resolved')
ok(!existsSync(ruleTmp) && readdirSync(ws).some((n) => n.startsWith('old_rule_test.tmp.sweeper_archived_')), 'rule temp archived by rename (not deleted)')
ok(/已消除/.test(hj.finding.verify_reading), 'rule verify_reading shows rule cleared: ' + hj.finding.verify_reading)
const existsRuleF = lastRules.findings.find((f) => f.category === '规则违规' && f.rule_id === 'r_exists')
hr = await tools.sweeper_handle.execute({ finding_id: existsRuleF.id }, exec)
hj = JSON.parse(hr.result)
ok(hj.mode === 'one' && hj.outcome.action === 'needs_confirm' && hj.finding.executed === false, 'confirm rule not executed without confirm')

// ---------- v2.0.0: 体系医生 goals / command check / safe auto-repair / backup / trust gate / daily report ----------
const repairScript = join(ws, '_doctor_repair.mjs')
writeFileSync(repairScript, [
  "import { writeFileSync, appendFileSync } from 'node:fs'",
  "import { join } from 'node:path'",
  "const target = process.argv[2] || 'doctor_result.txt'",
  "const content = process.argv[3] || 'fixed'",
  "writeFileSync(join(process.cwd(), target), content, 'utf8')",
  "appendFileSync(join(process.cwd(), '_doctor_repair_calls.log'), target + '\\n', 'utf8')",
].join('\n'), 'utf8')
const checkScript = join(ws, '_doctor_check.mjs')
writeFileSync(checkScript, [
  "import { existsSync } from 'node:fs'",
  "import { join } from 'node:path'",
  "if (!existsSync(join(process.cwd(), 'doctor_gate.txt'))) { console.log('GATE_CLOSED'); process.exit(2) }",
  "console.log('GATE_OPEN')",
].join('\n'), 'utf8')
const untrustedScript = join(root, '_doctor_untrusted.mjs')
writeFileSync(untrustedScript, "import { writeFileSync } from 'node:fs'; import { join } from 'node:path'; writeFileSync(join(process.cwd(), 'doctor_untrusted_marker.txt'), 'RAN', 'utf8')\n", 'utf8')
const freshTarget = join(ws, 'doctor_fresh.md'); writeFileSync(freshTarget, 'OLD', 'utf8'); utimesSync(freshTarget, old, old)
const missingTarget = join(ws, 'doctor_missing.txt')
const untrustedTarget = join(ws, 'doctor_untrusted_target.txt')
const confirmTarget = join(ws, 'doctor_confirm_target.txt')
const reportOnlyTarget = join(ws, 'doctor_reportonly_target.txt')
writeFileSync(join(data, 'doctor.json'), JSON.stringify({ enabled: true, trustedRepairRoots: [ws, data], maxRepairPerRun: 10, repairTimeoutMs: 15000 }), 'utf8')
writeFileSync(rulesFile2, JSON.stringify({
  project: 'doctor-smoke',
  goals: [
    { id: 'g_achieve', name: '自动修复目标', target: '检查/缺失/过期全部通过', rule_ids: ['r_cmd', 'r_missing', 'r_fresh'] },
    { id: 'g_fail', name: '授权边界目标', target: '越权脚本不执行', rule_ids: ['r_untrusted'] },
    { id: 'g_confirm', name: '确认修复目标', target: 'confirm 规则经确认后通过', rule_ids: ['r_confirm'] },
  ],
  rules: [
    { id: 'r_cmd', name: '命令检查并修复', type: 'command', permission: 'auto', goal_id: 'g_achieve', check: { command: 'node', args: ['_doctor_check.mjs'], cwd: ws, timeoutMs: 15000 }, repair: { kind: 'command', command: 'node', args: ['_doctor_repair.mjs', 'doctor_gate.txt', 'OPEN'], cwd: ws, timeoutMs: 15000 }, level: 'P2', minimal_action: '跑修复脚本生成门禁文件', rule_basis: 'smoke：命令检查 + 授权修复' },
    { id: 'r_missing', name: '缺失产物补建', type: 'file_exists', path: missingTarget, permission: 'auto', goal_id: 'g_achieve', repair: { kind: 'command', command: 'node', args: ['_doctor_repair.mjs', 'doctor_missing.txt', 'FIXED'], cwd: ws, timeoutMs: 15000 }, level: 'P2', minimal_action: '跑修复脚本生成缺失产物', rule_basis: 'smoke：file_exists + repair' },
    { id: 'r_fresh', name: '过期报告刷新并备份', type: 'file_fresh', path: freshTarget, maxAgeMin: 1, permission: 'auto', goal_id: 'g_achieve', repair: { kind: 'command', command: 'node', args: ['_doctor_repair.mjs', 'doctor_fresh.md', 'NEW'], cwd: ws, timeoutMs: 15000, backup: [freshTarget] }, level: 'P2', minimal_action: '备份后刷新报告', rule_basis: 'smoke：file_fresh + backup + repair' },
    { id: 'r_untrusted', name: '越权脚本必须被拒', type: 'file_exists', path: untrustedTarget, permission: 'auto', goal_id: 'g_fail', repair: { kind: 'command', command: 'node', args: [untrustedScript], cwd: ws, timeoutMs: 15000 }, level: 'P2', minimal_action: '不得执行', rule_basis: 'smoke：信任根边界' },
    { id: 'r_confirm', name: '确认后才执行', type: 'file_exists', path: confirmTarget, permission: 'confirm', goal_id: 'g_confirm', repair: { kind: 'command', command: 'node', args: ['_doctor_repair.mjs', 'doctor_confirm_target.txt', 'CONFIRMED'], cwd: ws, timeoutMs: 15000 }, level: 'P2', minimal_action: '确认后跑修复脚本', rule_basis: 'smoke：confirm' },
    { id: 'r_reportonly', name: '只报告不执行', type: 'file_exists', path: reportOnlyTarget, permission: 'report_only', repair: { kind: 'command', command: 'node', args: ['_doctor_repair.mjs', 'doctor_reportonly_target.txt', 'SHOULD_NOT_RUN'], cwd: ws, timeoutMs: 15000 }, level: 'P1', minimal_action: '人工核对', rule_basis: 'smoke：report_only' },
  ],
}), 'utf8')
mr = await tools.sweeper_scan.execute({}, exec)
ok(/目标达成：0\/3/.test(mr.result), 'goals scorecard present before repair: ' + mr.result.split('\n')[1])
let dr = await tools.sweeper_doctor.execute({}, exec)
ok(/清道夫·体系医生/.test(dr.result) && /目标达成：1\/3/.test(dr.result), 'doctor runs and goal g_achieve achieved: ' + dr.result.split('\n')[0])
ok(/规则自动修复尝试 4 条，复验销项 3 条/.test(dr.result), 'doctor auto-repairs 4 rules and resolves 3: ' + dr.result)
ok(existsSync(join(ws, 'doctor_gate.txt')) && readFileSync(join(ws, 'doctor_gate.txt'), 'utf8') === 'OPEN', 'command check + repair created gate file')
ok(existsSync(missingTarget) && readFileSync(missingTarget, 'utf8') === 'FIXED', 'file_exists repair created missing target')
ok(readFileSync(freshTarget, 'utf8') === 'NEW', 'file_fresh repair refreshed target')
const backupDirs = readdirSync(join(data, 'backups'))
let backupOld = false
for (const d of backupDirs) { const dir = join(data, 'backups', d); for (const f of readdirSync(dir)) { try { if (readFileSync(join(dir, f), 'utf8') === 'OLD') backupOld = true } catch {} } }
ok(backupDirs.length > 0 && backupOld, 'backup before repair contains old content: ' + backupDirs.join(','))
ok(!existsSync(join(ws, 'doctor_untrusted_marker.txt')) && !existsSync(untrustedTarget), 'untrusted script outside repair roots was not executed')
const docMd = readFileSync(join(data, 'reports', 'latest_doctor.md'), 'utf8')
ok(/目标与标准/.test(docMd) && /越权脚本必须被拒/.test(docMd) && /未达成/.test(docMd) && /r_untrusted/.test(docMd), 'doctor report includes goals + failed rule detail')
const dailyFiles = readdirSync(join(data, 'reports')).filter((n) => /^doctor_daily_\d{8}\.md$/.test(n))
ok(dailyFiles.length === 1, 'doctor daily report written: ' + dailyFiles.join(','))
ok(/不在允许修复根目录/.test(docMd) || /不在允许修复根目录/.test(readFileSync(join(data, 'reports', 'latest_fix.md'), 'utf8')), 'trust-boundary error recorded in report')
let lastJson = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
const confirmF = lastJson.findings.find((f) => f.rule_id === 'r_confirm')
ok(confirmF && confirmF.permission === 'confirm' && !existsSync(confirmTarget), 'confirm rule is pending before confirmation')
hr = await tools.sweeper_handle.execute({ finding_id: confirmF.id }, exec)
hj = JSON.parse(hr.result)
ok(hj.outcome.action === 'needs_confirm' && !existsSync(confirmTarget), 'confirm rule not executed without confirm=true')
hr = await tools.sweeper_handle.execute({ finding_id: confirmF.id, confirm: true }, exec)
hj = JSON.parse(hr.result)
ok(hj.outcome.action === 'executed' && hj.finding.resolution_status === 'resolved' && existsSync(confirmTarget), 'confirm=true executes rule repair and resolves: ' + JSON.stringify(hj.finding.verify_reading))
lastJson = JSON.parse(readFileSync(join(data, 'last.json'), 'utf8'))
const reportF = lastJson.findings.find((f) => f.rule_id === 'r_reportonly')
ok(reportF && reportF.permission === 'report_only', 'report_only rule stays report_only')
hr = await tools.sweeper_handle.execute({ finding_id: reportF.id, confirm: true }, exec)
hj = JSON.parse(hr.result)
ok(hj.outcome.action === 'report_only' && !existsSync(reportOnlyTarget), 'report_only rule refuses execution even with confirm=true')
dr = await tools.sweeper_doctor.execute({}, exec)
ok(/目标达成：2\/3/.test(dr.result), 'after confirm g_confirm achieved -> goals 2/3: ' + dr.result.split('\n')[0])
ok(/规则自动修复尝试 1 条，复验销项 0 条/.test(dr.result), 'second doctor run only retries remaining auto failure, 0 resolved: ' + dr.result)

console.log(`SMOKE ${fail ? 'FAIL' : 'PASS'} pass=${pass} fail=${fail}`)
try { rmSync(root, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
