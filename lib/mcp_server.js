/**
 * mcp_server —— NodeKB 的 MCP Server（stdio，JSON-RPC 2.0，零依赖）。
 *
 * 协议与 11 个工具的外部契约对齐迁移前的 Python 版 `kb/mcp_server.py`：
 *   - stdout 只写协议消息（一行一条），日志走 stderr；
 *   - 非 JSON 行静默跳过；请求缺 id 按通知处理（执行但不回包）；
 *   - initialize 回 `protocolVersion: 2025-03-26`，serverInfo.version 读 package.json；
 *   - tools/list 的清单/描述/inputSchema 见 `lib/mcp_tools.js`（逐字拷贝自 Python）；
 *   - 工具实现只组合 lib/library.js、lib/ops.js 与 lib/engine/*，不复制 DSH 宿主语义。
 *
 * 快照规则：读类不 autosnap；成功 write/rename/hide/init 后由引擎决定；
 * 写后自检有 error 时不快照（ops.postWriteCheck / ops.hideCheck 已实现）。
 */

import { writeDelta, deltaText } from './engine/reading-delta.js'
import { readingAudit, readingText } from './engine/reading-audit.js'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

import { collectDefs } from './engine/defs.js'
import { DEFAULT_MAXLEN, cmdRead } from './engine/commands.js'
import { formatSearch, search } from './engine/search.js'
import { formatRename, renameFileNode } from './engine/rename.js'
import { scaffold } from './engine/scaffold.js'
import { setHidden } from './engine/hide.js'
import { writeInto } from './engine/write.js'
import { gitAvailable, history as vcsHistory, init as vcsInit, status as vcsStatus } from './engine/vcs.js'
import { KbError, VERSION, loadRegistry, openLibrary, registerExisting } from './library.js'
import { TOOLS } from './mcp_tools.js'
import { backlinks, diagLibrary, hideCheck, looksLikeExistingProject, nodeCount, postWriteCheck } from './ops.js'

const JSON_RPC_VERSION = '2.0'
const PROTOCOL_VERSION = '2025-03-26'
const WORKSPACE_DEFAULT = '（工作区默认）'

/* ── 小工具 ─────────────────────────────────────────────────────────── */

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Python int() 的近似：字符串/数字都收，小数向零截断；非法值抛错（回执文案同 Python） */
function intArg(v, dflt) {
  if (v === undefined) return dflt
  if (v === null) {
    throw new Error("int() argument must be a string, a bytes-like object or a real number, not 'NoneType'")
  }
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'number') {
    if (Number.isNaN(v)) throw new Error('cannot convert float NaN to integer')
    if (!Number.isFinite(v)) throw new Error('cannot convert float infinity to integer')
    return Math.trunc(v)
  }
  const s = String(v).trim()
  if (!/^[+-]?\d+$/.test(s)) throw new Error(`invalid literal for int() with base 10: '${v}'`)
  return Number(s)
}

function kbName(args) {
  return args.kb || WORKSPACE_DEFAULT
}

/** 工作区默认库根（cwd/.nodekb）；用于「省略 kb」与 kb="（工作区默认）" 两种写法 */
function workspaceDefaultDir() {
  return path.join(process.cwd(), '.nodekb')
}

/**
 * kb（库名/路径）→ {nodekb, nodes, problems}；problems 收集重复 TID 用于回执前缀。
 *
 * 省略 kb（undefined）时落到工作区默认库 `cwd/.nodekb`——这是工具 schema「省略则用工作区
 * 默认库」与 `00-main.md` 冻结决策「保留工作区默认库」的要求；Python 版代码在这里直接报
 * 「未指定库」，属其 schema 与实现的矛盾，按本迁移的裁决以 schema/冻结决策为准。
 * 显式传空串/0/false（而不是省略）仍按 Python 口径报「未指定库」。
 */
function locate(kb) {
  const problems = []
  let target
  if (kb === undefined) {
    if (!isDir(workspaceDefaultDir())) {
      throw new KbError('未指定库：用 kb <注册名 / .nodekb 路径> 或 --lib <技能目录>')
    }
    target = workspaceDefaultDir()
  } else if (kb === null || kb === '' || kb === 0 || kb === false) {
    throw new KbError('未指定库：用 kb <注册名 / .nodekb 路径> 或 --lib <技能目录>')
  } else {
    target = String(kb).trim()
    if (target === WORKSPACE_DEFAULT) target = workspaceDefaultDir()
  }
  const { nodekb, nodes } = openLibrary({ kb: target, problems })
  return { nodekb, nodes, problems }
}

/** vcs_status 回显：路径形态的入参原样回显（同 Python 回显入参解析结果的口径） */
function displayLibPath(kb, nodekb) {
  if (kb == null) return nodekb
  const raw = String(kb).trim()
  if (!raw || raw === WORKSPACE_DEFAULT) return nodekb
  return /[\\/]/.test(raw) || raw.endsWith('.nodekb') ? path.normalize(raw) : nodekb
}

function warnPrefix(problems) {
  if (!problems || !problems.length) return ''
  return `⚠ 库有 ${problems.length} 处 TID 冲突，已跳过冲突项：\n  - ${problems.slice(0, 5).join('\n  - ')}\n\n`
}

/** format=json 时给出结构化值（只去掉人读的 text）；否则给出 text */
function structured(args, value) {
  if (args.format !== 'json' || !value) {
    return { content: [{ type: 'text', text: (value && value.text) || '' }], isError: false }
  }
  const rest = {}
  for (const [k, v] of Object.entries(value)) {
    if (k !== 'text') rest[k] = v
  }
  return { content: [{ type: 'text', text: JSON.stringify(rest, null, 2) }], isError: false }
}

function isErrorText(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function needFixBlock(header, items, bullet) {
  return `${header}\n${items.map((x) => bullet + x).join('\n')}`
}

/* ── 11 个工具 ──────────────────────────────────────────────────────── */

function callKbList(args) {
  const reg = loadRegistry()
  const lines = ['可用于 kb_* 工具的 nodekb 库：']
  const rows = []
  for (const [name, info] of Object.entries(reg)) {
    const p = (info && info.path) || ''
    const exists = isDir(path.join(p, '.nodekb'))
    rows.push({ name, path: p, exists })
    if (!exists) continue
    lines.push(`- ${name}  ${p}  （项目注册表）`)
  }
  // 工作区默认库（cwd/.nodekb）
  const cwd = process.cwd()
  const wsDefault = path.join(cwd, '.nodekb')
  if (isDir(wsDefault)) {
    lines.push(`- ${WORKSPACE_DEFAULT}  ${cwd}`)
    rows.push({ name: WORKSPACE_DEFAULT, path: cwd, exists: true })
  }
  const dead = rows.filter((r) => !r.exists)
  if (dead.length) {
    lines.push(`（另有 ${dead.length} 条登记指向不存在的路径，已隐藏：${dead.map((r) => r.name).join(', ')}）`)
  }
  if (lines.length === 1) {
    lines.push('  （无）在工作区建 .nodekb/ 并放 md 文件，或先调 kb_init。')
  }
  return structured(args, { text: lines.join('\n'), libs: rows })
}

function callKbRead(args) {
  const { nodekb, nodes, problems } = locate(args.kb)
  const target = String(args.target || '').trim() || 'root'
  const mode = args.mode || (args.toc ? 'toc' : args.raw ? 'raw' : args.node ? 'node' : 'subtree')
  const maxlen = args.maxlen === undefined || args.maxlen === null ? (mode === "auto" ? 1200 : DEFAULT_MAXLEN) : intArg(args.maxlen, 0) || 0
  const defs = collectDefs(nodes).defs
  const res = cmdRead(nodes, target, {
    auto: mode === 'auto', cursor: args.cursor,
    node: mode === 'node',
    raw: mode === 'raw',
    toc: mode === 'toc',
    maxlen,
    offset: intArg(args.offset || 0, 0),
    limit: intArg(args.limit || 0, 0),
    find: args.find || '',
    depth: args.depth === undefined || args.depth === null || args.depth === '' ? null : intArg(args.depth, null),
    includeHidden: Boolean(args.include_hidden),
    defs,
    libRoot: nodekb,
  })
  const prefix = warnPrefix(problems)
  const value = {
    kb: kbName(args),
    mode,
    target,
    chars: [...String(res.text)].length,
    text: prefix + res.text,
    code: res.code,
  }
  for (const k of ['tid', 'find', 'hits', 'loose', 'def', 'cursor', 'view']) {
    if (Object.prototype.hasOwnProperty.call(res, k)) value[k] = res[k]
  }
  if (mode === 'subtree' && res.code === 0 && !Object.prototype.hasOwnProperty.call(res, 'tid')) {
    value.tid = target
  }
  if (res.code !== 0) return isErrorText(res.text)
  return structured(args, value)
}

function callKbSearch(args) {
  const { nodekb, nodes, problems } = locate(args.kb)
  const defs = collectDefs(nodes).defs
  const result = search(nodes, String(args.query || ''), {
    scope: args.scope, profile: args.profile, type: args.type,
    limit: intArg(args.limit === undefined ? (["compact","ranked"].includes(args.profile) ? 3 : 10) : args.limit, 10),
    offset: intArg(args.offset || 0, 0),
    snippet: intArg(args.snippet === undefined ? (["compact","ranked"].includes(args.profile) ? 100 : 240) : args.snippet, 240),
    defs,
    libRoot: nodekb,
    lines: Boolean(args.lines),
    includeHidden: Boolean(args.include_hidden),
  })
  let body = formatSearch(args.query === undefined ? '' : args.query, result)
  if (!['compact','ranked'].includes(args.profile) && result.total > result.count) {
    body +=
      `\n\n（共 ${result.total} 条，已返回 ${result.count} 条；还有 ${result.total - result.count} 条，` +
      `用 offset=${result.offset + result.count} 继续翻）`
  }
  return structured(args, { ...result, text: warnPrefix(problems) + body })
}

function callKbDiag(args) {
  const { nodekb, nodes, problems } = locate(args.kb)
  const { report, code } = diagLibrary(nodes, { problems, strict: Boolean(args.strict), nodekb })
  if (args.profile) report.reading = readingAudit(nodes,nodekb,args)
  const value = { ...report, kb: kbName(args), text: report.reading ? readingText(report) : JSON.stringify(report, null, 2) }
  if (code !== 0 && args.format !== 'json') return isErrorText(value.text)
  return structured(args, value)
}

function callKbBacklinks(args) {
  const { nodes } = locate(args.kb)
  const defs = collectDefs(nodes).defs
  let result
  try {
    result = backlinks(nodes, String(args.target || '').trim(), defs)
  } catch (e) {
    // 与 Python 对齐：backlinks 未找到抛 KeyError，回执文案带单引号
    if (e instanceof KbError && /^未找到节点或定义: /.test(e.message)) {
      throw new Error(`'${e.message}'`)
    }
    throw e
  }
  return structured(args, { ...result, kb: kbName(args) })
}

function callKbWrite(args) {
  const { nodekb, nodes } = locate(args.kb)
  const res = writeInto(
    { nodekb, nodes },
    {
      target: String(args.target || ''),
      content: String(args.content || ''),
      mode: String(args.mode || ''),
      allowHidden: Boolean(args.allow_hidden),
    }
  )
  const chk = postWriteCheck(nodekb,{keepNodes:true})
  const lines = [
    `已写入 ${res.rel}（${res.bytes} 字节，mode=${res.mode}` + (res.created ? '，新建文件）' : '）'),
  ]
  if (res.tid) lines.push(res.kind === 'def' ? `定义: <tscl id="${res.tid}">` : `节点: ${res.tid}`)
  if (chk.snapshot) lines.push(`快照: ${chk.snapshot}`)
  else if (chk.errs) lines.push('未快照：写后自检有 error，修好后的下一次写入会一并快照')
  lines.push(`库状态: ${(chk.nodes?.size ?? nodeCount(nodekb))} 节点，${chk.errs} error / ${chk.warns} warning`)
  if (chk.errors.length) lines.push(needFixBlock('需要修:', chk.errors.slice(0, 6), '  ✗ '))
  if (chk.warnings.length) lines.push(needFixBlock('提示:', chk.warnings.slice(0, 4), '  ! '))
  const delta = !chk.errs && writeDelta(nodekb,nodes,chk.nodes,res)
  if (delta) lines.push(deltaText(delta))
  return structured(args, {
    ...(delta ? {reading_delta:delta} : {}),
    text: lines.join('\n'),
    path: res.rel,
    mode: res.mode,
    ...(res.tid !== undefined ? { tid: res.tid } : {}),
    ...(res.kind === 'def' ? { kind: 'def', def: res.def, owner: res.owner } : {}),
    snapshot: chk.snapshot,
    errors: chk.errs,
    warnings: chk.warns,
  })
}

function callKbHide(args) {
  const unhide = String(args.unhide || '').trim()
  const target = String(args.target || '').trim()
  if (!unhide && !target) throw new Error('没有参数：要归档传 target，要恢复传 unhide。')
  if (unhide && target) throw new Error('target 与 unhide 只能给一个：target 归档，unhide 恢复。')
  const hidden = !unhide
  const { nodekb, nodes } = locate(args.kb)
  const res = setHidden({ nodekb, nodes }, unhide || target, hidden)
  const chk = hideCheck(nodekb)
  const lines = [`${hidden ? '已归档' : '已恢复'}: ${res.tid}（${res.rel}，${res.kind}）`]
  if (res.archivedTo) lines.push(`归档文档: ${res.archivedTo}${res.created ? '（新建）' : ''}`)
  if (res.moved) lines.push(`移动: ${res.moved}`)
  if (res.renamed) {
    lines.push(
      `TID 已改: ${res.renamed.from} → ${res.renamed.to}` +
        '（段标题没有编号，位置序号会与后移的段冲突；想固定 TID 就给标题加个编号）'
    )
  }
  if (res.oversize) {
    const ov = res.oversize
    lines.push(
      `超出上限: 这条正文本身 ${ov.bytes} 字节 > 该目录上限 ${ov.limit} 字节，已单独成文；` +
        '单条不能拆（拆开就不是同一个节点），kb_diag 会对这份归档文档报体积 warning'
    )
  }
  if (chk.snapshot) lines.push(`快照: ${chk.snapshot}`)
  else if (chk.errs) lines.push('未快照：归档后自检有 error，修好后的下一次改动会一并快照')
  lines.push(
    `库状态: ${chk.report.node_count ?? '?'} 节点，hidden ${chk.report.hidden_count ?? '?'}，` +
      `${chk.errs} error / ${chk.warns} warning`
  )
  if (chk.errors.length) lines.push(needFixBlock('需要修:', chk.errors.slice(0, 6), '  ✗ '))
  if (chk.warnings.length) lines.push(needFixBlock('提示:', chk.warnings.slice(0, 4), '  ! '))
  return structured(args, {
    text: lines.join('\n'),
    tid: res.tid,
    path: res.rel,
    hidden,
    snapshot: chk.snapshot,
    errors: chk.errs,
  })
}

function callKbRename(args) {
  const { nodekb, nodes, problems } = locate(args.kb)
  const dryRun = Boolean(args.dry_run)
  const report = renameFileNode(
    { nodekb, nodes },
    String(args.target || ''),
    String(args.new_name || ''),
    { dryRun }
  )
  const head = warnPrefix(problems) + formatRename(report)
  const partial = report.kind === 'def' && report.status === 'partial'
  let errs = 0
  let warns = 0
  let snap = ''
  const rest = []
  if (!dryRun && (report.renamed || partial)) {
    // 部分落盘也要诊断；但只诊断、不快照——半成品不进历史
    const chk = postWriteCheck(nodekb, { noSnapshot: partial })
    errs = chk.errs
    warns = chk.warns
    snap = chk.snapshot
    rest.push(`库状态: ${nodeCount(nodekb)} 节点，${errs} error / ${warns} warning`)
    if (chk.errors.length) rest.push(needFixBlock('需要修:', chk.errors.slice(0, 6), '  ✗ '))
    if (chk.warnings.length) rest.push(needFixBlock('提示:', chk.warnings.slice(0, 4), '  ! '))
    if (errs && !snap) rest.push('未快照：自检有 error，修好后的下一次写入会一并快照')
  }
  // 对齐 Python 的 report 键序（Python 恒含 renamed；JS 在 dry_run 时不带该键）
  const value = { from: report.from, to: report.to, tid: report.tid }
  if (Object.prototype.hasOwnProperty.call(report, 'new_tid')) value.new_tid = report.new_tid
  if (Object.prototype.hasOwnProperty.call(report, 'case_only')) value.case_only = report.case_only
  // 定义改名：kind/owner 是回执的一部分，不能被包装层丢掉（调用方靠它们区分改的是文件还是定义）
  if (Object.prototype.hasOwnProperty.call(report, 'kind')) value.kind = report.kind
  if (Object.prototype.hasOwnProperty.call(report, 'owner')) value.owner = report.owner
  if (Object.prototype.hasOwnProperty.call(report, 'owner_path')) value.owner_path = report.owner_path
  value.dry_run = report.dry_run
  value.rewritten = report.rewritten
  value.skipped = report.skipped
  value.renamed = Boolean(report.renamed)
  // 部分落盘：显式给 status/partial，调用方不能把它读成「全部成功」
  if (Object.prototype.hasOwnProperty.call(report, 'status')) value.status = report.status
  if (Object.prototype.hasOwnProperty.call(report, 'partial')) value.partial = Boolean(report.partial)
  if (snap) value.snapshot = snap
  value.kb = kbName(args)
  value.errors = errs
  value.warnings = warns
  value.text = (snap ? [`快照: ${snap}`] : []).concat([head], rest).join('\n')
  return structured(args, value)
}

/** 与 Python scaffold.looks_like_existing_project 同口径：传了上级目录就别铺（护栏在 lib/ops.js） */
function callKbInit(args) {
  const rel = String(args.dir || '').trim() || '.nodekb'
  const target = path.resolve(process.cwd(), rel)
  if (looksLikeExistingProject(target)) {
    return isErrorText(
      'kb_init 的 dir 是**库目录本身**（通常就是 `.nodekb`），不是它的上级目录。\n' +
        `你传的 ${target} 里已经有 README.md 或 doc/ 之类的目录了——在这里铺骨架会把文件散在项目根。\n` +
        `正确写法：dir=${path.join(rel, '.nodekb')}（或直接用默认的 .nodekb）。`
    )
  }
  if (path.basename(target) !== '.nodekb') {
    return isErrorText(
      'kb_init 的 dir 是**库目录本身**，目录名应叫 .nodekb（你传的: ' + target + '）。\n' +
        '正确写法：dir=.nodekb 或 dir=<技能目录>/.nodekb。'
    )
  }
  const res = scaffold(target, {
    parts: Array.isArray(args.parts) ? args.parts : args.parts == null ? null : Array.from(String(args.parts)),
  })
  const gitMsg = vcsInit(res.nodekb)
  const lines = [`库目录: ${res.nodekb}`, `版本控制: ${gitMsg}`]
  lines.push(
    res.created.length
      ? `新建 ${res.created.length} 个文件:\n${res.created.map((f) => '  + ' + f).join('\n')}`
      : '没有新建文件（骨架已存在）'
  )
  if (res.skipped.length) {
    lines.push(`跳过 ${res.skipped.length} 个已存在文件: ${res.skipped.join('、')}`)
  }
  lines.push('')
  lines.push('下一步：把这次要记的东西用 kb_write 写进对应目录（先读 .nodekb/README.md 的落位表），写完 kb_diag 一遍。')
  lines.push('提示：文件名建议用 ASCII（中文标题写进 # 一级标题里），Windows 控制台显示中文路径会乱码。')
  return structured(args, { text: lines.join('\n'), nodekb: res.nodekb, created: res.created, skipped: res.skipped })
}

function callKbRegister(args) {
  const raw = String(args.dir || '').trim()
  if (!raw) return isErrorText('dir 不能为空：传库所在目录（含 .nodekb 的那一层）')
  const dirAbs = path.resolve(raw)
  const entry = registerExisting(dirAbs, args.name == null ? '' : String(args.name), Boolean(args.hidden))
  const name = args.name || path.basename(dirAbs)
  const regFile = path.join(process.cwd(), 'kb_registry.json')
  const lines = [
    `已登记: ${name} → ${entry.path}`,
    `写入: ${regFile}`,
    '之后可直接用 kb="' + name + '"；这个文件建议随仓库一起提交，换台机器就能用。',
  ]
  return structured(args, { text: lines.join('\n'), name, dir: entry.path, file: regFile })
}

function callKbVcsStatus(args) {
  const { nodekb } = locate(args.kb)
  const st = vcsStatus(nodekb)
  const n = intArg(args.count || 5, 5) || 5
  const shown = displayLibPath(args.kb, nodekb)
  const out = { kb: kbName(args), nodekb: shown, ...st, history: [] }
  if (!st.repo) {
    out.text =
      `库未初始化 git（或系统没有 git）：${st.error === undefined ? 'None' : st.error}。` +
      `读取与检索不受影响；要历史快照请 kb_init 重建骨架，或手动 git init ${shown}。`
    return structured(args, out)
  }
  out.history = vcsHistory(nodekb, n)
  const lines = [`库（${shown}）`]
  if (out.history.length) {
    lines.push(`最近 ${out.history.length} 条快照:`)
    for (const l of out.history) lines.push('  ' + l)
  } else {
    lines.push(`HEAD: ${st.last_commit}`)
  }
  if (st.dirty) {
    lines.push(`未提交改动: ${st.changed} 个文件`)
    for (const l of st.pending || []) lines.push('  ' + l)
  } else {
    lines.push('未提交改动: 无')
  }
  if (!gitAvailable()) lines.push('（系统没有 git：快照已停用）')
  out.text = lines.join('\n')
  return structured(args, out)
}

/* ── 协议层 ─────────────────────────────────────────────────────────── */

export function callTool(params) {
  const name = params.name
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  try {
    if (name === 'kb_list') return callKbList(args)
    if (name === 'kb_read') return callKbRead(args)
    if (name === 'kb_search') return callKbSearch(args)
    if (name === 'kb_diag') return callKbDiag(args)
    if (name === 'kb_backlinks') return callKbBacklinks(args)
    if (name === 'kb_write') return callKbWrite(args)
    if (name === 'kb_hide') return callKbHide(args)
    if (name === 'kb_rename') return callKbRename(args)
    if (name === 'kb_init') return callKbInit(args)
    if (name === 'kb_register') return callKbRegister(args)
    if (name === 'kb_vcs_status') return callKbVcsStatus(args)
    return isErrorText(`未知工具: ${name === undefined ? 'None' : name}`)
  } catch (e) {
    // 兜底：任何异常都变成工具回执，不让 server 崩溃（Python 同）
    // KeyError 系（未注册的库等）在 Python 里 `str(e)` 带单引号，这里逐字复现
    const msg = e && e.message ? e.message : String(e)
    const text = e instanceof KbError && e.keyError ? `'${msg}'` : msg
    return isErrorText(`错误: ${text}`)
  }
}

/** 返回 `{result}` / `{error}` / null（通知不回包） */
export function handleRequest(msg) {
  const method = msg.method
  if (method === 'initialize') {
    return {
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'nodekb', version: VERSION },
      },
    }
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
  if (method === 'tools/list') return { result: { tools: TOOLS } }
  if (method === 'tools/call') return { result: callTool(msg.params || {}) }
  return {
    error: { code: -32601, message: `未知方法: ${method === undefined ? 'None' : method}` },
    id: msg.id === undefined ? null : msg.id,
  }
}

/**
 * 读 stdin 逐行处理。返回 Promise<number>：stdin 结束后 resolve 0。
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, log?: (msg:string)=>void}} [opts]
 */
export function serve({ input = process.stdin, output = process.stdout, log = null } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity })
    rl.on('line', (line) => {
      const text = String(line).trim()
      if (!text) return
      let msg
      try {
        msg = JSON.parse(text)
      } catch {
        return // 非 JSON 行静默跳过（与 Python 一致）
      }
      if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return
      let resp
      try {
        resp = handleRequest(msg)
      } catch (e) {
        // 理论上 handleRequest 不抛（工具异常已在 callTool 里兜成回执）；
        // 真抛了也不能崩：按 JSON-RPC 内部错误回一包。
        const message = e && e.message ? e.message : String(e)
        if (log) log(`请求处理失败: ${message}`)
        resp = { error: { code: -32603, message: `内部错误: ${message}` } }
      }
      if (resp === null) return
      if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return // 通知：执行但不回包
      const out = { jsonrpc: JSON_RPC_VERSION, id: msg.id }
      Object.assign(out, resp)
      try {
        output.write(JSON.stringify(out) + '\n')
      } catch (e) {
        if (log) log(`写 stdout 失败: ${e && e.message}`)
      }
    })
    rl.on('close', () => resolve(0))
    rl.on('error', (e) => {
      if (log) log(`stdin 读失败: ${e && e.message}`)
      resolve(0)
    })
  })
}
