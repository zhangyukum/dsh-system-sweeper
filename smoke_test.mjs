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
ok(Object.keys(tools).length === 5, '5 tools: ' + Object.keys(tools).join(','))
ok(!!tools.sweeper_handle, 'sweeper_handle tool registered')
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

console.log(`SMOKE ${fail ? 'FAIL' : 'PASS'} pass=${pass} fail=${fail}`)
try { rmSync(root, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
