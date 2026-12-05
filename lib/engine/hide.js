/**
 * hide —— 把节点「归档」（移进同目录的 `.hidden/`）或取消归档。
 *
 * 归档的语义是「留档但不陈列」：TID 与父节点不变，引用不悬空，只是默认不进目录/检索/图。
 * 落地方式分三类：
 *   - 文件节点：整份 md 移进 / 移出同目录的 `.hidden/`（TID 天然不变）。
 *   - 文件夹节点：整个目录移进 / 移出同目录的 `.hidden/<目录名>/`；解析器会在
 *     `.hidden/` 里按原路径补建目录节点，整棵子树的 TID 与引用都不变。
 *   - `##` 段节点与 `<node>` 显式节点：把正文从原文件里**搬走**，写进同目录 `.hidden/`
 *     的归档文档。落盘形态是显式节点 `<node name="原TID" parent="原父" hidden="true">`，
 *     所以 TID 与父子关系都保住；恢复时按 `.hidden/.archive.json` 里记的原文件与锚点插回去。
 *
 * 归档文档按体积打包：优先追加到 `.hidden/` 里尚未达到上限（`rules.json` 的
 * `limits.bytes`，缺省 12288 字节）的第一份 .md；放不下就新建一份。
 *
 * 仍是「父节点隐藏导致不可见」不在这里处理——那要改父节点，工具层会给出提示。
 */

import fs from 'node:fs'
import path from 'node:path'
import { HIDDEN_SUFFIX, ROOT_TID, parse_library } from './mdlib.js'
import { bytesFor, loadRules, rulesDirKey } from './rules.js'

const DEFAULT_LIMIT = 12288
const INDEX = '.archive.json'

function fail(msg) {
  throw new Error(msg)
}

function splitAll(raw) {
  return raw.split(/\r\n|\n|\r/)
}

function eolOf(raw) {
  return raw.includes('\r\n') ? '\r\n' : '\n'
}

/** 节点 source 里存的是「绝对路径#L1-L22」 */
function fileOf(node) {
  return String(node.source || '').split('#')[0]
}

function relOf(lib, abs) {
  return path.relative(lib.nodekb, abs).split(path.sep).join('/')
}

function lineOf(node) {
  const m = /#L(\d+)/.exec(node.source || '')
  return m ? Number(m[1]) : 0
}

/** 节点正文最后一行在源文件里的行号（1 起）；正文为空时退回标题行 */
function lastLineOf(node) {
  const lines = node.lines || []
  return lines.length ? Number(lines[lines.length - 1]) : lineOf(node)
}

function slugOf(tid) {
  const tail = String(tid || '').split(':').pop() || 'arch'
  const s = tail
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return s || 'arch'
}

// ── 归档索引（`.hidden/.archive.json`） ──────────────────────────────────────
// 记录「哪个 TID 从哪个文件搬到了哪份归档文档」，恢复时靠它插回原位。
// 单独一个 JSON 而不是正文注释：注释会进节点正文，读归档内容时全是噪音。

function indexPath(dir) {
  return path.join(dir, INDEX)
}

function readIndex(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(indexPath(dir), 'utf8'))
    if (j && typeof j === 'object' && j.entries && typeof j.entries === 'object') return j
  } catch {
    /* 没有或写坏了：当作空表，恢复时报「没有归档记录」 */
  }
  return { version: 1, entries: {} }
}

function writeIndex(dir, idx) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(indexPath(dir), JSON.stringify(idx, null, 2) + '\n', 'utf8')
}

// ── 定位要搬走的原文范围 ─────────────────────────────────────────────────────

/** 段节点：标题行 .. 正文最后一行（含段内嵌的显式子节点，它们后面可能还有段正文） */
function sectionSpan(lines, node, rel, childLast = 0) {
  const at = lineOf(node) - 1
  if (at < 0 || at >= lines.length || !/^\s{0,3}#{2}\s/.test(lines[at])) {
    fail(`无法定位段标题（${rel} 第 ${at + 1} 行）；文件可能已被改动，先 kb_read 重看`)
  }
  const last = Math.min(Math.max(lastLineOf(node), childLast) - 1, lines.length - 1)
  return { start: at, end: Math.max(at, last) }
}

/** 显式节点：开标签 .. 与之配对的 `</node>`（围栏里的内容不算结构） */
function nodeSpan(lines, node, rel) {
  const start = lineOf(node) - 1
  if (start < 0 || start >= lines.length || !/^\s*<node\b/.test(lines[start])) {
    fail(`无法定位 <node> 开标签（${rel} 第 ${start + 1} 行）；文件可能已被改动，先 kb_read 重看`)
  }
  if (lines[start].includes('</node>')) return { start, end: start, inline: true } // 单行 <node>…</node>
  let fence = null
  let depth = 0
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]
    const fm = /^\s*(```|~~~)/.exec(line)
    if (fm) {
      if (fence === null) fence = fm[1]
      else if (fence === fm[1]) fence = null
      continue
    }
    if (fence !== null) continue
    const t = line.replace(/^\s+/, '')
    if (t.startsWith('<node')) {
      if (!t.includes('</node>')) depth++
    } else if (t === '</node>') {
      depth--
      if (depth === 0) return { start, end: i }
    }
  }
  fail(`「${node.tid}」的 <node> 没有找到配对的 </node>（${rel}）；先手动修好再归档`)
}

/** 节点在源文件里的结构末行（1 起）：段看正文最后一行，显式节点看到配对的 `</node>` */
function spanEndOf(lines, node, rel) {
  const span = node.kind === 'section' ? sectionSpan(lines, node, rel) : nodeSpan(lines, node, rel)
  return span.end + 1
}

// ── 归档文档的选择与写入 ──────────────────────────────────────────────────────

function limitFor(lib, rel) {
  const { rules } = loadRules(lib.nodekb)
  const n = bytesFor(rules, rulesDirKey(rel))
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LIMIT
}

/** 选一份放得下的归档文档；都放不下就新建 */
function pickDoc(dirAbs, tid, pieceBytes, limit) {
  fs.mkdirSync(dirAbs, { recursive: true })
  const names = fs
    .readdirSync(dirAbs)
    .filter((f) => /\.md$/i.test(f))
    .sort()
  for (const name of names) {
    const abs = path.join(dirAbs, name)
    const size = Buffer.byteLength(fs.readFileSync(abs, 'utf8'), 'utf8')
    if (size + 1 + pieceBytes <= limit) return { abs, size, created: false }
  }
  const base = `${slugOf(tid)}.md`
  if (!fs.existsSync(path.join(dirAbs, base))) return { abs: path.join(dirAbs, base), size: 0, created: true }
  for (let i = 2; ; i++) {
    const name = `${slugOf(tid)}-${i}.md`
    const abs = path.join(dirAbs, name)
    if (!fs.existsSync(abs)) return { abs, size: 0, created: true }
  }
}

function appendPiece(abs, lines, eol, size) {
  const piece = lines.join(eol)
  const cur = size ? fs.readFileSync(abs, 'utf8') : ''
  const text = cur === '' ? piece + eol : cur.replace(/\s*$/, '') + eol + eol + piece + eol
  fs.writeFileSync(abs, text, 'utf8')
}

/** 把开标签（或段标题）原样保留，只加隐藏标记 —— 恢复时按原文还原，作者的属性顺序也不丢 */
function withHidden(head) {
  if (/\shidden\s*=/.test(head)) return head.replace(/(\shidden\s*=\s*)("[^"]*"|'[^']*'|\S+)/, ' hidden="true"')
  return head.replace(/(\s*)(\/?>)\s*$/, ' hidden="true"$2')
}

/** 归档落盘形态：显式节点包住正文，name/parent 原样，确保 TID 不漂移 */
function wrapperOf(head, body) {
  return [withHidden(head), ...body, '</node>']
}

/**
 * 段节点的 TID 是否「按标题编号」的稳定 TID。
 * 未编号的段用的是位置序号，搬走一条后面的会整体前移、与归档节点撞 TID——
 * 这类段归档时改用 `<文件TID>:archived-N` 这个名字，恢复时仍按 `##` 标题还原。
 */
function stableSectionTid(node) {
  const first = String(node.title || '')
    .trim()
    .split(/\s+/)[0]
    .replace(/[。：:]+$/, '')
  return /^\d+(\.\d+)*$/.test(first)
}

function archiveTidOf(lib, node) {
  if (node.kind !== 'section' || stableSectionTid(node)) return node.tid
  for (let i = 1; ; i++) {
    const t = `${node.parent_tid}:archived-${i}`
    if (!lib.nodes.has(t)) return t
  }
}

/** 某节点的全部后代（子节点的 `parent` 可能写死在开标签里，搬走时要一起处理） */
function descendantsOf(lib, tid) {
  const out = []
  const walk = (parent) => {
    for (const n of lib.nodes.values()) {
      if (n.tid === parent || n.parent_tid !== parent) continue
      out.push(n)
      walk(n.tid)
    }
  }
  walk(tid)
  return out
}

/** 把「父指向我」的显式属性改成归档用的新 TID（只动 parent，不碰正文） */
function reparentLines(lines, from, to) {
  return lines.map((l) => l.split(`parent="${from}"`).join(`parent="${to}"`).split(`parent='${from}'`).join(`parent='${to}'`))
}

// ── 归档 / 恢复一个段或显式节点 ──────────────────────────────────────────────

function archiveNode(lib, node) {
  const abs = fileOf(node)
  const rel = relOf(lib, abs)
  const raw = fs.readFileSync(abs, 'utf8')
  const eol = eolOf(raw)
  const lines = splitAll(raw)
  const kids = descendantsOf(lib, node.tid)
  const childLast = kids.length ? Math.max(...kids.map((k) => spanEndOf(lines, k, rel))) : 0
  const span =
    node.kind === 'section' ? sectionSpan(lines, node, rel, childLast) : nodeSpan(lines, node, rel)
  const head = lines[span.start]
  const inlineInner = span.inline ? head.replace(/^[^>]*>/, '').replace(/<\/node>[\s\S]*$/, '').trim() : ''
  let body = span.inline
    ? inlineInner
      ? [inlineInner]
      : []
    : node.kind === 'section'
      ? lines.slice(span.start + 1, span.end + 1)
      : lines.slice(span.start + 1, span.end)
  // 锚点：原位置前后的同级兄弟。恢复时优先插在「前一个」后面，没有就插在「后一个」前面，
  // 都没有（文件里只有它一条）才落到文件末尾。
  const sibs = [...lib.nodes.values()]
    .filter((n) => n.parent_tid === node.parent_tid && n.tid !== node.tid)
    .sort((a, b) => a.sort - b.sort)
  const before = sibs.filter((n) => n.sort < node.sort)
  const after = sibs.filter((n) => n.sort > node.sort)
  // 锚点存成「找得回的东西」而不是裸 TID：段节点的 TID 里带位置序号，摘掉前一段后后一段
  // 的序号会前移（doc:c:2 → doc:c:1），按 TID 找必然落空。段用标题找，显式节点用 TID。
  const anchorOf = (n) => (n.kind === 'section' ? { kind: 'section', title: n.title } : { kind: n.kind, tid: n.tid })
  const prevAnchor = before.length ? anchorOf(before[before.length - 1]) : null
  const nextAnchor = after.length ? anchorOf(after[0]) : null

  const hd = path.join(path.dirname(abs), '.hidden')
  const atid = archiveTidOf(lib, node)
  const renamed = atid !== node.tid ? { from: node.tid, to: atid } : null
  if (renamed) body = reparentLines(body, node.tid, atid)
  const q = (s) => String(s ?? '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim()
  const piece =
    node.kind === 'section'
      ? [
          `<node name="${q(atid)}" title="${q(node.title)}" type="${q(node.type)}" parent="${q(node.parent_tid)}" hidden="true">`,
          ...body,
          '</node>',
        ]
      : wrapperOf(head, body)
  const pieceBytes = Buffer.byteLength(piece.join(eol) + eol, 'utf8')
  const limit = limitFor(lib, rel)
  // 单条正文本身就超上限时没法再拆（拆了就不是同一个节点），只能单独成文并让 diag 报体积 warning
  const oversize = pieceBytes > limit ? { bytes: pieceBytes, limit } : null
  const doc = pickDoc(hd, atid, pieceBytes, limit)
  appendPiece(doc.abs, piece, eol, doc.size)

  // 再从原文件里摘掉：先写归档再删原文，中途失败也不会丢内容
  lines.splice(span.start, span.end - span.start + 1)
  // 摘掉后留下的双空行收成一个，否则反复归档/恢复会越攒越多
  while (lines[span.start] !== undefined && lines[span.start - 1] !== undefined && lines[span.start].trim() === '' && lines[span.start - 1].trim() === '') {
    lines.splice(span.start, 1)
  }
  fs.writeFileSync(abs, lines.join(eol), 'utf8')

  const idx = readIndex(hd)
  idx.entries[atid] = {
    kind: node.kind,
    tid: node.tid,
    file: rel,
    title: node.title,
    type: node.type,
    parent: node.parent_tid,
    head,
    renamed,
    oversize,
    after: prevAnchor,
    before: nextAnchor,
    doc: relOf(lib, doc.abs),
    at: new Date().toISOString(),
  }
  writeIndex(hd, idx)

  return {
    rel,
    abs,
    tid: atid,
    originalTid: node.tid,
    kind: node.kind,
    hidden: true,
    archivedTo: relOf(lib, doc.abs),
    created: doc.created,
    renamed,
    oversize,
  }
}

/** 找到归档文档里包着这个 TID 的显式节点块 */
function findWrapper(lines, tid, rel) {
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].replace(/^\s+/, '')
    if (!t.startsWith('<node')) continue
    const m = /\bname\s*=\s*("([^"]*)"|'([^']*)')/.exec(lines[i])
    if (!m || (m[2] ?? m[3]) !== tid) continue
    return nodeSpan(lines, { tid, source: `#L${i + 1}` }, rel)
  }
  return null
}

function restoreArchived(lib, node) {
  const abs = fileOf(node)
  const hd = path.dirname(abs)
  const idx = readIndex(hd)
  const entry = idx.entries[node.tid]
  if (!entry) fail(`「${node.tid}」身上有隐藏标记，但 ${INDEX} 里没有归档记录——它可能是手写的 {hidden}/hidden="true"，直接改标记取消即可`)

  const docRel = entry.doc
  const docAbs = path.resolve(lib.nodekb, docRel)
  if (!fs.existsSync(docAbs)) fail(`归档文档不见了: ${docRel}（${INDEX} 里的记录还在；先手动核对）`)
  const raw = fs.readFileSync(docAbs, 'utf8')
  const eol = eolOf(raw)
  const docLines = splitAll(raw)
  const span = findWrapper(docLines, node.tid, docRel)
  if (!span) fail(`归档文档 ${docRel} 里找不到 <node name="${node.tid}"> 的开标签`)
  const inner = span.inline
    ? docLines[span.start].replace(/^[^>]*>/, '').replace(/<\/node>[\s\S]*$/, '').trim()
    : ''
  const body = span.inline ? (inner ? [inner] : []) : docLines.slice(span.start + 1, span.end)
  docLines.splice(span.start, span.end - span.start + 1)
  if (docLines.join('').trim() === '') fs.rmSync(docAbs)
  else fs.writeFileSync(docAbs, docLines.join(eol), 'utf8')

  // 还原成原来的形态：段节点是原标题行，显式节点是原开标签（都按归档时记下的原文回写）
  const q = (s) => String(s ?? '').replace(/"/g, "'").replace(/[\r\n]+/g, ' ').trim()
  const head =
    entry.head ||
    (entry.kind === 'section'
      ? `## ${entry.title}`
      : `<node name="${q(node.tid)}"${entry.title && entry.title !== node.tid ? ` title="${q(entry.title)}"` : ''}>`)
  const restored =
    entry.kind === 'section'
      ? [head, ...body]
      : [head.replace(/\s+hidden(\s*=\s*("[^"]*"|'[^']*'|\S+))?/, ''), ...body, '</node>']

  const srcAbs = path.resolve(lib.nodekb, entry.file)
  if (!fs.existsSync(srcAbs)) fail(`原文件不见了: ${entry.file}（归档内容仍在 ${docRel}）`)
  const srcRaw = fs.readFileSync(srcAbs, 'utf8')
  const srcEol = eolOf(srcRaw)
  const srcLines = splitAll(srcRaw)

  let at = srcLines.length
  const sameFile = (n) => n && path.normalize(fileOf(n)) === path.normalize(srcAbs)
  // 兼容旧索引里的裸 TID 字符串；新索引用 {kind,title} / {kind,tid}
  const resolveAnchor = (a) => {
    if (!a) return null
    if (typeof a === 'string') return lib.nodes.get(a) || null
    if (a.tid) return lib.nodes.get(a.tid) || null
    return (
      [...lib.nodes.values()].find(
        (n) => n.kind === a.kind && n.title === a.title && path.normalize(fileOf(n)) === path.normalize(srcAbs),
      ) || null
    )
  }
  const anchorAfter = resolveAnchor(entry.after)
  const anchorBefore = resolveAnchor(entry.before)
  if (sameFile(anchorAfter)) at = Math.min(lastLineOf(anchorAfter), srcLines.length)
  else if (sameFile(anchorBefore)) at = Math.max(0, lineOf(anchorBefore) - 1)
  const rest = [...restored]
  if (at > 0 && srcLines[at - 1].trim() !== '') rest.unshift('')
  if (at < srcLines.length && srcLines[at].trim() !== '') rest.push('')
  srcLines.splice(at, 0, ...rest)
  fs.writeFileSync(srcAbs, srcLines.join(srcEol), 'utf8')

  // 归档时因为标题没编号而改了 TID 的，子节点里写死的 parent 要跟着改回来
  if (entry.renamed && entry.kind === 'section') {
    const fresh = parse_library(lib.nodekb, [])
    const restNode = [...fresh.values()].find(
      (n) => n.kind === 'section' && path.normalize(fileOf(n)) === path.normalize(srcAbs) && lineOf(n) === at + 1,
    )
    if (restNode && restNode.tid !== entry.renamed.to) {
      const block = reparentLines(srcLines.slice(at, at + rest.length), entry.renamed.to, restNode.tid)
      srcLines.splice(at, rest.length, ...block)
      fs.writeFileSync(srcAbs, srcLines.join(srcEol), 'utf8')
    }
  }

  delete idx.entries[node.tid]
  if (Object.keys(idx.entries).length) writeIndex(hd, idx)
  else if (fs.existsSync(indexPath(hd))) fs.rmSync(indexPath(hd))

  return { rel: entry.file, abs: srcAbs, tid: node.tid, kind: entry.kind, hidden: false, archivedTo: docRel }
}

// ── 手写标记的兼容路径（1.6.0 之前的载体，恢复时直接去标记） ────────────────

function stripSectionMarker(lib, node) {
  const abs = fileOf(node)
  const raw = fs.readFileSync(abs, 'utf8')
  const eol = eolOf(raw)
  const lines = splitAll(raw)
  const at = lineOf(node) - 1
  if (at < 0 || !HIDDEN_SUFFIX.test(lines[at] || '')) fail(`「${node.tid}」的标题里没有 {hidden}`)
  lines[at] = lines[at].replace(HIDDEN_SUFFIX, '')
  fs.writeFileSync(abs, lines.join(eol), 'utf8')
  return { rel: relOf(lib, abs), abs, tid: node.tid, kind: 'section', hidden: false }
}

function stripNodeMarker(lib, node) {
  const abs = fileOf(node)
  const raw = fs.readFileSync(abs, 'utf8')
  const eol = eolOf(raw)
  const lines = splitAll(raw)
  const at = lineOf(node) - 1
  const line = lines[at] || ''
  const attrRe = /\s+hidden\s*=\s*("[^"]*"|'[^']*')/
  if (!attrRe.test(line)) fail(`「${node.tid}」的开标签里没有 hidden 属性`)
  lines[at] = line.replace(attrRe, '')
  fs.writeFileSync(abs, lines.join(eol), 'utf8')
  return { rel: relOf(lib, abs), abs, tid: node.tid, kind: 'node', hidden: false }
}

/** 文件节点：整份文件移进 / 移出同目录的 `.hidden/` */
function toggleFile(lib, node, hidden) {
  if (!fileOf(node)) fail(`「${node.tid}」没有文件路径信息，无法做文件级归档`)
  const abs = path.normalize(fileOf(node))
  if (!fs.existsSync(abs)) fail(`文件不存在: ${relOf(lib, abs)}`)
  const dir = path.dirname(abs)
  const name = path.basename(abs)
  const inArchive = path.basename(dir) === '.hidden'
  if (hidden) {
    if (inArchive) fail(`「${node.tid}」已经是归档文件（就在 .hidden/ 里）`)
    const hd = path.join(dir, '.hidden')
    const dest = path.join(hd, name)
    if (fs.existsSync(dest)) fail(`归档目录里已有同名文件: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
    fs.mkdirSync(hd, { recursive: true })
    fs.renameSync(abs, dest)
    return {
      rel: relOf(lib, dest),
      abs: dest,
      tid: node.tid,
      kind: 'file',
      hidden: true,
      moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}`,
    }
  }
  if (!inArchive) fail(`「${node.tid}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点`)
  const dest = path.join(path.dirname(dir), name)
  if (fs.existsSync(dest)) fail(`上级目录已有同名文件: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
  fs.renameSync(abs, dest)
  return {
    rel: relOf(lib, dest),
    abs: dest,
    tid: node.tid,
    kind: 'file',
    hidden: false,
    moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}`,
  }
}

/** 目录当前所在位置的原位置：`…/.hidden/<名字>` → `…/<名字>`；不在归档里就返回自身。 */
function originOf(abs) {
  const dir = path.dirname(abs)
  if (path.basename(dir) !== '.hidden') return abs
  return path.join(path.dirname(dir), path.basename(abs))
}

/** 从库根到 abs 之间有几层 `.hidden`（>1 说明它被套在别的归档目录里）。 */
function hiddenDepth(lib, abs) {
  const rel = path.relative(path.normalize(lib.nodekb), path.normalize(abs))
  return rel.split(path.sep).filter((s) => s === '.hidden').length
}

/**
 * 文件夹节点：整个目录移进 / 移出同目录的 `.hidden/<目录名>/`。
 *
 * 目录节点在 `.hidden/` 里由解析器按原路径补回（TID 与父子关系不变），所以整棵子树
 * 的引用都不悬空；里面的 `.hidden/` 原样保留（那是文件级归档，恢复外层时不曝光）。
 */
function toggleFolder(lib, node, hidden) {
  if (!node.dir) fail(`「${node.tid}」没有目录路径信息，无法做目录级归档`)
  const abs = path.normalize(String(node.dir))
  if (abs === path.normalize(lib.nodekb)) fail('库根目录不能归档')
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) fail(`目录不存在: ${relOf(lib, abs)}`)
  const dir = path.dirname(abs)
  const name = path.basename(abs)
  const inArchive = path.basename(dir) === '.hidden'
  if (hidden) {
    if (node.hidden_self) fail(`「${node.tid}」已经属于归档内容（在 .hidden/ 目录里）`)
    if (node.hidden) fail(`「${node.tid}」因为父节点隐藏而不可见；要把它单独归档，先取消父节点的隐藏`)
    const dest = path.join(dir, '.hidden', name)
    if (fs.existsSync(dest)) fail(`归档目录里已有同名目录: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.renameSync(abs, dest)
    return {
      rel: relOf(lib, dest),
      abs: dest,
      tid: node.tid,
      kind: 'folder',
      hidden: true,
      moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}`,
    }
  }
  if (!node.hidden_self) fail(`「${node.tid}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点`)
  // 直接父目录是 `.hidden/` 之外，路径上还套着别的 `.hidden/` 也算「在归档内部」：
  // 先归档 plans/2025 再归档 plans 时，内层会落在 …/.hidden/plans/.hidden/2025。
  if (!inArchive || hiddenDepth(lib, abs) > 1) {
    fail(`「${node.tid}」在归档目录内部，不能单独恢复；先恢复外层目录`)
  }
  const dest = path.join(path.dirname(dir), name)
  if (fs.existsSync(dest)) fail(`上级目录已有同名目录: ${relOf(lib, dest)}（先手动处理，避免覆盖）`)
  fs.renameSync(abs, dest)
  return {
    rel: relOf(lib, dest),
    abs: dest,
    tid: node.tid,
    kind: 'folder',
    hidden: false,
    moved: `${relOf(lib, abs)} → ${relOf(lib, dest)}`,
  }
}

/**
 * @param {string} target 节点 TID（文件 / 文件夹 / 段 / `<node>` 均可），或库内相对路径
 *   （文件夹恢复时原位置与归档后的 `.hidden/…` 位置都认）
 * @param {boolean} hidden true = 归档，false = 取消归档
 * @returns {{rel:string, abs:string, tid:string, kind:string, hidden:boolean, moved?:string, archivedTo?:string}}
 */
export function setHidden(lib, target, hidden) {
  const t = String(target || '').trim()
  if (!t) fail('target 必填：节点 TID（文件、文件夹、`##` 段、`<node>` 都可以），或库内相对路径（.md / 目录）')
  let node = lib.nodes.get(t)
  if (!node) {
    const looksPath = /\.md$/i.test(t) || t.includes('/') || t.includes('\\')
    if (!looksPath) fail(`库里没有节点「${t}」。kb_read mode=toc 可查 TID。`)
    const abs = path.resolve(lib.nodekb, t)
    node = [...lib.nodes.values()].find(
      (n) =>
        (n.kind === 'file' && path.normalize(fileOf(n)) === abs) ||
        (n.kind === 'folder' &&
          n.dir &&
          (path.normalize(n.dir) === abs || originOf(path.normalize(n.dir)) === abs)),
    )
    if (!node) fail(`库里没有这个文件/目录节点: ${relOf(lib, abs)}`)
  }
  if (node.tid === ROOT_TID || node.kind === 'root') fail('「root」是库根节点，不能归档')
  if (node.kind === 'folder') return toggleFolder(lib, node, hidden)
  if (node.kind === 'file') {
    if (hidden && node.hidden_self) fail(`「${node.tid}」已经是归档文件（就在 .hidden/ 里）`)
    if (!hidden && !node.hidden_self) fail(`「${node.tid}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点`)
    return toggleFile(lib, node, hidden)
  }
  if (hidden) {
    if (node.hidden_self) fail(`「${node.tid}」已经是隐藏节点`)
    if (node.hidden) fail(`「${node.tid}」因为父节点隐藏而不可见；要把它单独归档，先取消父节点的隐藏`)
    return archiveNode(lib, node)
  }
  if (!node.hidden) fail(`「${node.tid}」本来就不是隐藏节点`)
  // 归档过（`.hidden/` 里的容器节点）→ 按索引还原；手写标记 → 直接去标记
  const dirAbs = path.dirname(fileOf(node))
  if (path.basename(dirAbs) === '.hidden' && readIndex(dirAbs).entries[node.tid]) {
    return restoreArchived(lib, node)
  }
  if (node.kind === 'section') return stripSectionMarker(lib, node)
  return stripNodeMarker(lib, node)
}
