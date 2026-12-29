// dsh-system-sweeper — 清道夫插件（本地只读巡检 + 仅过期临时件改名归档；绝不删除、不改阈值、不下单）
// 按用户初衷与红线：不删除（只改名 *.sweeper_archived_<时间>）、不双写、不抢前台不弹窗；跨会话任务只报告不执行。
import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { join, basename, relative, extname } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-system-sweeper'
export const inject = ['tools']

const out = {
  schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'], additionalProperties: false },
  render: (_a, v) => [{ type: 'text', text: v.result }],
}
const TEMP_RE = /^(?:_tmp_|_test_.*_tmp_|_ocr_cache_|_probe_)|\.tmp$/i
const SKIP_DIRS = new Set(['node_modules', '.git', '.dsh', '.vscode', 'dist', 'build', '__pycache__'])
const SECRET_RE = /(?:api[_-]?key|secret|access[_-]?token|refresh[_-]?token|password|pwd)\s*[:=]\s*["']?[A-Za-z0-9_\-]{12,}/i

export function apply(ctx, config = {}) {
  const dataDir = String(config.dataDir || join(homedir(), '.dsh', 'system-sweeper'))
  let localOverride = {}
  try { localOverride = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) || {} } catch {}
  const workspace = String(config.workspace || localOverride.workspace || process.cwd())
  const tasksFile = String(config.tasksFile || join(homedir(), '.dsh', 'taskbar-reminder', 'tasks.json'))
  const intervalMin = Number(config.intervalMin ?? 30)
  const staleDays = Number(config.staleDays ?? 3)
  const maxScanFiles = Number(config.maxScanFiles ?? 20000)
  const scanDepth = Number(config.scanDepth ?? 2)
  const heartbeatStaleMin = Number(config.heartbeatStaleMin ?? 180)
  const autoFixMax = Math.max(1, Math.min(500, Number(config.autoFixMax ?? 100)))
  const heartbeats = Array.isArray(config.heartbeats) ? config.heartbeats : [join(homedir(), '.dsh', 'taskbar-reminder', '_plugin_heartbeat.log')]
  const reportsDir = join(dataDir, 'reports')
  const ledger = join(dataDir, 'ledger.jsonl')
  const lastFile = join(dataDir, 'last.json')
  let lastSummary = null, scanning = false
  const nowIso = () => new Date().toISOString()
  const ensure = () => { try { mkdirSync(reportsDir, { recursive: true }) } catch {} }
  const beat = (m) => { try { ensure(); appendFileSync(join(dataDir, 'sweeper_heartbeat.log'), `${nowIso()} ${m}\n`, 'utf8') } catch {} }
  const sidOf = (exec) => String((exec && (exec.sessionId || (exec.session && exec.session.id) || (exec.agent && exec.agent.id))) || '')

  function walk(dir, depth, acc) {
    if (acc.length >= maxScanFiles) return
    let ents; try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    const subdirs = []
    for (const e of ents) {
      if (acc.length >= maxScanFiles) return
      const p = join(dir, e.name)
      if (e.isFile()) acc.push(p)
      else if (e.isDirectory() && depth > 0 && !SKIP_DIRS.has(e.name) && p !== dataDir) subdirs.push(p)
    }
    for (const d of subdirs) walk(d, depth - 1, acc)
  }

  function scan(exec = {}) {
    const sid = sidOf(exec)
    const findings = []
    let tasks = []
    try { const j = JSON.parse(readFileSync(tasksFile, 'utf8')); tasks = Array.isArray(j.tasks) ? j.tasks : [] } catch {}
    const live = tasks.filter((t) => t.status !== 'done')
    const otherRed = live.filter((t) => t.red && t.sessionId && String(t.sessionId) !== sid)
    if (otherRed.length) findings.push({ level: 'P1', category: '串话风险', title: `其他会话有 ${otherRed.length} 个未完成标红任务（本会话不得执行）`, samples: otherRed.slice(0, 8).map((t) => `${t.id}@${String(t.sessionId).slice(0, 16)}`), action: '使用 scope_tasks/scope_next，不要 taskbar_next' })
    const noOwner = live.filter((t) => !t.sessionId)
    if (noOwner.length) findings.push({ level: 'P2', category: '任务无归属', title: `${noOwner.length} 个任务无 sessionId（全局可见，可能历史遗留）`, samples: noOwner.slice(0, 8).map((t) => t.id), action: '确认归属后回填 sessionId' })
    const paused = live.filter((t) => t.status === 'paused' || (Number(t.fails) || 0) >= 2)
    if (paused.length) findings.push({ level: 'P2', category: '任务受阻', title: `${paused.length} 个任务 paused 或失败≥2`, samples: paused.slice(0, 8).map((t) => t.id), action: '查看进展，决定重开或归档' })
    const titleCount = new Map()
    for (const t of live) { const k = String(t.title || '').trim(); if (k) titleCount.set(k, (titleCount.get(k) || 0) + 1) }
    const dupTitles = [...titleCount.entries()].filter(([, n]) => n > 1)
    if (dupTitles.length) findings.push({ level: 'P2', category: '重复任务', title: `${dupTitles.length} 组同名未完成任务`, samples: dupTitles.slice(0, 5).map(([k, n]) => `${k.slice(0, 24)}×${n}`), action: '合并或 done 其一' })

    ensure()
    const files = []
    walk(workspace, scanDepth, files)
    const cutoff = Date.now() - staleDays * 86400e3
    const temp = [], oldTemp = []
    for (const f of files) {
      const b = basename(f)
      if (b.includes('.sweeper_archived_')) continue
      if (TEMP_RE.test(b)) {
        let st; try { st = statSync(f) } catch { continue }
        temp.push(f)
        if (st.mtimeMs < cutoff) oldTemp.push(f)
      }
    }
    if (temp.length) findings.push({ level: oldTemp.length ? 'P2' : 'P3', category: '临时垃圾', title: `workspace 下匹配临时文件 ${temp.length} 个（其中过期≥${staleDays}天 ${oldTemp.length} 个）`, samples: temp.slice(0, 10).map((f) => relative(workspace, f)), action: 'sweeper_clean(confirm=true) 改名归档过期件（不删除）' })

    for (const hb of heartbeats) {
      try {
        if (!existsSync(hb)) continue
        const ageMin = Math.round((Date.now() - statSync(hb).mtimeMs) / 60000)
        if (ageMin > heartbeatStaleMin) findings.push({ level: 'P2', category: '停滞心跳', title: `心跳文件 ${ageMin} 分钟未更新：${hb}`, samples: [basename(hb)], action: '检查对应任务是否停摆/需重启' })
      } catch {}
    }

    const secretHits = []
    let scannedText = 0
    for (const f of files) {
      if (scannedText >= 300) break
      const ext = extname(f).toLowerCase()
      if (!['.md', '.txt', '.log', '.jsonl'].includes(ext)) continue
      let st; try { st = statSync(f) } catch { continue }
      if (st.size > 300 * 1024) continue
      let txt; try { txt = readFileSync(f, 'utf8') } catch { continue }
      scannedText++
      if (SECRET_RE.test(txt)) secretHits.push(relative(workspace, f))
    }
    if (secretHits.length) findings.push({ level: 'P1', category: '疑似明文凭据', title: `发现 ${secretHits.length} 个文本文件疑似含明文凭据（不显示内容）`, samples: secretHits.slice(0, 10), action: '人工核对并改用密钥管理/脱敏，勿复制到聊天或云端' })

    const summary = { ranAt: nowIso(), workspace, dataDir, sessionId: sid, filesScanned: files.length, staleDays, counts: { P1: findings.filter((x) => x.level === 'P1').length, P2: findings.filter((x) => x.level === 'P2').length, P3: findings.filter((x) => x.level === 'P3').length }, findings, otherRedCount: otherRed.length, tempFiles: temp.length, oldTempFiles: oldTemp.length }
    const md = ['# 清道夫巡检报告', `- 时间：${summary.ranAt}`, `- 扫描工作区：${workspace}`, `- 扫描文件数：${files.length}`, `- 发现：P1=${summary.counts.P1} P2=${summary.counts.P2} P3=${summary.counts.P3}`, ''].concat(findings.length ? findings.map((f) => `## [${f.level}] ${f.category}：${f.title}\n- 样本：${(f.samples || []).join('、') || '—'}\n- 建议：${f.action}`) : ['## 干净：无异常']).join('\n')
    try {
      ensure()
      writeFileSync(join(reportsDir, 'latest.md'), md, 'utf8')
      writeFileSync(join(reportsDir, `sweeper_${summary.ranAt.replace(/[:.TZ-]/g, '').slice(0, 14)}.md`), md, 'utf8')
      writeFileSync(lastFile, JSON.stringify(summary, null, 2), 'utf8')
      appendFileSync(ledger, JSON.stringify({ ts: summary.ranAt, action: 'scan', P1: summary.counts.P1, P2: summary.counts.P2, P3: summary.counts.P3, tempFiles: temp.length, oldTempFiles: oldTemp.length }) + '\n', 'utf8')
    } catch {}
    lastSummary = summary
    return summary
  }

  function summaryText(s) {
    const lines = [`清道夫巡检 ${s.ranAt}｜扫描 ${s.filesScanned} 文件｜P1=${s.counts.P1} P2=${s.counts.P2} P3=${s.counts.P3}`, `报告：${join(reportsDir, 'latest.md')}`]
    for (const f of s.findings) lines.push(`[${f.level}] ${f.category}：${f.title}${f.samples && f.samples.length ? ' ｜ ' + f.samples.slice(0, 5).join('、') : ''} ｜ 建议：${f.action}`)
    if (!s.findings.length) lines.push('未发现异常：干净')
    return lines.join('\n')
  }

  function autoFixPass(exec = {}) {
    const sid = sidOf(exec)
    const before = scan(exec)
    const files = []
    walk(workspace, scanDepth, files)
    const cutoff = Date.now() - staleDays * 86400e3
    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '').slice(0, 14)
    const targets = []
    for (const f of files) {
      if (targets.length >= autoFixMax) break
      const b = basename(f)
      if (b.includes('.sweeper_archived_') || !TEMP_RE.test(b)) continue
      let st; try { st = statSync(f) } catch { continue }
      if (st.mtimeMs >= cutoff) continue
      targets.push(f)
    }
    const archived = []
    for (const f of targets) {
      try {
        let dest = `${f}.sweeper_archived_${stamp}`
        let n = 1
        while (existsSync(dest)) dest = `${f}.sweeper_archived_${stamp}_${n++}`
        renameSync(f, dest)
        archived.push(relative(workspace, dest))
      } catch (e) { archived.push(`FAILED ${relative(workspace, f)}: ${e.message}`) }
    }
    const after = scan(exec)
    const summary = {
      ranAt: nowIso(), action: 'autofix', workspace, sessionId: sid,
      before: { P1: before.counts.P1, P2: before.counts.P2, P3: before.counts.P3, tempFiles: before.tempFiles, oldTempFiles: before.oldTempFiles },
      fixed: { archivedTempFiles: archived.length },
      items: archived,
      after: { P1: after.counts.P1, P2: after.counts.P2, P3: after.counts.P3, tempFiles: after.tempFiles, oldTempFiles: after.oldTempFiles },
    }
    try {
      ensure()
      writeFileSync(join(reportsDir, 'latest_fix.md'),
        ['# 清道夫处置与复验报告', `- 时间：${summary.ranAt}`, `- 工作区：${workspace}`,
          `- 处置前：P1=${summary.before.P1} P2=${summary.before.P2} P3=${summary.before.P3}｜临时件 ${summary.before.tempFiles}（过期 ${summary.before.oldTempFiles}）`,
          `- 自动处置：过期临时文件改名归档 ${archived.length} 个（*.sweeper_archived_<时间>，绝不删除）`,
          `- 处置后：P1=${summary.after.P1} P2=${summary.after.P2} P3=${summary.after.P3}｜临时件 ${summary.after.tempFiles}（过期 ${summary.after.oldTempFiles}）`,
          `- 归档样本：${archived.slice(0, 10).join('、') || '—'}`, ''].join('\n'), 'utf8')
      appendFileSync(ledger, JSON.stringify({ ts: summary.ranAt, action: 'autofix', archived: archived.length, before: summary.before, after: summary.after }) + '\n', 'utf8')
    } catch {}
    lastSummary = after
    lastSummary.fix = summary
    return summary
  }

  function clean(confirm, limit) {
    const files = []
    walk(workspace, scanDepth, files)
    const cutoff = Date.now() - staleDays * 86400e3
    const targets = []
    for (const f of files) {
      if (targets.length >= limit) break
      const b = basename(f)
      if (b.includes('.sweeper_archived_') || !TEMP_RE.test(b)) continue
      let st; try { st = statSync(f) } catch { continue }
      if (st.mtimeMs >= cutoff) continue
      targets.push(f)
    }
    if (confirm !== true) return { dryRun: true, count: targets.length, samples: targets.slice(0, 10).map((f) => relative(workspace, f)), message: 'dry-run：未改任何文件；确认归档请传 confirm=true' }
    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '').slice(0, 14)
    const done = []
    for (const f of targets) {
      try {
        let dest = `${f}.sweeper_archived_${stamp}`
        let n = 1
        while (existsSync(dest)) dest = `${f}.sweeper_archived_${stamp}_${n++}`
        renameSync(f, dest)
        done.push(relative(workspace, dest))
      } catch (e) { done.push(`FAILED ${relative(workspace, f)}: ${e.message}`) }
    }
    try { ensure(); appendFileSync(ledger, JSON.stringify({ ts: nowIso(), action: 'clean', count: done.length, items: done }) + '\n', 'utf8') } catch {}
    return { dryRun: false, archived: done.length, items: done, message: '已改名归档（不删除）；还原只需去掉文件名 .sweeper_archived_* 后缀' }
  }

  try {
    const sp = ctx.get ? ctx.get('systemPrompt') : ctx.systemPrompt
    if (sp && typeof sp.section === 'function') {
      sp.section({
        name: 'system-sweeper', order: 50, title: '清道夫（dsh-system-sweeper）',
        text: '清道夫守则：①按用户初衷与红线巡检：不删除（只改名归档 *.sweeper_archived_<时间>）、不改生产阈值、不自动下单、不双写、不抢前台不弹窗；②发现问题必须按规矩实证处理，不能只报告等用户操作：可逆项（过期临时文件）自动改名归档（sweeper_fix/定时自动执行），处理后必须复扫验证并把前后对比写入 ~/.dsh/system-sweeper/reports/latest_fix.md 与 ledger.jsonl；③无法安全自动处理的项（如跨会话任务、疑似凭据、需要外部权限的）在报告中写明原因、责任方与最小动作，不越权；④跨会话/跨项目任务只报告、不在本会话执行；⑤周期巡检默认执行「扫描→自动处置→复扫」，只写报告文件与台账，不打扰用户；⑥报告路径 ~/.dsh/system-sweeper/reports/latest.md。',
      })
    }
  } catch {}
  beat(`APPLY workspace=${workspace} dataDir=${dataDir} intervalMin=${intervalMin}`)

  if (intervalMin > 0) {
    const timer = setInterval(() => {
      if (scanning) return
      scanning = true
      try {
        if (config.autoFix === false) { scan({ sessionId: null }); beat('AUTO_SCAN done') }
        else { const r = autoFixPass({ sessionId: null }); beat('AUTO_FIX done archived=' + r.fixed.archivedTempFiles) }
      } catch (e) { beat('AUTO_FIX err ' + e.message) }
      finally { scanning = false }
    }, intervalMin * 60000)
    if (typeof timer.unref === 'function') timer.unref()
  }
  try { lastSummary = JSON.parse(readFileSync(lastFile, 'utf8')) } catch {}

  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return
  const reg = (t) => ctx.tools.register(t)
  reg({ name: 'sweeper_scan', description: '清道夫只读巡检：扫描任务栏跨会话标红/无归属/重复/受阻、workspace 临时文件、心跳过期、疑似明文凭据；写报告 ~/.dsh/system-sweeper/reports/latest.md。不改文件不删除。', parameters: {}, output: out, async execute(_args, exec) { const s = scan(exec || {}); return { result: summaryText(s) } } })
  reg({ name: 'sweeper_clean', description: '清道夫安全清理：只对过期临时文件（_tmp_* / *.tmp / _test_*_tmp_*.db / _ocr_cache_* 等）改名归档为 *.sweeper_archived_<时间>，绝不删除；默认 dry-run，confirm=true 才执行，单次≤100。', parameters: { confirm: { type: 'boolean', description: 'true=真正改名归档（默认 dry-run）' }, limit: { type: 'number', description: '最多处理个数，默认20，≤100' } }, output: out, async execute(args = {}) { const lim = Math.max(1, Math.min(100, Number(args.limit || 20))); return { result: JSON.stringify(clean(args.confirm === true, lim)) } } })
  reg({ name: 'sweeper_status', description: '看清道夫最近一次巡检摘要与配置（只读）。', parameters: {}, output: out, async execute() { const s = lastSummary; return { result: s ? summaryText(s) : `尚无巡检记录；配置：workspace=${workspace} intervalMin=${intervalMin} staleDays=${staleDays}` } } })
  reg({ name: 'sweeper_fix', description: '清道夫处置与复验：扫描→按规矩自动处置可逆项（过期临时文件改名归档 *.sweeper_archived_<时间>，绝不删除、不动新鲜文件）→复扫验证→写 reports/latest_fix.md 与台账；无法安全自动处理的项列明原因与责任方。', parameters: {}, output: out, async execute(_args, exec) { const r = autoFixPass(exec || {}); return { result: `清道夫处置 ${r.ranAt}｜before(P1=${r.before.P1} P2=${r.before.P2} P3=${r.before.P3} temp=${r.before.tempFiles}/old=${r.before.oldTempFiles}) → after(P1=${r.after.P1} P2=${r.after.P2} P3=${r.after.P3} temp=${r.after.tempFiles}/old=${r.after.oldTempFiles})｜自动归档过期临时件 ${r.fixed.archivedTempFiles} 个（改名不删除）\n报告：${join(reportsDir, 'latest_fix.md')}` } } })
  beat('OK 3 tools registered')
}
