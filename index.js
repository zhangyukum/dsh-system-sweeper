// dsh-system-sweeper — 清道夫插件（巡检→根因→按规矩最小修复→复验→销项；绝不删除、不改阈值、不下单）
// 按用户初衷与红线：不删除（只改名 *.sweeper_archived_<时间>）、不双写、不抢前台不弹窗；跨会话任务只报告不执行。
import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync, renameSync } from 'node:fs'
import { join, basename, dirname, relative, extname } from 'node:path'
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

function hashStr(s) {
  let h = 2166136261
  const str = String(s || '')
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) }
  return (h >>> 0).toString(36)
}

export function apply(ctx, config = {}) {
  const dataDir = String(config.dataDir || join(homedir(), '.dsh', 'system-sweeper'))
  let localOverride = {}
  try { localOverride = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) || {} } catch {}
  const workspace = String(config.workspace || localOverride.workspace || process.cwd())
  const tasksFile = String(config.tasksFile || join(homedir(), '.dsh', 'taskbar-reminder', 'tasks.json'))
  const scheduleFile = String(config.scheduleFile || join(homedir(), '.dsh', 'autonomy-core', 'schedule.json'))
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

  const pad2 = (n) => String(n).padStart(2, '0')
  function todayTags() { const d = new Date(); const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; return { '{YYYYMMDD}': ymd, '{YYYY-MM-DD}': `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`, '{WORKSPACE}': workspace, '{DATA_DIR}': dataDir } }
  function verifyExists(verify) {
    try {
      let v = String(verify || '').trim()
      if (!v) return true
      for (const [k, val] of Object.entries(todayTags())) v = v.split(k).join(val)
      if (v.includes('*')) {
        const dir = dirname(v); const base = basename(v)
        if (!existsSync(dir)) return false
        const rx = new RegExp('^' + base.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
        return readdirSync(dir).some((n) => rx.test(n))
      }
      return existsSync(v)
    } catch { return true }
  }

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

  // 给每条 finding 补齐机器可读字段：根因 / 规则依据 / 最小动作 / 权限 / 执行状态 / 复验读数 / 结论状态
  function enrich(f) {
    const cat = f.category
    const id = 'f_' + hashStr(cat + '|' + f.title)
    let root_cause = f.root_cause || ''
    let rule_basis = '清道夫守则 / 会话隔离铁律'
    let permission = 'report_only'
    let minimal_action = f.action || ''
    let owner_session = 'current'
    if (cat === '串话风险') { root_cause = root_cause || '其他会话的未完成标红任务属于该会话主线，本会话不得执行'; rule_basis = '会话隔离铁律（AGENTS §十六 / L0 §4）'; minimal_action = '在对应会话处理；本会话用 scope_tasks/scope_next，不用 taskbar_next'; owner_session = 'other' }
    else if (cat === '任务无归属') { root_cause = root_cause || '任务创建时未写入 sessionId（历史遗留/旧版工具）'; rule_basis = '任务栏挂账规则 + 会话隔离'; permission = 'confirm'; minimal_action = '确认归属后用 taskbar_update 回填 sessionId，或保留为全局任务'; owner_session = 'global' }
    else if (cat === '任务受阻') { root_cause = root_cause || '任务连续失败≥2次或已暂停，等待人工意见'; rule_basis = '任务栏规则（连续3次无进展暂停）'; permission = 'confirm'; minimal_action = '查看进展后决定 reopen 或归档' ; owner_session = 'current' }
    else if (cat === '重复任务') { root_cause = root_cause || '同名未完成任务重复挂账'; rule_basis = '任务栏规则（去重、不重复干活）'; permission = 'confirm'; minimal_action = '合并或 done 其一' }
    else if (cat === '临时垃圾') {
      const oldN = Number(f._oldTemp || 0); const allN = Number(f._tempFiles || 0)
      if (oldN > 0) { root_cause = `过期≥${staleDays} 天的临时文件堆积`; rule_basis = '清道夫守则②（可逆项自动改名归档，不删除）'; permission = 'auto'; minimal_action = `改名归档过期临时件（*.sweeper_archived_<时间>），单次≤${autoFixMax}，绝不删除` }
      else { root_cause = `临时文件均未满 ${staleDays} 天（${allN} 个），仍在有效使用窗口`; rule_basis = '清道夫守则②（只归档过期件，正在用的不动）'; permission = 'report_only'; minimal_action = '未过期，暂不归档；到期后自动处置' }
    }
    else if (cat === '停滞心跳') {
      if (f._freshTasks) { root_cause = '心跳文件非实时：tasks.json 最近仍有更新（插件功能在，只是心跳未每次刷新）'; rule_basis = '清道夫守则③（无法安全自动处理的写明原因、责任方与最小动作）'; permission = 'report_only'; minimal_action = '派单给对应插件：每次工具调用/固定间隔刷新心跳（任务栏插件可在 taskbar_add/update 时写心跳）' }
      else { root_cause = '心跳文件长时间未更新，对应插件可能停摆'; rule_basis = '清道夫守则③'; permission = 'report_only'; minimal_action = '检查对应任务/进程是否停摆，必要时重启插件' }
    }
    else if (cat === '疑似明文凭据') { root_cause = '文本文件疑似含明文凭据（不显示内容）'; rule_basis = '安全红线（凭据不进聊天/记忆/仓库）'; permission = 'report_only'; minimal_action = '人工确认真实性并迁移到密钥管理/环境变量/脱敏，勿复制内容' }
    else if (cat === '产物缺失') { root_cause = '自动任务未成功执行或错过调度窗口，verify 产物未生成'; rule_basis = '自治调度/产物级验收门禁（不改 thresholds）'; permission = 'report_only'; minimal_action = '重跑该任务或补采，并验证下一交易日产物' }
    return {
      id, level: f.level, category: cat, title: f.title,
      evidence: (f.samples || []).slice(0, 8).join('；') || '—',
      samples: f.samples || [],
      root_cause, rule_basis, minimal_action, permission, owner_session,
      executed: false, verify_reading: null, resolution_status: 'open',
      action: minimal_action,
    }
  }

  // 只读扫描：任务栏 + 临时文件 + 心跳 + 疑似凭据 + 调度产物缺失
  function scanRaw(exec = {}) {
    const sid = sidOf(exec)
    const raw = []
    let tasks = []
    try { const j = JSON.parse(readFileSync(tasksFile, 'utf8')); tasks = Array.isArray(j.tasks) ? j.tasks : [] } catch {}
    let tasksMtime = 0
    try { tasksMtime = statSync(tasksFile).mtimeMs } catch {}
    const live = tasks.filter((t) => t.status !== 'done')
    const otherRed = live.filter((t) => t.red && t.sessionId && String(t.sessionId) !== sid)
    if (otherRed.length) raw.push({ level: 'P1', category: '串话风险', title: `其他会话有 ${otherRed.length} 个未完成标红任务（本会话不得执行）`, samples: otherRed.slice(0, 8).map((t) => `${t.id}@${String(t.sessionId).slice(0, 16)}`), action: '使用 scope_tasks/scope_next，不要 taskbar_next' })
    const noOwner = live.filter((t) => !t.sessionId)
    if (noOwner.length) raw.push({ level: 'P2', category: '任务无归属', title: `${noOwner.length} 个任务无 sessionId（全局可见，可能历史遗留）`, samples: noOwner.slice(0, 8).map((t) => t.id), action: '确认归属后回填 sessionId' })
    const paused = live.filter((t) => t.status === 'paused' || (Number(t.fails) || 0) >= 2)
    if (paused.length) raw.push({ level: 'P2', category: '任务受阻', title: `${paused.length} 个任务 paused 或失败≥2`, samples: paused.slice(0, 8).map((t) => t.id), action: '查看进展，决定重开或归档' })
    const titleCount = new Map()
    for (const t of live) { const k = String(t.title || '').trim(); if (k) titleCount.set(k, (titleCount.get(k) || 0) + 1) }
    const dupTitles = [...titleCount.entries()].filter(([, n]) => n > 1)
    if (dupTitles.length) raw.push({ level: 'P2', category: '重复任务', title: `${dupTitles.length} 组同名未完成任务`, samples: dupTitles.slice(0, 5).map(([k, n]) => `${k.slice(0, 24)}×${n}`), action: '合并或 done 其一' })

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
    if (temp.length) raw.push({ level: oldTemp.length ? 'P2' : 'P3', category: '临时垃圾', title: `workspace 下匹配临时文件 ${temp.length} 个（其中过期≥${staleDays}天 ${oldTemp.length} 个）`, samples: temp.slice(0, 10).map((f) => relative(workspace, f)), action: 'sweeper_clean(confirm=true) 改名归档过期件（不删除）', _tempFiles: temp.length, _oldTemp: oldTemp.length })

    for (const hb of heartbeats) {
      try {
        if (!existsSync(hb)) continue
        const ageMin = Math.round((Date.now() - statSync(hb).mtimeMs) / 60000)
        if (ageMin > heartbeatStaleMin) {
          const freshTasks = tasksMtime > statSync(hb).mtimeMs
          const note = freshTasks ? '（tasks.json 更新时间更近 → 心跳非实时，插件功能在）' : ''
          raw.push({ level: 'P2', category: '停滞心跳', title: `心跳文件 ${ageMin} 分钟未更新：${hb}${note}`, samples: [basename(hb)], action: freshTasks ? '派单给对应插件：每次工具调用刷新心跳' : '检查对应任务是否停摆/需重启', _freshTasks: freshTasks })
        }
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
    if (secretHits.length) raw.push({ level: 'P1', category: '疑似明文凭据', title: `发现 ${secretHits.length} 个文本文件疑似含明文凭据（不显示内容）`, samples: secretHits.slice(0, 10), action: '人工核对并改用密钥管理/脱敏，勿复制到聊天或云端' })

    // 调度产物缺失（读 autonomy-core schedule.json，只读不执行）
    let scheduleChecked = 0
    try {
      if (existsSync(scheduleFile)) {
        const sj = JSON.parse(readFileSync(scheduleFile, 'utf8'))
        const stasks = Array.isArray(sj.tasks) ? sj.tasks : (Array.isArray(sj) ? sj : [])
        const missing = []
        for (const t of stasks) {
          if (!t || t.enabled === false || !t.verify) continue
          scheduleChecked++
          if (!verifyExists(t.verify)) missing.push(t)
        }
        if (missing.length) raw.push({ level: 'P2', category: '产物缺失', title: `${missing.length} 个自动任务 verify 产物未生成/已缺失`, samples: missing.slice(0, 8).map((t) => `${t.id}→${String(t.verify).split(/[\\/]/).pop()}`), action: '重跑该任务/补采并验证下一交易日产物', _missing: missing.map((t) => t.id) })
      }
    } catch {}
    return { raw, sid, files, temp, oldTemp, tasks, otherRed, scheduleChecked }
  }

  function renderMd(summary) {
    const md = ['# 清道夫巡检报告', `- 时间：${summary.ranAt}`, `- 扫描工作区：${workspace}`, `- 扫描文件数：${summary.filesScanned}`, `- 发现：P1=${summary.counts.P1} P2=${summary.counts.P2} P3=${summary.counts.P3}`, '']
    if (!summary.findings.length) md.push('## 干净：无异常')
    for (const f of summary.findings) {
      md.push(`## [${f.level}] ${f.category}：${f.title}`)
      md.push(`- 编号：${f.id}`)
      md.push(`- 样本：${(f.samples || []).join('、') || '—'}`)
      md.push(`- 根因：${f.root_cause}`)
      md.push(`- 规则依据：${f.rule_basis}`)
      md.push(`- 最小动作：${f.minimal_action}`)
      md.push(`- 权限：${f.permission}｜负责人：${f.owner_session}｜执行：${f.executed ? '已执行' : '未执行'}｜状态：${f.resolution_status}`)
      if (f.verify_reading) md.push(`- 复验读数：${f.verify_reading}`)
      md.push('')
    }
    return md.join('\n')
  }

  function scan(exec = {}) {
    const r = scanRaw(exec)
    const findings = r.raw.map(enrich)
    const counts = { P1: findings.filter((x) => x.level === 'P1').length, P2: findings.filter((x) => x.level === 'P2').length, P3: findings.filter((x) => x.level === 'P3').length }
    const summary = { ranAt: nowIso(), workspace, dataDir, sessionId: r.sid, filesScanned: r.files.length, staleDays, counts, findings, otherRedCount: r.otherRed.length, tempFiles: r.temp.length, oldTempFiles: r.oldTemp.length, scheduleChecked: r.scheduleChecked }
    try {
      ensure()
      writeFileSync(join(reportsDir, 'latest.md'), renderMd(summary), 'utf8')
      writeFileSync(join(reportsDir, `sweeper_${summary.ranAt.replace(/[:.TZ-]/g, '').slice(0, 14)}.md`), renderMd(summary), 'utf8')
      writeFileSync(lastFile, JSON.stringify(summary, null, 2), 'utf8')
      appendFileSync(ledger, JSON.stringify({ ts: summary.ranAt, action: 'scan', P1: counts.P1, P2: counts.P2, P3: counts.P3, tempFiles: r.temp.length, oldTempFiles: r.oldTemp.length }) + '\n', 'utf8')
    } catch {}
    lastSummary = summary
    return summary
  }

  function summaryText(s) {
    const lines = [`清道夫巡检 ${s.ranAt}｜扫描 ${s.filesScanned} 文件｜P1=${s.counts.P1} P2=${s.counts.P2} P3=${s.counts.P3}`, `报告：${join(reportsDir, 'latest.md')}`]
    for (const f of s.findings) lines.push(`[${f.level}] ${f.category}：${f.title}${f.samples && f.samples.length ? ' ｜ ' + f.samples.slice(0, 5).join('、') : ''} ｜ 权限=${f.permission}｜状态=${f.resolution_status} ｜ 建议：${f.minimal_action}`)
    if (!s.findings.length) lines.push('未发现异常：干净')
    return lines.join('\n')
  }

  function archiveOldTemp(exec = {}, max) {
    const files = []
    walk(workspace, scanDepth, files)
    const cutoff = Date.now() - staleDays * 86400e3
    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '').slice(0, 14)
    const lim = Math.max(1, Math.min(500, Number(max || autoFixMax)))
    const targets = []
    for (const f of files) {
      if (targets.length >= lim) break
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
    return archived
  }

  function autoFixPass(exec = {}) {
    const sid = sidOf(exec)
    const before = scan(exec)
    const archived = archiveOldTemp(exec, autoFixMax)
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
          `- 归档样本：${archived.slice(0, 10).join('、') || '—'}`,
          `- 未自动处理的项：见 reports/latest.md（含根因/规则依据/最小动作/权限）`, ''].join('\n'), 'utf8')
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

  // sweeper_handle：按 finding 的权限判定——auto 自动执行并复验；confirm 需确认；report_only 说明规则依据与最小动作
  function handle(args = {}, exec = {}) {
    const s = scan(exec)
    const fid = String(args.finding_id || args.id || args.category || '').trim()
    if (!fid) {
      const list = s.findings.map((f) => ({ id: f.id, level: f.level, category: f.category, permission: f.permission, resolution_status: f.resolution_status, minimal_action: f.minimal_action }))
      const ledgerMd = ['# 清道夫处置台账（按权限三分类）', `- 时间：${s.ranAt}`, `- 全部：${list.length} 条`, '', '## 已解决（auto 执行并复验）', ...(list.filter((x) => x.resolution_status === 'resolved').map((x) => `- [${x.level}] ${x.category} ${x.id}：${x.minimal_action}`).concat(['（暂无）'])), '', '## 待确认（confirm）', ...(list.filter((x) => x.permission === 'confirm').map((x) => `- [${x.level}] ${x.category} ${x.id}：${x.minimal_action}`).concat(['（暂无）'])), '', '## 只报告/自动可处置提示（report_only/auto）', ...(list.filter((x) => x.permission !== 'confirm' && x.resolution_status !== 'resolved').map((x) => `- [${x.level}] ${x.category} ${x.id}（${x.permission}）：${x.minimal_action}`).concat(['（暂无）']))].join('\n')
      try { ensure(); writeFileSync(join(reportsDir, 'latest_handle.md'), ledgerMd, 'utf8'); appendFileSync(ledger, JSON.stringify({ ts: s.ranAt, action: 'handle_list', total: list.length, confirm: list.filter((x) => x.permission === 'confirm').length, report_only: list.filter((x) => x.permission === 'report_only').length, auto: list.filter((x) => x.permission === 'auto').length }) + '\n', 'utf8') } catch {}
      return { ok: true, mode: 'list', total: list.length, findings: list, report: join(reportsDir, 'latest_handle.md'), summary: s }
    }
    const f = s.findings.find((x) => x.id === fid || x.category === fid)
    if (!f) return { ok: false, error: '未找到 finding：' + fid + '（可用 sweeper_handle 不带参数查看清单）' }
    let outcome = null
    if (f.permission === 'auto') {
      if (f.category === '临时垃圾') {
        const r = autoFixPass(exec)
        const after = scan(exec)
        const rem = after.oldTempFiles
        f.executed = true
        f.verify_reading = `过期临时文件 ${r.before.oldTempFiles}→${rem}；改名归档 ${r.fixed.archivedTempFiles} 个（不删除）；复扫 P1=${after.counts.P1} P2=${after.counts.P2} P3=${after.counts.P3}`
        f.resolution_status = rem === 0 ? 'resolved' : 'open'
        outcome = { action: 'executed', resolved: rem === 0, archived: r.fixed.archivedTempFiles, items: r.items }
      } else {
        outcome = { action: 'not_implemented', message: '该类 auto 动作未定义，按只读处理' }
      }
    } else if (f.permission === 'confirm') {
      if (args.confirm === true && f.category === '临时垃圾') {
        const items = archiveOldTemp(exec, args.limit || 100)
        const after = scan(exec)
        f.executed = true; f.verify_reading = `已归档 ${items.length} 个；复扫过期临时件=${after.oldTempFiles}`; f.resolution_status = after.oldTempFiles === 0 ? 'resolved' : 'open'
        outcome = { action: 'executed_after_confirm', archived: items.length }
      } else {
        outcome = { action: 'needs_confirm', message: '需人工确认（confirm=true 可执行的最小动作有限）：' + f.minimal_action }
      }
    } else {
      outcome = { action: 'report_only', message: '权限外/只报告：' + f.rule_basis + '；最小动作：' + f.minimal_action }
    }
    try {
      ensure()
      writeFileSync(join(reportsDir, 'latest_handle.md'), ['# 清道夫单条处置', `- 时间：${nowIso()}`, `- finding：${f.id} [${f.level}] ${f.category}：${f.title}`, `- 根因：${f.root_cause}`, `- 规则依据：${f.rule_basis}`, `- 最小动作：${f.minimal_action}`, `- 权限：${f.permission}｜执行：${f.executed}｜状态：${f.resolution_status}`, `- 复验读数：${f.verify_reading || '—'}`, `- 结果：${JSON.stringify(outcome)}`, ''].join('\n'), 'utf8')
      appendFileSync(ledger, JSON.stringify({ ts: nowIso(), action: 'handle', finding: f.id, category: f.category, permission: f.permission, executed: f.executed, resolution_status: f.resolution_status, outcome }) + '\n', 'utf8')
    } catch {}
    return { ok: true, mode: 'one', finding: f, outcome, report: join(reportsDir, 'latest_handle.md') }
  }

  try {
    const sp = ctx.get ? ctx.get('systemPrompt') : ctx.systemPrompt
    if (sp && typeof sp.section === 'function') {
      sp.section({
        name: 'system-sweeper', order: 50, title: '清道夫（dsh-system-sweeper）',
        text: '清道夫守则：①按用户初衷与红线巡检：不删除（只改名归档 *.sweeper_archived_<时间>）、不改生产阈值、不自动下单、不双写、不抢前台不弹窗；②发现问题必须按规矩实证处理，不能只报告等用户操作：每条 finding 带 根因/规则依据/最小动作/权限(auto|confirm|report_only)/执行状态/复验读数/结论状态；可逆项（过期临时文件）自动改名归档（sweeper_fix/定时自动执行），处理后必须复扫验证并把前后对比写入 ~/.dsh/system-sweeper/reports/latest_fix.md 与 ledger.jsonl；③无法安全自动处理的项（跨会话任务、疑似凭据、需外部权限、改阈值）写明原因、责任方与最小动作，不越权；④跨会话/跨项目任务只报告、不在本会话执行；⑤周期巡检默认执行「扫描→自动处置→复扫」，只写报告文件与台账，不打扰用户；⑥单条处置用 sweeper_handle(finding_id)（不带参数看三分类台账 latest_handle.md）；⑦报告路径 ~/.dsh/system-sweeper/reports/latest.md。',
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
  reg({ name: 'sweeper_scan', description: '清道夫只读巡检：扫描任务栏跨会话标红/无归属/重复/受阻、workspace 临时文件、心跳过期（区分停摆与心跳非实时）、疑似明文凭据、调度产物缺失；每条 finding 带根因/规则依据/最小动作/权限/状态；写报告 ~/.dsh/system-sweeper/reports/latest.md。不改文件不删除。', parameters: {}, output: out, async execute(_args, exec) { const s = scan(exec || {}); return { result: summaryText(s) } } })
  reg({ name: 'sweeper_clean', description: '清道夫安全清理：只对过期临时文件（_tmp_* / *.tmp / _test_*_tmp_*.db / _ocr_cache_* 等）改名归档为 *.sweeper_archived_<时间>，绝不删除；默认 dry-run，confirm=true 才执行，单次≤100。', parameters: { confirm: { type: 'boolean', description: 'true=真正改名归档（默认 dry-run）' }, limit: { type: 'number', description: '最多处理个数，默认20，≤100' } }, output: out, async execute(args = {}) { const lim = Math.max(1, Math.min(100, Number(args.limit || 20))); return { result: JSON.stringify(clean(args.confirm === true, lim)) } } })
  reg({ name: 'sweeper_status', description: '看清道夫最近一次巡检摘要与配置（只读）。', parameters: {}, output: out, async execute() { const s = lastSummary; return { result: s ? summaryText(s) : `尚无巡检记录；配置：workspace=${workspace} intervalMin=${intervalMin} staleDays=${staleDays}` } } })
  reg({ name: 'sweeper_fix', description: '清道夫处置与复验：扫描→按规矩自动处置可逆项（过期临时文件改名归档 *.sweeper_archived_<时间>，绝不删除、不动新鲜文件）→复扫验证→写 reports/latest_fix.md 与台账；无法安全自动处理的项列明原因与责任方。', parameters: {}, output: out, async execute(_args, exec) { const r = autoFixPass(exec || {}); return { result: `清道夫处置 ${r.ranAt}｜before(P1=${r.before.P1} P2=${r.before.P2} P3=${r.before.P3} temp=${r.before.tempFiles}/old=${r.before.oldTempFiles}) → after(P1=${r.after.P1} P2=${r.after.P2} P3=${r.after.P3} temp=${r.after.tempFiles}/old=${r.after.oldTempFiles})｜自动归档过期临时件 ${r.fixed.archivedTempFiles} 个（改名不删除）\n报告：${join(reportsDir, 'latest_fix.md')}` } } })
  reg({ name: 'sweeper_handle', description: '清道夫单条处置：不带 finding_id 返回三分类台账（已解决/待确认/只报告）；传 finding_id 或 category 按权限判定——auto 自动执行可逆修复并复验（如过期临时文件改名归档）→ 写复验读数与状态；confirm 需人工确认；report_only 说明规则依据与最小动作不越权。台账写 reports/latest_handle.md 与 ledger.jsonl。', parameters: { finding_id: { type: 'string', description: 'finding 编号（sweeper_scan 输出里的 id，或 category 名如 临时垃圾）' }, confirm: { type: 'boolean', description: 'confirm 类是否确认执行（默认 false）' }, limit: { type: 'number', description: '可选的单次上限' } }, output: out, async execute(args = {}, exec) { const r = handle(args || {}, exec || {}); return { result: r.ok === false ? ('清道夫处置失败：' + r.error) : JSON.stringify(r.mode === 'list' ? { mode: 'list', total: r.total, findings: r.findings, report: r.report } : { mode: 'one', finding: r.finding, outcome: r.outcome, report: r.report }, null, 2) } } })
  beat('OK 5 tools registered (sweeper_scan/sweeper_clean/sweeper_status/sweeper_fix/sweeper_handle)')
}
