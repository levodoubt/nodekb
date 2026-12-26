/**
 * render —— 基于内存节点模型的渲染层（md 即库，无持久化状态）。
 *
 * 1.1 起引用分两种，写法与结果都不同：
 * - `[[node="x"]]` → 链接，**不展开**。结构由节点承担，引用只留一行指针。
 * - `[[tscl="x"]]` → 值嵌入：替换成 `<tscl id="x">…</tscl>` 的定义体。
 * - `[[x]]`        → 1.x 旧语法，先查定义、再查节点；2.0 移除（diag 报 warning）。
 *
 * 为什么不展开节点：整支复制会让同一句话在库里出现两次、改一处忘另一处——这正是
 * nodekb 想消灭的重复。需要「完整内容」时走 kb_read target=…（整支投影），而不是复制文本。
 *
 * 其它导出：toc_lines / toc_tree / node_info / resolve_path；环检测抛 TransclusionError。
 */

import { collectDefs } from './defs.js'
import path from 'node:path'
import { anyRefRegex, strip_tags, strip_defs, codeRegions, inCode } from './parse.js'
import { ROOT_TID } from './mdlib.js'

const MAX_EMBED = 512 // 单次渲染操作共享的宏展开预算（防病态文件 fanout/深链爆炸）

function freshBudget() {
  return { count: 0 }
}

export class TransclusionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TransclusionError'
  }
}

// 父 → 子 索引缓存。children() 以前每次调用都扫全表，toc 一棵 N 节点的树就是 O(N²)
// （实测 25 MB 的库 toc 要 153 s）。索引按 nodes.size 失效，库热重载后会重建。
const childIndex = new WeakMap()

function cmpNode(a, b) {
  return (a.sort - b.sort) || (a.tid < b.tid ? -1 : a.tid > b.tid ? 1 : 0)
}

function children(nodes, tid) {
  let idx = childIndex.get(nodes)
  if (!idx || idx._size !== nodes.size) {
    idx = new Map()
    for (const n of nodes.values()) {
      const p = n.parent_tid
      let arr = idx.get(p)
      if (!arr) idx.set(p, (arr = []))
      arr.push(n)
    }
    for (const arr of idx.values()) arr.sort(cmpNode)
    idx._size = nodes.size
    childIndex.set(nodes, idx)
  }
  return idx.get(tid) || []
}

function cycle_msg(seen, target, nodes) {
  const chain = [...seen, target].map((s) => String(s).replace(/^tscl:/, 'tscl:'))
  let msg = `循环引用: ${chain.join(' -> ')}`
  const node = nodes.get(target)
  if (node && node.source) msg += `（重复节点源: ${node.source}）`
  return msg
}

const fileOf = (source) => String(source || '').replace(/#L\d+(-L\d+)?$/, '')

function lineOf(source) {
  const m = /#L(\d+)/.exec(String(source || ''))
  return m ? Number(m[1]) : 0
}

/** 节点 → 一行 md 链接。文件夹没有可点的文件，就给粗体标题。 */
function linkTo(node, ctx) {
  const label = String(node.title || node.tid).replace(/[[\]]/g, (c) => '\\' + c)
  const file = fileOf(node.source)
  if (!file) return `**${label}**`
  let target = file
  if (ctx && ctx.libRoot) {
    const rel = path.relative(ctx.libRoot, file)
    if (rel && !rel.startsWith('..')) target = rel.split(path.sep).join('/')
  }
  const line = node.kind === 'section' || node.positional ? lineOf(node.source) : 0
  return `[${label}](${target}${line ? `#L${line}` : ''})`
}

function resolveNode(nodes, id) {
  if (nodes.has(id)) return nodes.get(id)
  const hit = resolve_path(nodes, id)
  return hit ? nodes.get(hit) : null
}

/**
 * 把正文里的三种引用渲染掉。
 * ctx = { defs: Map<id,{body,ownerTid,source}>, libRoot?: string }
 */
export function expand(text, nodes, seen = [], ctx = {}) {
  const env = ctx && ctx.budget ? ctx : { ...(ctx || {}), budget: freshBudget() }
  const defs = (env && env.defs) || new Map()
  // 同一支里既打印定义体、又在引用处展开，会让一个值出现两遍：第二遍渲染时抹掉定义块
  const rawText = env && env.suppress && env.suppress.size ? strip_defs(text, env.suppress) : text
  // 定义块在正文里就地显示为它的内容（标签本身不出现）
  const source = strip_tags(rawText)
  const regions = codeRegions(source)
  const out = []
  let pos = 0
  const budget = env.budget
  for (const m of String(source).matchAll(anyRefRegex())) {
    if (inCode(regions, m.index)) continue // 代码里的 [[…]] 是示例，原样保留
    out.push(String(source).slice(pos, m.index))
    const kind = m[1] !== undefined ? 'node' : m[2] !== undefined ? 'tscl' : 'legacy'
    const id = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]
    let handled = false

    // 值嵌入：tscl 显式请求，或旧语法且确有同名定义
    if ((kind === 'tscl' || kind === 'legacy') && defs.has(id)) {
      if (env && env.expanded) env.expanded.add(id)
      const key = 'tscl:' + id
      if (seen.includes(key)) throw new TransclusionError(cycle_msg(seen, key, nodes))
      if (++budget.count > MAX_EMBED) {
        throw new TransclusionError(`宏展开超过 ${MAX_EMBED} 次（疑似病态引用）: ${id}`)
      }
      const body = String(defs.get(id).body || '').replace(/\s+$/, '')
      const expandedBody = expand(body, nodes, [...seen, key], env)
      if (env?.embedSizes && seen.length === 1) env.embedSizes.set(id,(env.embedSizes.get(id) || 0)+expandedBody.length)
      out.push(expandedBody)
      handled = true
    }

    // 结构引用：只出链接，不再复制子树
    if (!handled && (kind === 'node' || kind === 'legacy')) {
      const node = resolveNode(nodes, id)
      if (node) {
        out.push(linkTo(node, env))
        handled = true
      }
    }

    if (!handled) out.push(m[0]) // 悬空：保留原文，diag 报告
    pos = m.index + m[0].length
  }
  out.push(String(source).slice(pos))
  return out.join('')
}

/** 渲染单节点内容（不含标题行） */
export function render_node(nodes, tid, ctx = {}) {
  const node = nodes.get(tid)
  if (!node) throw new Error(`节点不存在: ${tid}`)
  return expand(node.content, nodes, [tid], { ...(ctx || {}), budget: freshBudget() })
}

/**
 * 按「本节点正文行」开窗（1 起）。node.lines[i] 是这一行在源文件里的行号，
 * 所以窗口能同时报「本节点第几行」和「文件第几行」——它们是两个不同的坐标。
 */
export function node_window(node, offset = 1, limit = 0) {
  const all = node.content === '' ? [] : String(node.content).split('\n')
  const total = all.length
  const start = Math.min(Math.max(1, Number(offset) || 1), Math.max(total, 1))
  const end = limit > 0 ? Math.min(total, start + Number(limit) - 1) : total
  const fileLines = (node.lines || []).slice(start - 1, end)
  return {
    total,
    start,
    end,
    first: fileLines[0] || 0,
    last: fileLines[fileLines.length - 1] || 0,
    text: all.slice(start - 1, end).join('\n'),
    fileLines,
  }
}

/** 渲染单节点的行窗：先切行再展开，宏展开只发生在窗口内 */
export function render_node_window(nodes, tid, ctx = {}, { offset = 1, limit = 0 } = {}) {
  const node = nodes.get(tid)
  if (!node) throw new Error(`节点不存在: ${tid}`)
  const win = node_window(node, offset, limit)
  return { ...win, text: expand(win.text, nodes, [tid], { ...(ctx || {}), budget: freshBudget() }) }
}

/** 渲染整支：递归子树为带标题层级的 md（节点引用只在原文位置出现一次）
 *  两遍：第一遍收集「在这支里被展开过的定义」，第二遍把这些定义块从正文里抹掉——
 *  否则同一支里既打印定义体、又在引用处展开一次，同一个值出现两遍。 */
export function render_subtree(nodes, tid, level = 1, ctx = {}) {
  const node = nodes.get(tid)
  if (!node) throw new Error(`节点不存在: ${tid}`)
  if (!ctx._pass2) {
    const expanded = new Set()
    renderSubtreeRaw(nodes, tid, level, { ...ctx, expanded, budget: freshBudget() })
    const inside = subtreeTids(nodes, tid, { includeHidden: !!(ctx && ctx.includeHidden) })
    const suppress = new Set(
      [...expanded].filter((id) => {
        const def = ctx && ctx.defs ? ctx.defs.get(id) : null
        return def && inside.has(def.ownerTid)
      }),
    )
    // 第二遍 suppress 是独立渲染 pass：单独一份预算，别把第一遍的计数算进来
    return renderSubtreeRaw(nodes, tid, level, { ...ctx, _pass2: true, suppress, budget: freshBudget() })
  }
  return renderSubtreeRaw(nodes, tid, level, { ...ctx, budget: freshBudget() })
}

/** 子树内的全部 TID（含自身）。includeHidden=false 时整支跳过归档节点 */
export function subtreeTids(nodes, tid, { includeHidden = false } = {}) {
  const out = new Set()
  const walk = (t) => {
    if (out.has(t) || !nodes.has(t)) return
    out.add(t)
    for (const c of children(nodes, t)) {
      if (!includeHidden && c.hidden) continue
      walk(c.tid)
    }
  }
  walk(tid)
  return out
}

function renderSubtreeRaw(nodes, tid, level, ctx) {
  const node = nodes.get(tid)
  if (!node) throw new Error(`节点不存在: ${tid}`)
  const title = node.title || tid
  const head = '#'.repeat(level) + ' ' + title
  const parts = [head, expand(node.content, nodes, [tid], ctx)]
  for (const child of children(nodes, tid)) {
    if (child.hidden && !(ctx && ctx.includeHidden)) continue
    parts.push(renderSubtreeRaw(nodes, child.tid, level + 1, ctx))
  }
  return parts.join('\n\n')
}

/**
 * 一个节点连同它整支后代的字符总量（`nodekb` 目录与 `kb_read mode=toc` 用）。
 * 目录节点自身 `content` 通常是 0，读者真正关心的是「这底下有多少东西」。
 */
export function readingChars(nodes, node, ctx) {
  try {
    return render_node(nodes, node.tid, ctx).length
  } catch (err) {
    if (!(err instanceof TransclusionError)) throw err
    // 坏引用由 diag 报告，目录仍应可用。
    return node.content.length
  }
}

export function subtreeChars(nodes, tid, opts = {}) {
  const defs = opts.defs ?? collectDefs(nodes).defs
  const inside = subtreeTids(nodes, tid, opts)
  const expanded = new Set()
  const sizes = new Map()
  for (const id of inside) {
    sizes.set(id, readingChars(nodes, nodes.get(id), { ...opts, defs, expanded }))
  }
  // 与 render_subtree 一致，只重算需要隐藏定义的节点。
  const suppress = new Set([...expanded].filter(id => inside.has(defs.get(id)?.ownerTid)))
  for (const owner of new Set([...suppress].map(id => defs.get(id).ownerTid))) {
    sizes.set(owner, readingChars(nodes, nodes.get(owner), { ...opts, defs, suppress }))
  }
  return [...sizes.values()].reduce((sum, n) => sum + n, 0)
}

/**
 * 目录视图：每节点一行（tid · 标题 · 字符数）。
 *
 * 1.5.15 起默认**只往下展开两层**再折叠：以前是整支递归，`mode=toc` 读一次大库就是
 * 几百行（五万多字符的库光目录就上千 token），而目录的用处是「先定位、再按 TID 细读」。
 * 折叠层只留一句「N 个子节未展开」，要继续看就 `kb_read target=<那个节点> mode=toc`。
 *
 * @param {number} [level] 内部递归用的缩进层级（外部别传）
 * @param {{depth?: number, maxLines?: number}} [opts] depth=展开到目标以下第几层（默认 2）
 */
export function toc_lines(nodes, tid, level = 0, opts = {}) {
  const node = nodes.get(tid)
  if (!node) return [`未找到节点: ${tid}`]
  const maxDepth = Number.isFinite(opts.depth) && opts.depth >= 0 ? Number(opts.depth) : level + 2
  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? Number(opts.maxLines) : 200
  const pad = '  '.repeat(level)
  // 归档节点默认不出现在目录里；显式 includeHidden（`--hidden`）才列出并打标
  if (!opts.defs) opts = { ...opts, defs: collectDefs(nodes).defs }
  const kids = children(nodes, tid).filter((c) => opts.includeHidden || !c.hidden)
  // 头部不放子节数：Python 参考版与 JS 版对 `<node>` 缺省父的判定不同（1.5.8 起 JS 按结构、
  // Python 仍按「上一个显式节点」），把计数放进对拍会变成噪音；折叠提示里再给数量。
  // 1.5.16 起有子节的节点再报一个「整支」字符量：目录节点自身 `content` 是 0，
  // 只报「0 字符」等于没报，读者没法判断「要不要点进去」。
  const raw = node.content.length
  const size = readingChars(nodes, node, opts)
  const own = size + ' 字符' + (raw === size ? '' : '（原文 ' + raw + '）')
  const mark = node.hidden ? ' · 隐藏' : ''
  const head = kids.length
    ? `${pad}- ${node.tid} · ${node.title || '(无标题)'} · ${own} · 整支 ${subtreeChars(nodes, tid, opts)} 字符${mark}`
    : `${pad}- ${node.tid} · ${node.title || '(无标题)'} · ${own}${mark}`
  const lines = [head]
  if (!kids.length) return lines
  if (level + 1 > maxDepth) {
    lines.push(`${pad}  （${kids.length} 个子节未展开：继续用 kb_read target=${node.tid} mode=toc）`)
    return lines
  }
  for (const child of kids) {
    if (lines.length >= maxLines) {
      lines.push(`${pad}  （还有 ${kids.length} 个同级节点未列出：加大 maxLines 或指定更窄的 target）`)
      break
    }
    lines.push(...toc_lines(nodes, child.tid, level + 1, { ...opts, depth: maxDepth, maxLines }))
  }
  return lines
}

/** 目录树（给 HTML 面板用，与 toc_lines 同源）。includeHidden 默认 false：归档节点不进树 */
export function toc_tree(nodes, tid, depth = 0, opts = {}) {
  const node = nodes.get(tid)
  if (!node) return null
  if (!opts.defs) opts = { ...opts, defs: collectDefs(nodes).defs }
  const kids = children(nodes, tid).filter((c) => opts.includeHidden || !c.hidden)
  return {
    tid: node.tid,
    title: node.title || '',
    type: node.type,
    kind: node.kind,
    positional: !!node.positional,
    hidden: !!node.hidden,
    chars: readingChars(nodes, node, opts),
    rawChars: node.content.length,
    source: node.source,
    children: kids.map((c) => toc_tree(nodes, c.tid, depth + 1, opts)).filter(Boolean),
  }
}

export function node_info(nodes, tid) {
  const node = nodes.get(tid)
  if (!node) throw new Error(`节点不存在: ${tid}`)
  // 字段与 Python 版严格一致（kind/positional 由调用方按需补，避免 raw 输出漂移）
  return {
    tid: node.tid,
    type: node.type,
    title: node.title,
    parent_tid: node.parent_tid,
    sort: node.sort,
    source: node.source,
    content: node.content,
  }
}

/** 路径解析（三级）：精确 TID → 段边界前缀唯一 → 裸前缀（模糊）唯一。
 *  空串与 "." 都当库根（README 一直这么写，代码以前只认空串）。 */
export function resolve_path(nodes, p) {
  const raw = String(p ?? '').trim()
  const target = raw === '' || raw === '.' || raw === './' ? ROOT_TID : raw
  if (nodes.has(target)) return target
  const keys = [...nodes.keys()]
  let hits = keys.filter((t) => t === target || t.startsWith(target + ':')).sort()
  if (hits.length === 1) return hits[0]
  if (!hits.length) {
    // 段边界无命中 → 裸前缀模糊（fact:mod → fact:modid / fact:modid-places / fact:modid-trap）
    hits = keys.filter((t) => t.startsWith(target)).sort()
    if (hits.length === 1) return hits[0]
  }
  // 多个命中：只要其中有唯一的「文件/文件夹」节点，它就是用户想要的
  // （doc:02 命中 doc:02-运行环境 与 doc:02-运行环境:2.1 —— 后者是前者的子节）
  if (hits.length > 1) {
    const containers = hits.filter((t) => {
      const n = nodes.get(t)
      return n && (n.kind === 'file' || n.kind === 'folder')
    })
    if (containers.length === 1) return containers[0]
    // 都在同一文件里：取最短的那个（父节点）
    const shortest = hits.reduce((a, b) => (b.length < a.length ? b : a))
    if (hits.every((t) => t.startsWith(shortest))) return shortest
  }
  return null
}
