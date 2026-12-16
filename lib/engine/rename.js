/**
 * rename —— 改文件节点名并把 [[TID]] 引用一起搬走。
 *
 * 为什么需要它：nodekb 的 TID 由「文件夹 TID + 文件名 slug」派生，
 * 所以重命名一个 md 会让它的 TID 变掉，散落各处的 `[[doc:03-x]]` 立刻变成悬空引用。
 * 手工改名的代价是事后跑 kb_diag 再逐个 grep，所以把「改名 + 重写引用」做成一个原子动作。
 *
 * 三条纪律（抄 dsh-tiddlywiki 的教训）：
 * 1. 写前重读：算好新内容后再 stat 一次，mtime/size 变了就跳过并报出来，绝不覆盖别人刚改的东西。
 * 2. 围栏内的 `[[...]]` 不重写（parser 也不把它当引用，改了反而破坏示例代码）。
 * 3. 只改 TID 这一层：`[[old]]` 与 `[[old:1.2]]` 都搬，`[[oldx]]` 这种前缀相同的别动。
 */

import fs from 'node:fs'
import path from 'node:path'
import { codeRegions, is_valid_tid, slugify, makeFenceTracker } from './parse.js'
import { collectDefs, locateDefInText } from './defs.js'
import { ROOT_TID } from './mdlib.js'
import { resolve_path } from './render.js'

/** 把引用体（`[[…]]` 中间那段）换成新 TID；不是这个 TID 的返回 null。 */
function rewriteInner(inner, oldTid, newTid) {
  // 新语法：[[node="TID"]] / [[tscl='TID']]（双引号、单引号都认）
  const quoted = /^(node|tscl)\s*=\s*(["'])([^"']*)\2$/.exec(inner)
  if (quoted) {
    const [, kind, quote, id] = quoted
    if (id === oldTid) return `[[${kind}=${quote}${newTid}${quote}]]`
    if (id.startsWith(oldTid + ':')) return `[[${kind}=${quote}${newTid}${id.slice(oldTid.length)}${quote}]]`
    return null
  }
  // 旧语法：[[TID]] / [[TID:子节点]]
  if (inner === oldTid) return `[[${newTid}]]`
  if (inner.startsWith(oldTid + ':')) return `[[${newTid}${inner.slice(oldTid.length)}]]`
  return null
}

/** 把 `<node tid="oldTid…">`（以及 `name="oldTid…"` 别名）里的旧 TID 前缀换掉；不是它返回 null。 */
function rewriteAttr(value, oldTid, newTid) {
  if (value === oldTid) return newTid
  if (value.startsWith(oldTid + ':')) return newTid + value.slice(oldTid.length)
  return null
}

/** 把一段文本里的 oldTid 引用改写成 newTid（三种写法都覆盖，含 `oldTid:…` 子节点引用与 tid=/name= 属性）。 */
export function rewriteRefsInText(text, oldTid, newTid) {
  const lines = String(text).split('\n')
  const out = []
  let count = 0
  const fenceOf = makeFenceTracker() // 围栏里的示例引用不算数，改了反而破坏示例
  for (const line of lines) {
    if (fenceOf(line) !== 'outside') {
      out.push(line)
      continue
    }
    let next = line.replace(/\[\[([^[\]]+)\]\]/g, (whole, inner) => {
      const swapped = rewriteInner(inner, oldTid, newTid)
      if (swapped === null) return whole
      count += 1
      return swapped
    })
    // 节点属性里的 TID 也是引用，改名后必须跟着走：
    // - tid= / name=：漏了会留下旧 TID 的嵌套节点（diag 也看不出来）；
    // - parent=：漏了子节点会指向不存在的父，diag 直接报「孤儿节点」并 `exit_code 2`——
    //   等于改个文件名就把库改坏了，所以 parent 必须一起重写。
    // 单引号属性与双引号同等对待（解析器两种都认）。
    next = next.replace(/(\b(?:tid|name|parent)\s*=\s*)(["'])([^"']*)\2/g, (whole, pre, quote, value) => {
      const swapped = rewriteAttr(value, oldTid, newTid)
      if (swapped === null) return whole
      count += 1
      return pre + quote + swapped + quote
    })
    out.push(next)
  }
  return { text: out.join('\n'), count }
}

function absOf(lib, node) {
  // source 是「绝对路径#L1-L22」（相对路径只在库根被移走时才可能出现）
  const raw = String(node.source || '').split('#')[0]
  if (!raw) return ''
  return path.isAbsolute(raw) ? path.normalize(raw) : path.join(lib.nodekb, raw)
}

function relOf(lib, abs) {
  return path.relative(lib.nodekb, abs).split(path.sep).join('/')
}

/** 收集库里所有 md（跳过点开头的文件/目录；这是改名引用替换的保守遍历，与解析器可见性无关——
 *  解析器仍会解析点文件）。
 *  `opts.hidden` 时连 `.hidden/` 归档目录一起走：定义改名必须把归档里指向旧 ID 的引用也搬走，
 *  否则默认 kb_diag 会因为一处悬空的 [[tscl="旧"]] 直接报 error。 */
function allMarkdown(nodekb, opts = {}) {
  const out = []
  const walk = (d) => {
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) {
        if (!(opts.hidden && e.name === '.hidden' && e.isDirectory())) continue
      }
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.md')) out.push(p)
    }
  }
  walk(nodekb)
  return out
}

/** 定义改名用的引用替换：`[[tscl="旧"]]`（单双引号）与旧语法 `[[旧]]` 换成新 ID。
 *  只做**整 ID 相等**替换——定义不是节点，没有 `旧:子节点` 那种前缀迁移；
 *  围栏块与行内代码里的示例原样保留（解析器也不把那里当引用）。 */
export function rewriteDefRefsInText(text, oldId, newId) {
  let count = 0
  const swap = (seg) => {
    let s = seg.replace(/\[\[tscl\s*=\s*(["'])([^"'\]]*)\1\]\]/g, (whole, quote, id) => {
      if (id !== oldId) return whole
      count += 1
      return `[[tscl=${quote}${newId}${quote}]]`
    })
    s = s.replace(/\[\[([^[\]]+)\]\]/g, (whole, inner) => {
      if (inner !== oldId) return whole
      count += 1
      return `[[${newId}]]`
    })
    return s
  }
  const out = []
  const fenceOf = makeFenceTracker()
  for (const line of String(text).split('\n')) {
    if (fenceOf(line) !== 'outside') {
      out.push(line)
      continue
    }
    const regions = codeRegions(line)
    let pos = 0
    let next = ''
    for (const [s, e] of regions) {
      if (s < pos) continue
      next += swap(line.slice(pos, s)) + line.slice(s, e)
      pos = e
    }
    next += swap(line.slice(pos))
    out.push(next)
  }
  return { text: out.join('\n'), count }
}

/**
 * 改一个 tscl 定义的 ID，并把全库指向它的真实引用一起搬过去。
 *
 * 和文件改名的差别：定义不是 TID 节点，没有「文件搬走 / 子节点跟着换根」这一步，
 * 全部动作就是「改开标签里的 id」+「精确替换引用」。
 * 并发纪律：第一次写盘前把全部拟改文件统一重读，任一份与算改法时不同就整次拒绝、零写入；
 * 写盘途中才发现变化就停下并报 status='partial' / skipped，绝不谎报全部成功。
 * @param {{nodekb:string, nodes:Map, defs?:Map}} lib openLibrary 的结果
 * @param {string} oldId 旧定义 ID（已去掉 `tscl:` 前缀）
 * @param {string} newId 新定义 ID（完整 ID，不做 slugify）
 * @param {{dryRun?:boolean}} [opts]
 */
export function renameDef(lib, oldId, newId, opts = {}) {
  const nodes = lib.nodes
  const from = String(oldId || '').trim()
  const to = String(newId || '').trim()
  if (!from) throw new Error('target 里的定义 ID 不能为空（写法：tscl:fact:old）')
  if (!to) throw new Error('new_name 不能为空：定义改名要给完整的新定义 ID（如 fact:new）')
  const defs = lib.defs instanceof Map ? lib.defs : collectDefs(nodes).defs
  const def = defs.get(from)
  if (!def) {
    throw new Error(`未找到定义 <tscl id="${from}">（先 kb_read target=<所在节点> 或用 GET /defs 看定义清单）`)
  }
  if (def.count > 1) {
    throw new Error(
      `定义 <tscl id="${from}"> 重复 ${def.count} 处（${def.owners.join('、')}），来源不唯一，拒绝改名。先合并成一处`,
    )
  }
  if (to === from) throw new Error('新旧定义 ID 相同，没有要改的')
  if (!is_valid_tid(to)) {
    throw new Error(
      `新定义 ID「${to}」无法被现行定义/引用语法安全表示：` +
        `要以小写字母、数字或中文开头，只含 a-z 0-9 中文 与 : . _ -（定义标签与 [[tscl="…"]] 同一口径）`,
    )
  }
  const other = defs.get(to)
  if (other) throw new Error(`新定义 ID「${to}」已被别的定义占用（定义在 ${other.ownerTid}）`)
  if (nodes.has(to)) {
    throw new Error(`新定义 ID「${to}」与节点 TID 撞名。定义与节点共用一个命名空间，换一个 ID`)
  }
  const owner = nodes.get(def.ownerTid)
  if (!owner) throw new Error(`定义 <tscl id="${from}"> 的 owner 节点「${def.ownerTid}」不在库里，先跑一次 kb_diag`)
  const ownerAbs = absOf(lib, owner)
  if (!ownerAbs || !fs.existsSync(ownerAbs)) throw new Error(`定义所在文件不存在: ${relOf(lib, ownerAbs)}`)

  const report = {
    kind: 'def',
    from,
    to,
    tid: from,
    new_tid: to,
    owner: def.ownerTid,
    owner_path: relOf(lib, ownerAbs),
    dry_run: Boolean(opts.dryRun),
    rewritten: [],
    skipped: [],
  }

  // 先算出要改哪些文件（读 → 重算），最后才逐个落盘
  const edits = []
  for (const file of allMarkdown(lib.nodekb, { hidden: true })) {
    let text
    let st1
    try {
      st1 = fs.statSync(file)
      text = fs.readFileSync(file, 'utf8')
    } catch (e) {
      throw new Error(`未改动任何文件：读不到 ${relOf(lib, file)}（${e.message}）。改名需要一致快照，重新执行一次即可`)
    }
    if (!text.includes(from)) continue
    let next = text
    let tag = false
    const original = text
    if (file === ownerAbs) {
      const hits = locateDefInText(text, from)
      if (hits.length !== 1) {
        throw new Error(
          `无法在 ${relOf(lib, file)} 里唯一定位 <tscl id="${from}">（命中 ${hits.length} 处）：` +
            `库里的定义表可能已经过期，先跑一次 kb_diag`,
        )
      }
      const h = hits[0]
      next = next.slice(0, h.openStart) + h.openTag.replace(`id="${from}"`, `id="${to}"`) + next.slice(h.openEnd)
      tag = true
    }
    const swapped = rewriteDefRefsInText(next, from, to)
    if (!tag && !swapped.count) continue
    edits.push({ file, st1, original, next: swapped.text, count: swapped.count, tag })
  }
  // 定义标签所在文件先写：部分落盘时至少定义名先到位，不会出现「引用全换成新 ID、定义却还是旧的」的悬空
  edits.sort((x, y) => Number(y.file === ownerAbs) - Number(x.file === ownerAbs))

  const listOf = (e) => {
    const row = { path: relOf(lib, e.file), count: e.count }
    if (e.tag) row.def = true
    return row
  }
  if (opts.dryRun) {
    for (const e of edits) report.rewritten.push(listOf(e))
    report.status = 'ok'
    return report
  }

  // 预检：第一次写盘前统一重读。只要有一个拟改文件在读取后变过，本次整次拒绝、零写入。
  // mtime/size 只是快；真正的一致性靠「重读到的正文与算改法时那份完全相同」。
  for (const e of edits) {
    let st2
    let now
    try {
      st2 = fs.statSync(e.file)
      now = fs.readFileSync(e.file, 'utf8')
    } catch (err) {
      throw new Error(`未改动任何文件：读不到 ${relOf(lib, e.file)}（${err.message}）。改名需要一致快照，重新执行一次即可`)
    }
    if (st2.mtimeMs !== e.st1.mtimeMs || st2.size !== e.st1.size || now !== e.original) {
      throw new Error(
        `未改动任何文件：${relOf(lib, e.file)} 在读取后被别的进程改过。` +
          `改名要么全部落盘、要么一处不改；重新执行一次改名即可（要确认现状先跑 kb_diag）`,
      )
    }
  }

  // 写盘：预检通过后正常情况下不会再有变化；万一有，保留现场并明确报告部分写入。
  let failed = false
  for (const e of edits) {
    try {
      if (failed) {
        report.skipped.push({ path: relOf(lib, e.file), why: '前面有文件没写成功，本次未再继续写' })
        continue
      }
      const st2 = fs.statSync(e.file)
      const now = fs.readFileSync(e.file, 'utf8')
      if (st2.mtimeMs !== e.st1.mtimeMs || st2.size !== e.st1.size || now !== e.original) {
        report.skipped.push({ path: relOf(lib, e.file), why: '写入前发现被改动，未覆盖' })
        failed = true
        continue
      }
      fs.writeFileSync(e.file, e.next, 'utf8')
      report.rewritten.push(listOf(e))
    } catch (err) {
      report.skipped.push({ path: relOf(lib, e.file), why: err.message })
      failed = true
    }
  }
  // renamed 只认「定义标签那一行确实落盘」；引用写了但定义没写，不能叫改名成功
  report.renamed = report.rewritten.some((r) => r.def === true)
  report.partial = report.skipped.length > 0
  report.status = report.partial ? 'partial' : 'ok'
  return report
}

/**
 * 重命名一个文件节点，并把它引用的 TID 搬过去。
 * @param {{nodekb:string, nodes:Map}} lib openLibrary 的结果
 * @param {string} target 文件节点 TID，或相对路径 `doc/03-x.md`
 * @param {string} newName 新文件名（.md 可省略）
 * @param {{dryRun?:boolean}} [opts]
 */
export function renameFileNode(lib, target, newName, opts = {}) {
  const nodes = lib.nodes
  const wanted = String(target || '').trim()
  if (!wanted) throw new Error('target 不能为空')

  // `tscl:定义ID` 是目标种类标记（定义不是节点，没有文件/TID 这一层）；裸 TID 与相对路径仍走文件改名
  if (/^tscl:/i.test(wanted)) return renameDef(lib, wanted.slice(5).trim(), String(newName || ''), opts)

  let node = nodes.get(wanted)
  if (!node) {
    // 允许直接给相对路径（doc/03-x.md、lessons/004-…）：走与 kb_read 相同的三级路径解析
    let tid = null
    try {
      tid = resolve_path(nodes, wanted)
    } catch {
      tid = null
    }
    if (tid) node = nodes.get(tid)
  }
  if (!node) {
    // source 存的是绝对路径，按「库根 + 相对路径」比较（大小写与分隔符都归一）
    const rel = wanted.split(path.sep).join('/').replace(/^\.?\/+/, '')
    const want = path.normalize(path.join(lib.nodekb, rel))
    node = [...nodes.values()].find((n) => n.kind === 'file' && absOf(lib, n) === want)
  }
  if (!node) throw new Error(`未找到节点: ${wanted}（可先 kb_read --toc 看 TID 清单；也可以给相对路径 doc/03-x.md）`)
  if (node.kind !== 'file') {
    throw new Error(`只能重命名文件节点；${node.tid} 是 ${node.kind} 节点（目录改名请直接改文件夹）`)
  }

  const from = absOf(lib, node)
  if (!fs.existsSync(from)) throw new Error(`源文件不存在: ${relOf(lib, from)}`)

  const rawName = String(newName || '').trim()
  if (!rawName) throw new Error('new_name 不能为空')
  // 改名只能在原目录内：带目录 / 带 .. 的名字会把文件搬出库（解析器随即当它不存在，引用全变死链）
  if (path.basename(rawName) !== rawName || /[\\/]/.test(rawName)) {
    throw new Error(`new_name 只能是文件名，不能带目录：「${rawName}」`)
  }
  if (rawName === '.' || rawName === '..' || rawName.startsWith('.')) {
    throw new Error(`new_name 不能是 . / .. 或以 . 开头（知识库文件命名约定：文件名不以点开头）：「${rawName}」`)
  }
  if (/[<>:"|?*\x00-\x1f]/.test(rawName)) {
    throw new Error(`new_name 里有文件名非法字符（< > : " | ? * 或控制字符）：「${rawName}」`)
  }
  if (/[. ]$/.test(rawName)) throw new Error(`new_name 不能以点或空格结尾（Windows 会悄悄去掉）：「${rawName}」`)
  let name = rawName
  if (!name.endsWith('.md')) name += '.md'
  const to = path.join(path.dirname(from), name)
  // 最后一道保险：连含 `..` 或异常分隔符的名字都不允许落到库外
  const libRoot = path.resolve(lib.nodekb)
  const toAbs = path.resolve(to)
  const inLib = process.platform === 'win32'
    ? toAbs.toLowerCase().startsWith(libRoot.toLowerCase() + path.sep)
    : toAbs.startsWith(libRoot + path.sep)
  if (!inLib) throw new Error(`新文件名会把文件搬到库外，已拒绝：「${rawName}」`)
  if (path.resolve(to) === path.resolve(from)) throw new Error('新旧文件名相同，没有要改的')

  // 只改大小写：Windows / macOS 的文件系统大小写不敏感，`existsSync(to)` 命中的就是它自己；
  // TID 也是小写的（slugify 会把大小写抹平），引用不需要动，只做一次文件系统改名
  const caseOnly = toAbs.toLowerCase() === path.resolve(from).toLowerCase()
  if (caseOnly) {
    const report = {
      from: relOf(lib, from),
      to: relOf(lib, to),
      tid: node.tid,
      new_tid: node.tid,
      case_only: true,
      dry_run: Boolean(opts.dryRun),
      rewritten: [],
      skipped: [],
    }
    if (opts.dryRun) return report
    // 直接 rename 在大小写不敏感的平台上可能被当成「同名」而不落盘，先中转一个临时名
    const tmp = `${from}.nkb-case-tmp`
    try {
      fs.renameSync(from, tmp)
      fs.renameSync(tmp, to)
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.renameSync(tmp, from)
      } catch {
        /* 回滚失败就让下面的报错带原始原因 */
      }
      throw new Error(`只改大小写的改名失败：${err.message}`)
    }
    report.renamed = true
    return report
  }
  if (fs.existsSync(to)) throw new Error(`目标已存在: ${relOf(lib, to)}`)

  const stem = name.replace(/\.md$/, '')
  const parent = node.parent_tid || ROOT_TID
  const newTid = parent === ROOT_TID ? slugify(stem) : `${parent}:${slugify(stem)}`
  if (newTid === node.tid) {
    throw new Error(`新文件名 slug 化后与旧 TID 相同（${newTid}），引用无需改动；只改大小写等请直接改文件`)
  }
  // 撞名检查必须查 TID，不能只查文件是否存在：Windows 上「03 a」与「03-a」slug 后是同一个 TID，
  // 改名成功后两个文件映射到同一 TID，解析器把后一个当「已跳过」，整份内容从库里消失。
  const occupant = nodes.get(newTid)
  if (occupant && occupant.tid !== node.tid) {
    // 报错一律给库内相对路径（和 1.5.2 定的口径一致）；source 里存的是绝对路径#L1
    const occAbs = String(occupant.source || '').split('#')[0]
    const occRel = occAbs ? relOf(lib, path.isAbsolute(occAbs) ? occAbs : path.resolve(lib.nodekb, occAbs)) : '(未知)'
    throw new Error(
      `新 TID「${newTid}」已被 ${occRel} 占用（文件名 slug 化后撞名）。` +
        `改名会让两个文件映射到同一个 TID，其中一个会静默消失——换一个文件名。`,
    )
  }

  const report = {
    from: relOf(lib, from),
    to: relOf(lib, to),
    tid: node.tid,
    new_tid: newTid,
    dry_run: Boolean(opts.dryRun),
    rewritten: [],
    skipped: [],
  }

  // 先算出要改哪些文件（读 → 重写），最后才动文件系统
  const edits = []
  for (const file of allMarkdown(lib.nodekb)) {
    let text
    let st1
    try {
      st1 = fs.statSync(file)
      text = fs.readFileSync(file, 'utf8')
    } catch (e) {
      report.skipped.push({ path: relOf(lib, file), why: `读失败: ${e.message}` })
      continue
    }
    if (!text.includes(node.tid)) continue
    const { text: next, count } = rewriteRefsInText(text, node.tid, newTid)
    if (!count) continue
    edits.push({ file, st1, next, count })
  }

  if (opts.dryRun) {
    for (const e of edits) report.rewritten.push({ path: relOf(lib, e.file), count: e.count })
    return report
  }

  fs.renameSync(from, to)
  report.renamed = true

  for (const e of edits) {
    const target2 = e.file === from ? to : e.file
    try {
      const st2 = fs.statSync(target2)
      if (st2.mtimeMs !== e.st1.mtimeMs || st2.size !== e.st1.size) {
        report.skipped.push({ path: relOf(lib, target2), why: '读后被改动，未覆盖' })
        continue
      }
      fs.writeFileSync(target2, e.next, 'utf8')
      report.rewritten.push({ path: relOf(lib, target2), count: e.count })
    } catch (err) {
      report.skipped.push({ path: relOf(lib, target2), why: err.message })
    }
  }

  return report
}

/** 人读的回执 */
export function formatRename(report) {
  if (report.kind === 'def') return formatDefRename(report)
  const lines = []
  const head = report.dry_run ? '（演练，未落盘）' : ''
  lines.push(`${head}已重命名「${report.from}」→「${report.to}」`)
  if (report.case_only) {
    lines.push(`只改了大小写，TID 仍是 ${report.tid}（解析器一律小写），引用无需改动`)
    return lines.join('\n')
  }
  lines.push(`TID: ${report.tid} → ${report.new_tid}`)
  if (report.rewritten.length) {
    const total = report.rewritten.reduce((s, r) => s + r.count, 0)
    lines.push(`更新了 ${total} 处引用（${report.rewritten.length} 个文件）`)
    for (const r of report.rewritten.slice(0, 10)) lines.push(`  - ${r.path}: ${r.count}`)
    if (report.rewritten.length > 10) lines.push(`  …另有 ${report.rewritten.length - 10} 个文件`)
  } else {
    lines.push('没有需要改写的引用')
  }
  if (report.skipped.length) {
    lines.push(`跳过 ${report.skipped.length} 个文件（未覆盖）：`)
    for (const s of report.skipped.slice(0, 10)) lines.push(`  - ${s.path}: ${s.why}`)
  }
  return lines.join('\n')
}

/** 定义改名的人读回执（与文件改名区分：改的是定义 ID，不是文件名/TID） */
function formatDefRename(report) {
  const lines = []
  const head = report.dry_run ? '（演练，未落盘）' : ''
  const partial = !report.dry_run && report.status === 'partial'
  if (partial) {
    if (report.renamed) {
      lines.push(`已部分完成（不是全部成功）：定义名已改成 <tscl id="${report.to}">，但还有文件没写`)
    } else {
      // 定义标签没落盘：绝不能出现「已重命名定义」或「定义标签本身变了」
      lines.push(`未完成改名：定义标签所在文件没有写成功，库仍是旧定义 <tscl id="${report.from}">`)
    }
  } else {
    lines.push(`${head}已重命名定义 <tscl id="${report.from}"> → <tscl id="${report.to}">`)
  }
  if (report.owner_path) lines.push(`定义在 ${report.owner_path}${report.owner ? `（${report.owner}）` : ''}`)
  // count 是「换了几个引用」；定义标签本身那次不算引用，所以这里可能真的是 0
  const refs = (report.rewritten || []).filter((r) => Number(r.count) > 0)
  const total = refs.reduce((s, r) => s + Number(r.count || 0), 0)
  if (total) {
    for (const r of refs.slice(0, 10)) lines.push(`改引用: ${r.path}（${r.count} 处）`)
    if (refs.length > 10) lines.push(`…另有 ${refs.length - 10} 个文件`)
  } else if (!partial) {
    lines.push('没有需要改写的引用（只有定义标签本身变了）')
  } else if (report.renamed) {
    lines.push('已写入的文件里没有需要改写的引用')
  }
  if (report.skipped.length) {
    lines.push(`跳过 ${report.skipped.length} 个文件（未写全）：`)
    for (const s of report.skipped.slice(0, 10)) lines.push(`  - ${s.path}: ${s.why}`)
  }
  if (partial) lines.push('部分写入不回滚、也不自动快照：先跑 kb_diag 看现状，再决定是否重跑这次改名')
  return lines.join('\n')
}
