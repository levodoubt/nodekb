/**
 * commands —— read / search / diag 的语义层。
 *
 * 逐行对齐 Python 版 commands.py：返回值都是 { text | report, code }，
 * 工具层（host/tools.js）与路由层（host/routes.js）只负责把它包装成工具结果 / HTTP 响应。
 * 移植期用 test/parity.mjs 拿 Python 原实现逐条对拍。
 */

import { createHash } from 'node:crypto'
import {
  render_node,
  render_node_window,
  render_subtree,
  toc_lines,
  node_info,
  resolve_path,
  TransclusionError,
} from './render.js'
import { search, formatSearch, findWithFallback, formatFind } from './search.js'
import { diag } from './diag.js'
import { collectDefs, refsToDef, formatDefRead } from './defs.js'

// 整支渲染字符上限（0 = 不限）。防止一次调用打爆上下文（root ≈ 23.5 万字符）
export const DEFAULT_MAXLEN = 50000

// 按 TID 直接读到归档节点时的脚注：让读者知道「你没看错，这东西平时不出现」
export const HIDDEN_NOTE = '\n\n（此节点标记为隐藏，按 TID 仍可读，--hidden 可显式展开）'

/**
 * 把长文本裁到行边界内：先看行数上限，再看字符上限。
 * 不静默丢内容——调用方必须把 take（已给到第几行）回给用户当续读坐标。
 */
export function clipText(text, { maxLines = 0, maxChars = 0 } = {}) {
  const lines = String(text).split('\n')
  let take = lines.length
  let chars = 0
  for (let i = 0; i < lines.length; i++) {
    chars += lines[i].length + 1
    if (maxChars && chars > maxChars) {
      take = i
      break
    }
    if (maxLines && i + 1 >= maxLines) {
      take = i + 1
      break
    }
  }
  take = Math.max(0, Math.min(take, lines.length))
  const kept = lines.slice(0, take).join('\n')
  return { text: kept, take, total: lines.length, chars: kept.length, totalChars: text.length, truncated: take < lines.length }
}

const fileOfSource = (source) => String(source || '').replace(/#L.*$/, '')

/** 渲染上下文：有传入就用传入的（宿主侧会缓存），否则现扫一遍定义表 */
export function renderCtx(nodes, defs, libRoot) {
  if (defs) return { defs, libRoot }
  return { defs: collectDefs(nodes).defs, libRoot }
}

/** 读取：默认整支；node=仅该节点；toc=目录；raw=元信息。
 *
 * 1.5.9 起多三个可选参数，默认行为不变：
 * - offset/limit：mode=node 时按「本节点正文行」开窗（1 起），返回头里有文件行号；
 *   mode=subtree 时按「渲染结果的第几行」开窗（坐标不同，头部会写明）。
 * - find：先给命中行（文件行号），再拿 offset 去读那一段。
 * - 超 maxlen 不再报错，改成截断 + 续读坐标。
 */
export function cmdRead(
  nodes,
  target,
  { auto = false, cursor, node = false, raw = false, toc = false, maxlen = auto ? 1200 : 0, offset = 0, limit = 0, find = '', depth = null, includeHidden = false, defs, libRoot } = {},
) {
  if (auto && !raw && !toc && !node) {
    return autoRead(nodes, target, { cursor, maxlen, offset, limit, find, includeHidden, defs, libRoot })
  }
  let tid
  try {
    tid = resolve_path(nodes, target)
  } catch (e) {
    return { text: e.message, code: 2 }
  }
  if (tid === null) {
    // 不是节点：再看是不是一个 tscl 定义 id（值的老家可能只是一句话）
    const defsMap = defs || collectDefs(nodes).defs
    const def = defsMap.get(target)
    if (def) return { text: formatDefRead(def, refsToDef(nodes, target, def.ownerTid)), code: 0, def: target }
    const cands = [...nodes.keys()]
      .filter((t) => t.startsWith(target) || t.startsWith(target + ':'))
      .sort()
      .slice(0, 10)
    let msg = `未找到节点: ${target}`
    if (cands.length) msg += '；候选: ' + cands.join('、')
    const defSuffix = [...defsMap.keys()].filter((d) => d.includes(target)).sort().slice(0, 5)
    if (defSuffix.length) msg += '；同名 tscl 定义候选: ' + defSuffix.join('、')
    return { text: msg, code: 2 }
  }
  try {
    if (toc) {
      // depth：往下展开几层（默认 2，0 表示只列目标节点本身）。
      // 目录是「先定位再细读」用的，整支递归会让大库的 toc 一次吐上千 token。
      const tocOpts = depth === null || depth === undefined ? { includeHidden } : { depth: Number(depth), includeHidden }
      const lines = toc_lines(nodes, tid, 0, { ...tocOpts, defs, libRoot })
      return { text: lines.join('\n'), code: 0, hidden: !!nodes.get(tid).hidden }
    }
    if (raw) return { text: JSON.stringify(node_info(nodes, tid), null, 2), code: 0 }
    const ctx = renderCtx(nodes, defs, libRoot)
    const nodeObj = nodes.get(tid)

    // find：只给命中行，不给正文（省得为了找一个词读整段）
    const term = String(find ?? '').trim()
    if (term) {
      // 退让逻辑只在 search.js 的 findWithFallback 里实现一份（宿主 kb_read 也调它）
      const found = findWithFallback(nodes, tid, term, { deep: !node, max: 20, libRoot: ctx.libRoot, includeHidden })
      const hits = found.hits
      const used = found.used
      const loose = found.loose
      if (!hits.length) {
        return { text: `未命中: ${term}（${node ? '本节点' : '本支'}）`, code: 1, find: term, hits: 0 }
      }
      const how = loose ? `（整串没中，改成「每个词都要出现」的退让匹配：${used}）` : ''
      const head =
        `找到 ${hits.length} 处（${node ? '本节点' : '本支'}，最多列 20 处）${how}。` +
        `行号是文件行号；mode=node 时把「节点正文第几行」当 offset，subtree 时按渲染行数。\n`
      return { text: head + formatFind(used, hits), code: 0, find: term, hits: hits.length, loose }
    }

    if (node) {
      const win = render_node_window(nodes, tid, ctx, { offset, limit })
      let body = win.text
      let clipped = null
      if (maxlen && body.length > maxlen) {
        clipped = clipText(body, { maxChars: maxlen })
        body = clipped.text
      }
      const file = fileOfSource(nodeObj.source)
      const windowed = Number(offset) > 1 || Number(limit) > 0 || !!clipped || win.end < win.total || win.start > 1
      let text = body
      if (windowed) {
        const loc = `[${file}#L${win.first}-L${win.last} · 本节点第 ${win.start}–${win.end} 行 / 共 ${win.total} 行]`
        text = `${loc}\n\n${body}`
        if (clipped) {
          text +=
            `\n\n（已按 maxlen=${maxlen} 截断：本窗口 ${body.length} 字符 / 共 ${win.text.length} 字符；` +
            `继续用 offset=${win.start + clipped.take}）`
        } else if (win.end < win.total) {
          text += `\n\n（本节点后面还有 ${win.total - win.end} 行，继续用 offset=${win.end + 1}）`
        }
      }
      const kids = [...nodes.values()].filter((c) => c.parent_tid === tid && (includeHidden || !c.hidden))
      if (kids.length) {
        // 反直觉提示：带 ## 子节的页面只读 node 只回前言
        text += `\n\n（本节点含 ${kids.length} 个子节：正文在子节里；看结构用 toc 模式，看整支不要传 node）`
      }
      if (nodeObj.hidden) text += HIDDEN_NOTE
      return { text, code: 0, hidden: !!nodeObj.hidden }
    }

    const subs = render_subtree(nodes, tid, 1, { ...ctx, includeHidden })
    const all = String(subs).split('\n')
    const total = all.length
    const start = Math.max(1, Number(offset) || 1)
    const want = Number(limit) > 0 ? Number(limit) : total - start + 1
    const takeLines = Math.max(0, Math.min(want, total - start + 1))
    let body = all.slice(start - 1, start - 1 + takeLines).join('\n')
    let clipped = null
    if (maxlen && body.length > maxlen) {
      clipped = clipText(body, { maxChars: maxlen })
      body = clipped.text
    }
    const shown = clipped ? clipped.take : takeLines
    const last = start + shown - 1
    const windowed = start > 1 || Number(limit) > 0 || !!clipped
    let text = body
    if (windowed) {
      text = `[整支第 ${start}–${Math.max(start, last)} 行 / 共 ${total} 行]\n\n${body}`
      const next = last + 1
      if (next <= total) {
        text += `\n\n（后面还有 ${total - last} 行，继续用 offset=${next}${maxlen ? `（maxlen=${maxlen}）` : ''}）`
      }
    }
    if (nodeObj.hidden && !includeHidden) text += HIDDEN_NOTE
    return { text, code: 0, hidden: !!nodeObj.hidden }
  } catch (e) {
    if (e instanceof TransclusionError) return { text: `错误: ${e.message}`, code: 2 }
    return { text: e && e.message ? e.message : String(e), code: 2 }
  }
}

/** 检索 */
export function cmdSearch(nodes, query, opts = {}) {
  const result = search(nodes, query, opts)
  return { result, text: formatSearch(query, result), code: result.hits.length ? 0 : 1 }
}

/** 自检 */
export function cmdDiag(nodes, { problems = [], strict = false, libRoot, defs, advice = [] } = {}) {
  // advice 必须原样透传：命令行（`nodekb diag`）算好的 advice 以前在这里被丢掉，
  // 于是 `nodekb diag` 永远显示 advice 0，而同样的库在工具层却有建议。
  return diag(nodes, { problems, strict, libRoot, defs, advice })
}

// Cursor addresses the rendered projection, so a multiline expansion or a
// single oversized source line can always be resumed without skipping text.
function autoRead(nodes, target, opts) {
  const { cursor, maxlen, offset, limit, find, includeHidden } = opts
  const fail = text => ({ code: 2, text })
  if (![maxlen, offset, limit].every(n => Number.isSafeInteger(n) && n >= 0)) return fail('auto 参数越界')
  try {
    const tid = resolve_path(nodes, target)
    const n = nodes.get(tid)
    const ctx = { ...renderCtx(nodes, opts.defs, opts.libRoot), includeHidden }
    let view = 'node', budget = maxlen, result
    const term = String(find || '').trim()
    if (!n) {
      result = cmdRead(nodes, target, ctx)
      if (result.code) return result
      view = 'def'
    } else if (term) {
      const found = findWithFallback(nodes, tid, term, { ...ctx, max: Number.MAX_SAFE_INTEGER })
      if (!found.hits.length) return cmdRead(nodes, target, { ...ctx, find: term })
      view = 'find'
      result = { find: term, hits: found.hits.length, loose: found.loose,
        text: formatFind(found.used, found.hits) }
    } else if (offset || limit) {
      result = cmdRead(nodes, target, { ...ctx, node: true, offset, limit })
    } else {
      const kids = [...nodes.values()].filter(c => c.parent_tid === tid && (includeHidden || !c.hidden))
        .sort((a,b) => a.sort - b.sort)
      const body = render_node(nodes, tid, ctx)
      let text = body
      if (kids.length && n.kind !== 'folder' && body && (!budget || body.length <= budget)) {
        text = render_subtree(nodes, tid, 1, ctx)
        view = 'subtree'
      }
      if (n.kind === 'folder' || (kids.length && (!body || (budget && text.length > budget)))) {
        view = 'toc'
        budget = budget ? Math.min(800, budget) : 0
        const intro = body.length > 250 ? body.slice(0, 249) + '…（全文 mode=node）' : body
        text = [tid + ' · ' + n.title + ' · ' + kids.length + ' 子节', intro,
          ...kids.map(c => c.tid + ' · ' + c.title + (c.hidden ? '（隐藏）' : ''))].filter(Boolean).join('\n')
      }
      result = { text }
    }
    if (result.code) return result
    const full = result.text
    const key = createHash('sha256').update(JSON.stringify([target,view,full])).digest('hex').slice(0,16)
    const start = cursor ? Number(cursor.split('.')[1]) : 0
    if (cursor && (cursor !== key + '.' + start || !Number.isSafeInteger(start) || start < 0 || start >= full.length)) return fail('续读坐标无效或内容已变化，请重新读取')
    let end = budget ? Math.min(full.length, start + budget) : full.length
    if (view === 'find') {
      let pos = start
      for (let i = 0; i < 5; i++) {
        pos = full.indexOf('\n', pos)
        if (pos < 0) break
        pos++
        if (i === 4) end = Math.min(end, pos)
      }
    }
    if (end < full.length && full[end - 1] !== '\n') {
      const boundary = full.lastIndexOf('\n', end - 1) + 1
      if (boundary > start) end = boundary
      else if (/[\uD800-\uDBFF]/.test(full[end - 1])) end += end - start === 1 ? 1 : -1
    }
    const next = end < full.length ? key + '.' + end : undefined
    const text = full.slice(start,end) + (next ? '\n（保持参数续读 cursor=' + next + '）' : '') +
      (n?.hidden && !result.text.endsWith(HIDDEN_NOTE) ? HIDDEN_NOTE : '')
    return { ...result, code: 0, tid: tid || target, view, ...(next ? { cursor: next } : {}), text }
  } catch (e) { return fail(e.message) }
}
