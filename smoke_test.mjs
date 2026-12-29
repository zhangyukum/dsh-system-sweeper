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
apply(ctx, { workspace: ws, dataDir: data, tasksFile, intervalMin: 0, staleDays: 3, heartbeats: [hb], heartbeatStaleMin: 180 })
const exec = { sessionId: 'sess-own-cf48293d' }
let pass = 0, fail = 0
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m) } }

ok(name === 'dsh-system-sweeper', 'name')
ok(Object.keys(tools).length === 4, '4 tools: ' + Object.keys(tools).join(','))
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

console.log(`SMOKE ${fail ? 'FAIL' : 'PASS'} pass=${pass} fail=${fail}`)
try { rmSync(root, { recursive: true, force: true }) } catch {}
process.exit(fail ? 1 : 0)
