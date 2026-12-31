// dsh-system-sweeper — 清道夫插件（巡检→根因→按规矩最小修复→复验→销项；绝不删除、不改阈值、不下单）
// 按用户初衷与红线：不删除（只改名 *.sweeper_archived_<时间>）、不双写、不抢前台不弹窗；跨会话任务只报告不执行。
import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, writeFileSync, appendFileSync, renameSync, copyFileSync, cpSync } from 'node:fs'
import { join, basename, dirname, relative, extname, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'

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
  const rulesFile = String(config.rulesFile || join(dataDir, 'rules.json'))
  const doctorFile = String(config.doctorFile || join(dataDir, 'doctor.json'))
  const intervalMin = Number(config.intervalMin ?? 30)
  const staleDays = Number(config.staleDays ?? 3)
  const conclusionStaleDays = Number(config.conclusionStaleDays ?? 7)
  const conclusionRe = /^(?:(?!\.sweeper_archived_).)*?(?:最新|结论)(?:[_.].*)?\.md$/i
  const maxScanFiles = Number(config.maxScanFiles ?? 20000)
  const scanDepth = Number(config.scanDepth ?? 2)
  const heartbeatStaleMin = Number(config.heartbeatStaleMin ?? 180)
  const autoFixMax = Math.max(1, Math.min(500, Number(config.autoFixMax ?? 100)))
  const repairTimeoutMs = Math.max(1000, Math.min(600000, Number(config.repairTimeoutMs ?? 120000)))
  const heartbeats = Array.isArray(config.heartbeats) ? config.heartbeats : [join(homedir(), '.dsh', 'taskbar-reminder', '_plugin_heartbeat.log')]
  const reportsDir = join(dataDir, 'reports')
  const backupDir = join(dataDir, 'backups')
  const ledger = join(dataDir, 'ledger.jsonl')
  const lastFile = join(dataDir, 'last.json')
  let lastSummary = null, scanning = false
  const nowIso = () => new Date().toISOString()
  const ensure = () => { try { mkdirSync(reportsDir, { recursive: true }) } catch {} }
  const beat = (m) => { try { ensure(); appendFileSync(join(dataDir, 'sweeper_heartbeat.log'), `${nowIso()} ${m}\n`, 'utf8') } catch {} }
  const sidOf = (exec) => String((exec && (exec.sessionId || (exec.session && exec.session.id) || (exec.agent && exec.agent.id))) || '')
  const pad2 = (n) => String(n).padStart(2, '0')

  function loadDoctor() {
    try { const j = JSON.parse(readFileSync(doctorFile, 'utf8')); return (j && typeof j === 'object') ? j : {} } catch { return {} }
  }
  function localDay() { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}` }
  function safeText(s) {
    return String(s || '').replace(/\r?\n/g, ' ⏎ ').replace(/(api[_-]?key|secret|access[_-]?token|refresh[_-]?token|password|pwd)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]').slice(0, 260)
  }
  function pathWithin(p, root) {
    const a = resolve(p), b = resolve(root)
    const cmp = (s) => process.platform === 'win32' ? s.toLowerCase() : s
    const bb = cmp(b), aa = cmp(a)
    return aa === bb || aa.startsWith(bb.endsWith(sep) ? bb : bb + sep)
  }
  function repairRoots() {
    const pol = loadDoctor()
    const extra = [...(Array.isArray(config.repairRoots) ? config.repairRoots : []), ...(Array.isArray(pol.trustedRepairRoots) ? pol.trustedRepairRoots : [])]
    return [...new Set([workspace, dataDir, ...extra].map((x) => { try { return resolve(String(x)) } catch { return '' } }).filter(Boolean))]
  }
  function resolveCmd(cmd) {
    const c = String(cmd || 'node').trim()
    const pol = loadDoctor()
    if (c === 'node') return process.execPath
    if (c === 'python' || c === 'python3' || c === 'pythonw') return String(pol.pythonExe || config.pythonExe || c)
    if (c === 'pwsh' || c === 'powershell') return String(pol.pwshExe || config.pwshExe || c)
    return c
  }
  function runConfiguredCommand(spec, timeoutDefault) {
    const s = spec && typeof spec === 'object' ? spec : {}
    const rawArgs = Array.isArray(s.args) ? s.args.map(String) : []
    const cwd = resolve(String(s.cwd || workspace))
    if (!existsSync(cwd)) return { ok: false, exitCode: null, output: '', error: 'cwd 不存在: ' + cwd }
    if (!rawArgs.length) return { ok: false, exitCode: null, output: '', error: '缺少 args（首个参数须为脚本路径）' }
    if (rawArgs[0].startsWith('-')) return { ok: false, exitCode: null, output: '', error: '首个参数必须是脚本路径，禁止 -e/-c 内联代码' }
    const scriptPath = resolve(cwd, rawArgs[0])
    if (!existsSync(scriptPath)) return { ok: false, exitCode: null, output: '', error: '脚本不存在: ' + scriptPath }
    if (!repairRoots().some((r) => pathWithin(scriptPath, r))) return { ok: false, exitCode: null, output: '', error: '脚本不在允许修复根目录内: ' + scriptPath }
    const exe = resolveCmd(s.command || 'node')
    const timeout = Math.max(1000, Math.min(600000, Number(s.timeoutMs ?? timeoutDefault ?? repairTimeoutMs)))
    let res
    try { res = spawnSync(exe, rawArgs, { cwd, timeout, windowsHide: true, shell: false, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }) }
    catch (e) { return { ok: false, exitCode: null, output: '', error: 'spawn 失败: ' + String(e && e.message || e) } }
    const status = res.status != null ? res.status : null
    const output = safeText(`${res.stdout || ''}${res.stderr || ''}`)
    return { ok: !res.error && status === 0, exitCode: status, signal: res.signal || null, output, error: res.error ? String(res.error.message || res.error) : '' }
  }
  function hasRepair(rule) {
    const r = rule && rule.repair
    if (!r || typeof r !== 'object') return false
    return r.kind === 'command' || r.kind === 'run' || (!r.kind && (r.command || r.args))
  }
  function effectivePermission(rule) {
    let p = ['auto', 'confirm', 'report_only'].includes(rule && rule.permission) ? rule.permission : 'report_only'
    if (p === 'auto' && rule.type !== 'temp_archive' && !hasRepair(rule)) return 'confirm'
    if (p === 'auto' && rule.type === 'forbidden') return 'confirm'
    return p
  }
  function findRuleById(list, fid) {
    let rule = list.find((x) => String((x && x.id) || '') === String(fid))
    if (!rule && /^rule_\d+$/.test(String(fid))) rule = list[Number(String(fid).split('_')[1]) - 1]
    return rule
  }
  function backupForRule(rule, repair) {
    let srcs = Array.isArray(repair && repair.backup) ? repair.backup.map(String) : []
    if (!srcs.length && ['file_fresh', 'file_exists'].includes(rule.type) && rule.path) srcs = [String(rule.path)]
    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '')
    const made = []
    for (const s of srcs) {
      const p = resolve(String(s))
      if (!existsSync(p)) continue
      if (!repairRoots().some((r) => pathWithin(p, r))) return { ok: false, error: '备份目标不在允许修复根目录内: ' + p, made }
      try {
        const destDir = join(backupDir, stamp); mkdirSync(destDir, { recursive: true })
        const dest = join(destDir, `${made.length}_${basename(p).replace(/[^\w.\-]/g, '_')}_${hashStr(p)}`)
        const st = statSync(p)
        if (st.isDirectory()) cpSync(p, dest, { recursive: true })
        else copyFileSync(p, dest)
        made.push({ from: p, to: dest })
      } catch (e) { return { ok: false, error: '备份失败: ' + String(e && e.message || e), made } }
    }
    return { ok: true, made }
  }
  function executeRuleRepair(rule) {
    if (!rule) return { ok: false, kind: 'none', output: '', error: '规则不存在' }
    if (rule.type === 'temp_archive') {
      const items = archiveRuleTemp(rule)
      const ok = !items.some((x) => String(x).startsWith('FAILED'))
      return { ok, kind: 'archive', items, output: `改名归档 ${items.filter((x) => !String(x).startsWith('FAILED')).length} 个（不删除）`, backup: [] }
    }
    if (!hasRepair(rule)) return { ok: false, kind: 'none', output: '', error: '未定义可执行的修复动作（repair）' }
    const repair = rule.repair || {}
    const bk = backupForRule(rule, repair)
    if (!bk.ok) return { ok: false, kind: 'command', output: '', error: bk.error, backup: bk.made }
    const r = runConfiguredCommand(repair, repairTimeoutMs)
    return { ok: r.ok, kind: 'command', exitCode: r.exitCode, output: r.output, error: r.error, backup: bk.made }
  }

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
    else if (cat === '过期结论') { root_cause = `结论/最新报告文件超过 ${conclusionStaleDays} 天未更新，可能不再反映当前事实`; rule_basis = '用户要求：清道夫检查「过期结论」并提示复核'; permission = 'confirm'; minimal_action = '复核该结论是否仍成立，必要时重跑并更新文档' }
    else if (cat === '规则违规') {
      root_cause = root_cause || '不符合用户为该目标项目设定的要求/规矩'
      rule_basis = f._ruleBasis || rule_basis
      permission = ['auto', 'confirm', 'report_only'].includes(f._perm) ? f._perm : 'report_only'
      minimal_action = f._minAction || minimal_action
      owner_session = f._owner || 'current'
    }
    return {
      id, level: f.level, category: cat, title: f.title,
      evidence: (f.samples || []).slice(0, 8).join('；') || '—',
      samples: f.samples || [],
      root_cause, rule_basis, minimal_action, permission, owner_session,
      executed: false, verify_reading: null, resolution_status: 'open',
      rule_id: f._ruleId || null,
      goal_id: f._goalId || null,
      repair_defined: !!(f._ruleId && f._hasRepair),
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

    // 过期结论：workspace 内「最新/结论」类 .md 超过 conclusionStaleDays 天未更新
    try {
      const oldConc = []
      const concCut = Date.now() - conclusionStaleDays * 86400e3
      for (const f of files) {
        const b = basename(f)
        if (b.includes('.sweeper_archived_') || extname(f).toLowerCase() !== '.md' || !conclusionRe.test(b)) continue
        let st; try { st = statSync(f) } catch { continue }
        if (st.mtimeMs < concCut) oldConc.push(relative(workspace, f))
      }
      if (oldConc.length) raw.push({ level: 'P2', category: '过期结论', title: `发现 ${oldConc.length} 个「最新/结论」类文档超过 ${conclusionStaleDays} 天未更新`, samples: oldConc.slice(0, 10), action: '复核该结论是否仍成立，必要时重跑并更新文档' })
    } catch {}

    // 用户要求/规矩/设计/目的驱动的规则引擎（rules.json，每条规则可指向目标项目）
    let rulesChecked = 0
    let ruleResults = []
    let goalDefs = []
    let projectName = ''
    try {
      if (existsSync(rulesFile)) {
        const rj = JSON.parse(readFileSync(rulesFile, 'utf8'))
        const rules = Array.isArray(rj.rules) ? rj.rules : (Array.isArray(rj) ? rj : [])
        projectName = String(rj.project || (Array.isArray(rj) ? '' : rj.project) || '')
        goalDefs = Array.isArray(rj.goals) ? rj.goals : []
        for (const rule of rules) {
          if (!rule || typeof rule !== 'object' || !rule.type) continue
          rulesChecked++
          const rid = String(rule.id || ('rule_' + rulesChecked))
          const nm = String(rule.name || rid)
          const permEff = effectivePermission(rule)
          let violated = false
          const mk = (level, title, samples, extra) => {
            violated = true
            const e = Object.assign({ level: level || rule.level || 'P2', category: '规则违规', title: `规则「${nm}」：${title}`, samples: samples || [], action: rule.minimal_action || '按用户规矩复核并修复', root_cause: rule.root_cause || '', _ruleBasis: rule.rule_basis || ('用户规则文件 ' + rulesFile), _minAction: rule.minimal_action || '按用户规矩复核并修复', _perm: permEff, _owner: rule.owner_session || 'current', _ruleId: rid, _goalId: String(rule.goal_id || rule.goal || ''), _hasRepair: rule.type === 'temp_archive' || hasRepair(rule) }, extra || {})
            raw.push(e)
          }
          try {
            if (rule.type === 'file_fresh') {
              const p = String(rule.path || '')
              if (!p || !existsSync(p)) mk(rule.level || 'P2', `要求的产物不存在：${p}`, [p], { root_cause: rule.root_cause || ('用户要求的产物缺失：' + p) })
              else { const st = statSync(p); const ageMin = Math.round((Date.now() - st.mtimeMs) / 60000); if (ageMin > Number(rule.maxAgeMin ?? 1440)) mk(rule.level || 'P2', `产物过期：${p} 已 ${ageMin} 分钟未更新（上限 ${rule.maxAgeMin ?? 1440} 分钟）`, [p], { root_cause: rule.root_cause || ('要求的产物超过规定时限未更新（' + ageMin + ' 分钟）') }) }
            } else if (rule.type === 'file_exists') {
              const p = String(rule.path || '')
              if (!p || !existsSync(p)) mk(rule.level || 'P2', `要求的文件不存在：${p}`, [p], { root_cause: rule.root_cause || '用户要求存在的文件缺失' })
            } else if (rule.type === 'forbidden') {
              const p = String(rule.path || '')
              const rx = new RegExp(String(rule.pattern || ''), 'i')
              const targets = []
              if (p && existsSync(p)) { const st = statSync(p); if (st.isFile()) targets.push(p); else { const fs2 = []; walk(p, scanDepth, fs2); for (const x of fs2) if (['.md', '.txt', '.js', '.mjs', '.json', '.jsonl', '.py', '.yml', '.yaml', '.log'].includes(extname(x).toLowerCase())) targets.push(x) } }
              const hits = []
              for (const t of targets) { if (hits.length >= 20) break; let txt; try { txt = readFileSync(t, 'utf8') } catch { continue }; if (rx.test(txt)) hits.push(relative(workspace, t) || t) }
              if (hits.length) mk(rule.level || 'P1', `命中禁止项「${rule.pattern}」共 ${hits.length} 个文件`, hits, { root_cause: rule.root_cause || ('内容命中用户禁止的规则模式：' + rule.pattern) })
            } else if (rule.type === 'temp_archive') {
              const dir = String(rule.dir || workspace)
              const rx = new RegExp(String(rule.pattern || '^(?:_tmp_|_test_.*_tmp_|_ocr_cache_|_probe_)|\.tmp$'), 'i')
              const days = Number(rule.staleDays ?? staleDays)
              const cut = Date.now() - days * 86400e3
              const fs2 = []; walk(dir, scanDepth, fs2)
              const olds = []
              for (const x of fs2) { const b = basename(x); if (b.includes('.sweeper_archived_') || !rx.test(b)) continue; let st; try { st = statSync(x) } catch { continue }; if (st.mtimeMs < cut) olds.push(x) }
              if (olds.length) mk(rule.level || 'P2', `目录 ${relative(workspace, dir) || dir} 有过期临时件 ${olds.length} 个（≥${days} 天，可自动改名归档）`, olds.slice(0, 10).map((x) => relative(workspace, x) || x), { root_cause: rule.root_cause || '用户规矩：过期临时文件应改名归档（不删除）' })
            } else if (rule.type === 'command' || rule.type === 'command_check') {
              const spec = (rule.check && typeof rule.check === 'object') ? rule.check : { command: rule.command, args: rule.args, cwd: rule.cwd, timeoutMs: rule.timeoutMs }
              const cr = runConfiguredCommand(spec, 60000)
              const codes = (Array.isArray(rule.successExitCodes) ? rule.successExitCodes : (Array.isArray(spec.successExitCodes) ? spec.successExitCodes : [0])).map(Number)
              let cmdOk = cr.exitCode != null && codes.includes(Number(cr.exitCode))
              const failPattern = rule.failPattern ?? spec.failPattern
              const passPattern = rule.passPattern ?? spec.passPattern
              if (cmdOk && failPattern) cmdOk = !new RegExp(String(failPattern), 'i').test(cr.output || '')
              if (cmdOk && passPattern) cmdOk = new RegExp(String(passPattern), 'i').test(cr.output || '')
              if (!cmdOk) {
                const script = spec && Array.isArray(spec.args) && spec.args.length ? resolve(String(spec.cwd || workspace), String(spec.args[0])) : ''
                const why = cr.output ? ('：' + cr.output.slice(0, 180)) : (cr.error ? ('：' + cr.error) : '')
                mk(rule.level || 'P2', `检查命令未通过（exit=${cr.exitCode ?? 'ERR'}）${why}`, script ? [script] : [], { root_cause: rule.root_cause || `检查命令未通过（exit=${cr.exitCode ?? 'ERR'}）` })
              }
            } else {
              mk('P3', `未知规则类型：${rule.type}（已忽略）`, [], { _perm: 'report_only' })
            }
          } catch (e) { mk('P3', `规则执行出错：${String(e && e.message || e)}`, [], { _perm: 'report_only' }) }
          ruleResults.push({ id: rid, name: nm, type: rule.type, passed: !violated, goal_id: String(rule.goal_id || rule.goal || ''), standard: String(rule.rule_basis || rule.minimal_action || ''), permission: permEff })
        }
      }
    } catch {}
    let goals = []
    if (existsSync(rulesFile)) {
      const defs = goalDefs.length ? goalDefs : [{ id: 'all_rules', name: (projectName || '目标项目') + '·标准全通过', target: '全部规则通过', rule_ids: ruleResults.map((r) => r.id) }]
      goals = defs.map((g, idx) => {
        const gid = String((g && (g.id || g.name)) || ('goal_' + (idx + 1)))
        const explicit = Array.isArray(g && g.rule_ids) ? g.rule_ids.map(String) : (Array.isArray(g && g.rules) ? g.rules.map(String) : [])
        const linked = ruleResults.filter((r) => explicit.includes(r.id) || r.goal_id === gid)
        const passed = linked.filter((r) => r.passed).length
        return { id: gid, name: String((g && g.name) || gid), target: String((g && (g.target || g.standard)) || '全部规则通过'), total: linked.length, passed, failed: linked.length - passed, status: linked.length === 0 ? 'no_rules' : (linked.every((r) => r.passed) ? 'achieved' : 'failed'), rule_ids: linked.map((r) => r.id), failed_rules: linked.filter((r) => !r.passed).map((r) => r.id) }
      })
    }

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
    return { raw, sid, files, temp, oldTemp, tasks, otherRed, scheduleChecked, rulesChecked, ruleResults, goals, project: projectName }
  }

  function renderMd(summary) {
    const md = ['# 清道夫巡检报告', `- 时间：${summary.ranAt}`, `- 扫描工作区：${workspace}`, `- 扫描文件数：${summary.filesScanned}`, `- 发现：P1=${summary.counts.P1} P2=${summary.counts.P2} P3=${summary.counts.P3}`, '']
    if (summary.goals && summary.goals.length) {
      md.push('## 目标与标准')
      md.push('| 目标 | 目标值 | 规则数 | 通过 | 失败 | 状态 |')
      md.push('|---|---|---:|---:|---:|---|')
      for (const g of summary.goals) md.push(`| ${g.name} | ${g.target} | ${g.total} | ${g.passed} | ${g.failed} | ${goalLabel(g.status)} |`)
      md.push('')
    }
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

  function goalLabel(status) { return status === 'achieved' ? '已达成' : (status === 'failed' ? '未达成' : '无规则') }
  function goalsLine(goals) {
    const gs = Array.isArray(goals) ? goals : []
    if (!gs.length) return '目标/标准：未配置'
    const achieved = gs.filter((g) => g.status === 'achieved').length
    return `目标达成：${achieved}/${gs.length}｜` + gs.map((g) => `${g.name}=${goalLabel(g.status)}(${g.passed}/${g.total})`).join('；')
  }

  function scan(exec = {}) {
    const r = scanRaw(exec)
    const findings = r.raw.map(enrich)
    const counts = { P1: findings.filter((x) => x.level === 'P1').length, P2: findings.filter((x) => x.level === 'P2').length, P3: findings.filter((x) => x.level === 'P3').length }
    const summary = { ranAt: nowIso(), workspace, dataDir, sessionId: r.sid, project: r.project || '', filesScanned: r.files.length, staleDays, conclusionStaleDays, counts, findings, otherRedCount: r.otherRed.length, tempFiles: r.temp.length, oldTempFiles: r.oldTemp.length, scheduleChecked: r.scheduleChecked, rulesChecked: r.rulesChecked, ruleResults: r.ruleResults || [], goals: r.goals || [] }
    try {
      ensure()
      writeFileSync(join(reportsDir, 'latest.md'), renderMd(summary), 'utf8')
      writeFileSync(join(reportsDir, `sweeper_${summary.ranAt.replace(/[:.TZ-]/g, '').slice(0, 14)}.md`), renderMd(summary), 'utf8')
      writeFileSync(lastFile, JSON.stringify(summary, null, 2), 'utf8')
      appendFileSync(ledger, JSON.stringify({ ts: summary.ranAt, action: 'scan', P1: counts.P1, P2: counts.P2, P3: counts.P3, tempFiles: r.temp.length, oldTempFiles: r.oldTemp.length, goals: summary.goals.map((g) => ({ id: g.id, status: g.status, passed: g.passed, total: g.total })) }) + '\n', 'utf8')
    } catch {}
    lastSummary = summary
    return summary
  }

  function summaryText(s) {
    const lines = [`清道夫巡检 ${s.ranAt}｜扫描 ${s.filesScanned} 文件｜规则检查=${s.rulesChecked ?? 0} 条｜过期结论阈值=${conclusionStaleDays}天｜P1=${s.counts.P1} P2=${s.counts.P2} P3=${s.counts.P3}`, `报告：${join(reportsDir, 'latest.md')}`]
    if (s.goals && s.goals.length) lines.push(goalsLine(s.goals))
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
    const rules = loadRules()
    const pol = loadDoctor()
    const maxRepair = Math.max(1, Math.min(20, Number(pol.maxRepairPerRun ?? config.maxRepairPerRun ?? 5)))
    const actions = []
    let attempts = 0
    for (const f of before.findings) {
      if (f.category !== '规则违规' || f.permission !== 'auto' || !f.rule_id) continue
      if (attempts >= maxRepair) { actions.push({ rule_id: f.rule_id, title: f.title, skipped: true, error: `已达单轮修复上限 ${maxRepair}` }); continue }
      const rule = findRuleById(rules, f.rule_id)
      if (!rule) { actions.push({ rule_id: f.rule_id, title: f.title, ok: false, kind: 'none', error: '规则已不存在' }); continue }
      attempts++
      const r = executeRuleRepair(rule)
      actions.push({ rule_id: f.rule_id, title: f.title, kind: r.kind, ok: r.ok, exitCode: r.exitCode ?? null, output: r.output || '', error: r.error || '', backup: r.backup || [], items: r.items || [] })
    }
    const after = scan(exec)
    for (const a of actions) {
      if (a.skipped) { a.verified = false; continue }
      a.verified = !after.findings.some((f) => f.category === '规则违规' && f.rule_id === a.rule_id)
    }
    const fixedRules = actions.filter((a) => a.verified && a.ok === true).length
    const summary = {
      ranAt: nowIso(), action: 'autofix', workspace, sessionId: sid,
      before: { P1: before.counts.P1, P2: before.counts.P2, P3: before.counts.P3, tempFiles: before.tempFiles, oldTempFiles: before.oldTempFiles, goals: before.goals || [] },
      fixed: { archivedTempFiles: archived.length, rulesResolved: fixedRules, repairsAttempted: actions.filter((a) => !a.skipped).length },
      actions,
      items: archived,
      goals: after.goals || [],
      after: { P1: after.counts.P1, P2: after.counts.P2, P3: after.counts.P3, tempFiles: after.tempFiles, oldTempFiles: after.oldTempFiles, goals: after.goals || [] },
    }
    try {
      ensure()
      const fixLines = ['# 清道夫处置与复验报告', `- 时间：${summary.ranAt}`, `- 工作区：${workspace}`,
        `- 处置前：P1=${summary.before.P1} P2=${summary.before.P2} P3=${summary.before.P3}｜临时件 ${summary.before.tempFiles}（过期 ${summary.before.oldTempFiles}）`,
        `- 自动处置：过期临时文件改名归档 ${archived.length} 个（*.sweeper_archived_<时间>，绝不删除）`,
        `- 规则修复：尝试 ${summary.fixed.repairsAttempted} 条，复验销项 ${fixedRules} 条（仅执行 permission=auto 且规则显式授权的 repair；先备份）`,
        `- 处置后：P1=${summary.after.P1} P2=${summary.after.P2} P3=${summary.after.P3}｜临时件 ${summary.after.tempFiles}（过期 ${summary.after.oldTempFiles}）`,
        `- 归档样本：${archived.slice(0, 10).join('、') || '—'}`]
      for (const a of actions) fixLines.push(`- 规则 ${a.rule_id}：${a.skipped ? '跳过（' + a.error + '）' : (a.ok ? '执行成功' : '执行失败') + '｜复验=' + (a.verified ? '已消除' : '仍命中') + '｜备份=' + (a.backup ? a.backup.length : 0) + '｜' + (a.error || a.output || '')}`)
      fixLines.push('- 未自动处理的项：见 reports/latest.md（含根因/规则依据/最小动作/权限）', '')
      writeFileSync(join(reportsDir, 'latest_fix.md'), fixLines.join('\n'), 'utf8')
      writeDoctorReports(summary, after)
      appendFileSync(ledger, JSON.stringify({ ts: summary.ranAt, action: 'autofix', archived: archived.length, rulesResolved: fixedRules, actions: actions.map((a) => ({ rule_id: a.rule_id, ok: a.ok, verified: a.verified, kind: a.kind, error: a.error || '', backup: a.backup ? a.backup.length : 0 })), before: summary.before, after: summary.after }) + '\n', 'utf8')
    } catch {}
    lastSummary = after
    lastSummary.fix = summary
    return summary
  }

  function writeDoctorReports(summary, after) {
    const day = localDay()
    const lines = [`# 清道夫·体系医生日报（${day}）`, `- 生成时间：${summary.ranAt}`, `- 工作区：${workspace}`, `- ${goalsLine(after.goals)}`, '', '## 目标与标准']
    if (after.goals && after.goals.length) {
      lines.push('| 目标 | 目标值 | 规则数 | 通过 | 失败 | 状态 |', '|---|---|---:|---:|---:|---|')
      for (const g of after.goals) lines.push(`| ${g.name} | ${g.target} | ${g.total} | ${g.passed} | ${g.failed} | ${goalLabel(g.status)} |`)
    } else lines.push('- 未配置 goals/规则；仅执行内置巡检。')
    lines.push('', '## 本轮处置',
      `- 处置前：P1=${summary.before.P1} P2=${summary.before.P2} P3=${summary.before.P3}｜临时件 ${summary.before.tempFiles}（过期 ${summary.before.oldTempFiles}）`,
      `- 自动改名归档临时件：${summary.fixed.archivedTempFiles} 个（*.sweeper_archived_<时间>，绝不删除）`,
      `- 规则修复：尝试 ${summary.fixed.repairsAttempted} 条，复验销项 ${summary.fixed.rulesResolved} 条`,
      `- 处置后：P1=${summary.after.P1} P2=${summary.after.P2} P3=${summary.after.P3}｜临时件 ${summary.after.tempFiles}（过期 ${summary.after.oldTempFiles}）`)
    if (summary.actions && summary.actions.length) {
      lines.push('', '| 规则 | 动作 | 执行 | 复验销项 | 备份数 | 输出/错误 |', '|---|---|---|---|---:|---|')
      for (const a of summary.actions) lines.push(`| ${a.rule_id} | ${a.kind || '—'} | ${a.skipped ? '跳过' : (a.ok ? '成功' : '失败')} | ${a.verified ? '是' : '否'} | ${a.backup ? a.backup.length : 0} | ${String(a.error || a.output || '').replace(/\|/g, '/').slice(0, 160)} |`)
    }
    lines.push('', '## 待确认（confirm）')
    const confirm = after.findings.filter((f) => f.permission === 'confirm')
    if (!confirm.length) lines.push('- 无')
    for (const f of confirm.slice(0, 10)) lines.push(`- [${f.level}] ${f.category} ${f.id}：${f.minimal_action}`)
    lines.push('', '## 只报告（report_only）')
    const rep = after.findings.filter((f) => f.permission === 'report_only')
    if (!rep.length) lines.push('- 无')
    for (const f of rep.slice(0, 10)) lines.push(`- [${f.level}] ${f.category} ${f.id}：${f.minimal_action}`)
    lines.push('', '## 规则明细')
    const rr = after.ruleResults || []
    if (!rr.length) lines.push('- 无规则')
    for (const r of rr) lines.push(`- ${r.passed ? 'PASS' : 'FAIL'} ${r.id}｜${r.name}｜${r.type}｜权限=${r.permission}${r.goal_id ? '｜目标=' + r.goal_id : ''}`)
    lines.push('', `详情见：${join(reportsDir, 'latest.md')}`, '')
    const md = lines.join('\n')
    writeFileSync(join(reportsDir, 'latest_doctor.md'), md, 'utf8')
    writeFileSync(join(reportsDir, `doctor_daily_${day}.md`), md, 'utf8')
  }

  function doctorText(r) {
    const b = r.before || {}, a = r.after || {}
    return [`清道夫·体系医生 ${r.ranAt}｜${goalsLine(r.goals || [])}`, `P1=${b.P1} P2=${b.P2} P3=${b.P3} → P1=${a.P1} P2=${a.P2} P3=${a.P3}`,
      `自动归档过期临时件 ${r.fixed.archivedTempFiles} 个（改名不删除）｜规则自动修复尝试 ${r.fixed.repairsAttempted} 条，复验销项 ${r.fixed.rulesResolved} 条`,
      `报告：${join(reportsDir, 'latest_doctor.md')}`, `日报：${join(reportsDir, `doctor_daily_${localDay()}.md`)}`].join('\n')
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

  function loadRules() {
    try {
      const rj = JSON.parse(readFileSync(rulesFile, 'utf8'))
      return Array.isArray(rj.rules) ? rj.rules : (Array.isArray(rj) ? rj : [])
    } catch { return [] }
  }
  function archiveRuleTemp(rule) {
    const dir = String(rule.dir || workspace)
    const rx = new RegExp(String(rule.pattern || '^(?:_tmp_|_test_.*_tmp_|_ocr_cache_|_probe_)|\.tmp$'), 'i')
    const days = Number(rule.staleDays ?? staleDays)
    const cut = Date.now() - days * 86400e3
    const files = []; walk(dir, scanDepth, files)
    const stamp = new Date().toISOString().replace(/[:.TZ-]/g, '').slice(0, 14)
    const archived = []
    for (const f of files) {
      try {
        const b = basename(f)
        if (b.includes('.sweeper_archived_') || !rx.test(b)) continue
        const st = statSync(f)
        if (st.mtimeMs >= cut) continue
        let dest = `${f}.sweeper_archived_${stamp}`
        let n = 1
        while (existsSync(dest)) dest = `${f}.sweeper_archived_${stamp}_${n++}`
        renameSync(f, dest)
        archived.push(relative(workspace, dest) || dest)
      } catch (e) { archived.push(`FAILED ${relative(workspace, f)}: ${e.message}`) }
    }
    return archived
  }

  function repairRuleFinding(f, rule, exec) {
    const r = executeRuleRepair(rule)
    const after = scan(exec)
    const still = after.findings.find((x) => x.category === '规则违规' && x.rule_id === f.rule_id)
    const verified = !still
    f.executed = true
    const detail = r.kind === 'archive'
      ? `改名归档 ${(r.items || []).length} 个（不删除）`
      : `修复命令 exit=${r.exitCode ?? 'ERR'}${r.output ? '：' + String(r.output).slice(0, 120) : ''}${r.error ? '；' + r.error : ''}`
    f.verify_reading = `规则 ${r.kind === 'archive' ? 'temp_archive' : 'repair'}：${detail}；备份 ${r.backup ? r.backup.length : 0} 项；复扫该规则${still ? '仍命中' : '已消除'}`
    f.resolution_status = (r.ok !== false && verified) ? 'resolved' : 'open'
    return { action: 'executed', resolved: f.resolution_status === 'resolved', kind: r.kind, ok: r.ok, archived: r.items ? r.items.length : undefined, items: r.items || [], backup: r.backup || [], exitCode: r.exitCode ?? null, output: r.output || '', error: r.error || '' }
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
      } else if (f.category === '规则违规' && f.rule_id) {
        const rule = findRuleById(loadRules(), f.rule_id)
        if (rule && (rule.type === 'temp_archive' || hasRepair(rule))) outcome = repairRuleFinding(f, rule, exec)
        else {
          outcome = { action: 'not_implemented', message: '该规则的 auto 动作未定义，按只读处理' }
        }
      } else {
        outcome = { action: 'not_implemented', message: '该类 auto 动作未定义，按只读处理' }
      }
    } else if (f.permission === 'confirm') {
      if (args.confirm === true && f.category === '临时垃圾') {
        const items = archiveOldTemp(exec, args.limit || 100)
        const after = scan(exec)
        f.executed = true; f.verify_reading = `已归档 ${items.length} 个；复扫过期临时件=${after.oldTempFiles}`; f.resolution_status = after.oldTempFiles === 0 ? 'resolved' : 'open'
        outcome = { action: 'executed_after_confirm', archived: items.length }
      } else if (args.confirm === true && f.category === '规则违规' && f.rule_id) {
        const rule = findRuleById(loadRules(), f.rule_id)
        if (rule && (rule.type === 'temp_archive' || hasRepair(rule))) outcome = repairRuleFinding(f, rule, exec)
        else outcome = { action: 'needs_confirm', message: '需人工确认（该规则未定义可执行修复）：' + f.minimal_action }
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
        text: '清道夫·体系医生守则：①按用户初衷与红线巡检：不删除（只改名归档 *.sweeper_archived_<时间>）、不改生产阈值、不自动下单、不双写、不抢前台不弹窗；②发现问题必须按规矩实证处理，不能只报告等用户操作：每条 finding 带 根因/规则依据/最小动作/权限(auto|confirm|report_only)/执行状态/复验读数/结论状态；可逆项自动改名归档，处理后必须复扫验证并把前后对比写入 ~/.dsh/system-sweeper/reports/latest_fix.md 与 ledger.jsonl；③无法安全自动处理的项（跨会话任务、疑似凭据、需外部权限、改阈值）写明原因、责任方与最小动作，不越权；④跨会话/跨项目任务只报告、不在本会话执行；⑤周期巡检默认执行「扫描→自动处置→复扫」，只写报告文件与台账，不打扰用户；⑥单条处置用 sweeper_handle(finding_id)（不带参数看三分类台账 latest_handle.md），confirm 类必须 confirm=true；⑦巡检报告 ~/.dsh/system-sweeper/reports/latest.md；⑧体系医生（按用户目标与标准查错修复目标项目）：读 ~/.dsh/system-sweeper/rules.json（可配 rulesFile；规则类型 file_fresh/file_exists/forbidden/temp_archive/command，违规生成「规则违规」finding；顶层 goals 给目标评分；temp_archive 自动改名归档；command 与 file_* 可配 repair.command/args，仅当 permission=auto 且脚本位于 doctor.json trustedRepairRoots 内时自动执行，先备份、无 shell、超时、复扫该规则消除才销项；forbidden 不自动执行）；⑨体系医生用 sweeper_doctor 或 sweeper_fix 全量闭环，写 latest_doctor.md 与 doctor_daily_YYYYMMDD.md，每 30 分钟自动巡检（intervalMin）；内置「过期结论」检查（workspace 内文件名含 最新/结论 的 md 超过 conclusionStaleDays 默认7天未更新 → 复核更新）。',
      })
    }
  } catch {}
  beat(`APPLY workspace=${workspace} dataDir=${dataDir} intervalMin=${intervalMin}`)

  if (intervalMin > 0) {
    const g = (typeof globalThis !== 'undefined') ? globalThis : global
    try { if (g.__dshSystemSweeperTimer__) clearInterval(g.__dshSystemSweeperTimer__) } catch {}
    const timer = setInterval(() => {
      if (scanning) return
      scanning = true
      try {
        if (config.autoFix === false) { scan({ sessionId: null }); beat('AUTO_SCAN done') }
        else { const r = autoFixPass({ sessionId: null }); beat('AUTO_FIX done archived=' + r.fixed.archivedTempFiles + ' rulesResolved=' + r.fixed.rulesResolved) }
      } catch (e) { beat('AUTO_FIX err ' + e.message) }
      finally { scanning = false }
    }, intervalMin * 60000)
    if (typeof timer.unref === 'function') timer.unref()
    try { g.__dshSystemSweeperTimer__ = timer } catch {}
  }
  try { lastSummary = JSON.parse(readFileSync(lastFile, 'utf8')) } catch {}

  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') return
  const reg = (t) => ctx.tools.register(t)
  reg({ name: 'sweeper_scan', description: '清道夫只读巡检：扫描任务栏跨会话标红/无归属/重复/受阻、workspace 临时文件、过期结论（文件名含最新/结论的 md 超期未更新）、心跳过期（区分停摆与心跳非实时）、疑似明文凭据、调度产物缺失、用户规则(rules.json：file_fresh/file_exists/forbidden/temp_archive/command)违规与 goals 目标评分；每条 finding 带根因/规则依据/最小动作/权限/复验读数/状态；写报告 ~/.dsh/system-sweeper/reports/latest.md。不改文件不删除。', parameters: {}, output: out, async execute(_args, exec) { const s = scan(exec || {}); return { result: summaryText(s) } } })
  reg({ name: 'sweeper_clean', description: '清道夫安全清理：只对过期临时文件（_tmp_* / *.tmp / _test_*_tmp_*.db / _ocr_cache_* 等）改名归档为 *.sweeper_archived_<时间>，绝不删除；默认 dry-run，confirm=true 才执行，单次≤100。', parameters: { confirm: { type: 'boolean', description: 'true=真正改名归档（默认 dry-run）' }, limit: { type: 'number', description: '最多处理个数，默认20，≤100' } }, output: out, async execute(args = {}) { const lim = Math.max(1, Math.min(100, Number(args.limit || 20))); return { result: JSON.stringify(clean(args.confirm === true, lim)) } } })
  reg({ name: 'sweeper_status', description: '看清道夫最近一次巡检摘要与配置（只读）。', parameters: {}, output: out, async execute() { const s = lastSummary; return { result: s ? summaryText(s) : `尚无巡检记录；配置：workspace=${workspace} intervalMin=${intervalMin} staleDays=${staleDays}` } } })
  reg({ name: 'sweeper_fix', description: '清道夫处置与复验（兼容旧名）：扫描→自动归档过期临时件→执行规则中显式授权的 auto 修复（先备份、无 shell、复扫销项）→复扫验证→写 reports/latest_fix.md、latest_doctor.md、doctor_daily_YYYYMMDD.md 与台账；无法安全自动处理的项列明原因与责任方。', parameters: {}, output: out, async execute(_args, exec) { const r = autoFixPass(exec || {}); return { result: `清道夫处置 ${r.ranAt}｜before(P1=${r.before.P1} P2=${r.before.P2} P3=${r.before.P3} temp=${r.before.tempFiles}/old=${r.before.oldTempFiles}) → after(P1=${r.after.P1} P2=${r.after.P2} P3=${r.after.P3} temp=${r.after.tempFiles}/old=${r.after.oldTempFiles})｜自动归档过期临时件 ${r.fixed.archivedTempFiles} 个（改名不删除）｜规则修复尝试 ${r.fixed.repairsAttempted} 条，复验销项 ${r.fixed.rulesResolved} 条\n报告：${join(reportsDir, 'latest_fix.md')}\n医生报告：${join(reportsDir, 'latest_doctor.md')}` } } })
  reg({ name: 'sweeper_doctor', description: '清道夫·体系医生：按 goals/规则标准全量体检→对 permission=auto 且显式配置 repair 的规则执行安全修复（先备份、无 shell、超时、复扫该规则消除才销项）→复扫→写 reports/latest_doctor.md 与 doctor_daily_YYYYMMDD.md；跨会话/改阈值/凭据只报告。', parameters: {}, output: out, async execute(_args, exec) { const r = autoFixPass(exec || {}); return { result: doctorText(r) } } })
  reg({ name: 'sweeper_handle', description: '清道夫单条处置：不带 finding_id 返回三分类台账（已解决/待确认/只报告）；传 finding_id 或 category 按权限判定——auto 自动执行可逆修复并复验（如过期临时文件改名归档）→ 写复验读数与状态；confirm 需人工确认；report_only 说明规则依据与最小动作不越权。台账写 reports/latest_handle.md 与 ledger.jsonl。', parameters: { finding_id: { type: 'string', description: 'finding 编号（sweeper_scan 输出里的 id，或 category 名如 临时垃圾）' }, confirm: { type: 'boolean', description: 'confirm 类是否确认执行（默认 false）' }, limit: { type: 'number', description: '可选的单次上限' } }, output: out, async execute(args = {}, exec) { const r = handle(args || {}, exec || {}); return { result: r.ok === false ? ('清道夫处置失败：' + r.error) : JSON.stringify(r.mode === 'list' ? { mode: 'list', total: r.total, findings: r.findings, report: r.report } : { mode: 'one', finding: r.finding, outcome: r.outcome, report: r.report }, null, 2) } } })
  beat('OK 6 tools registered (sweeper_scan/sweeper_clean/sweeper_status/sweeper_fix/sweeper_handle/sweeper_doctor)')
}
