/**
 * ops —— 命令层共用的编排（写/归档后的自检与快照、诊断、反查、dump）。
 *
 * CLI 与 MCP Server 都只做参数解析与回执包装，语义集中在这里，避免两套入口漂移。
 * 快照规则（冻结决策 ⑨）：只有成功写入/改名/初始化/归档之后才可能快照；
 * 写后 diag 有 error 时**不提交**坏状态（Python 版 write 路径在这一点上比契约宽松，
 * 这里按 DSH 契约收紧，属于「移除读路径 autosnap」同一类差异）。
 */

import fs from 'node:fs'
import path from 'node:path'

import { collectDefs, refsToDef } from './engine/defs.js'
import { computeAdvice } from './engine/advice.js'
import { diag } from './engine/diag.js'
import { lib_root_tids, parse_library } from './engine/mdlib.js'
import { extractRefs } from './engine/parse.js'
import { render_subtree, resolve_path } from './engine/render.js'
import { maybeAutosnap } from './engine/vcs.js'
import { KbError } from './library.js'

/** 结构性自检（三档），返回引擎原样的 `{report, code}` */
export function diagLibrary(nodes, { problems = [], strict = false, nodekb = null } = {}) {
  // 不把 defs 预传进去：引擎在 defs 为 null 时会自己 collectDefs 并把
  // dup-def / nested-tscl 这类「定义表问题」并入 errors；预传会静默丢掉它们。
  const collected = collectDefs(nodes)
  const advice = computeAdvice(nodes, collected.defs, nodekb, {})
  return diag(nodes, { problems, strict, libRoot: nodekb, advice })
}

/** 节点数（写/归档回执用；解析失败按 0 报） */
export function nodeCount(nodekb) {
  try {
    return parse_library(nodekb, []).size
  } catch {
    return 0
  }
}

/** 目录里已经有一份 md 结构（但不是 `.nodekb` 本身）——多半是误把上级目录当库目录传了。
 *  移植自 Python `kb/scaffold.py:looks_like_existing_project`；引擎 scaffold.js 没有这道护栏，CLI/MCP 的 init 入口要各自调用。 */
export function looksLikeExistingProject(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false
    if (fs.existsSync(path.join(dir, '.nodekb'))) return false
    if (path.basename(dir) === '.nodekb') return false
    return fs.readdirSync(dir).some(n => ['doc', 'lessons', 'todo', 'index'].includes(n) || n.toLowerCase() === 'readme.md')
  } catch {
    return false
  }
}

/** 写/改名后的统一编排：重解析 → 自检 → errors>0 不快照。
 *  opts.noSnapshot：部分落盘时只诊断、绝不快照（现场留着给人看，别把半成品冻成历史）。 */
export function postWriteCheck(nodekb, opts = {}) {
  try {
    const problems = []
    const nodes = parse_library(nodekb, problems)
    const { report } = diagLibrary(nodes, { problems, nodekb })
    const errors = report.errors || []
    const warnings = report.warnings || []
    const snapshot = errors.length || opts.noSnapshot ? '' : maybeAutosnap(nodekb) || ''
    return { errs: errors.length, warns: warnings.length, errors, warnings, snapshot, ...(opts.keepNodes ? {nodes} : {}) }
  } catch (e) {
    return { errs: 1, warns: 1, errors: [`写后解析失败: ${e}`], warnings: [], snapshot: '' }
  }
}

/** 归档/恢复后的统一编排（与 postWriteCheck 同规则，多返回一份 report） */
export function hideCheck(nodekb) {
  try {
    const problems = []
    const nodes = parse_library(nodekb, problems)
    const { report } = diagLibrary(nodes, { problems, nodekb })
    const errors = report.errors || []
    const warnings = report.warnings || []
    const snapshot = errors.length ? '' : maybeAutosnap(nodekb) || ''
    return { errs: errors.length, warns: warnings.length, errors, warnings, snapshot, report }
  } catch (e) {
    return {
      errs: 1,
      warns: 0,
      errors: [`归档后解析失败: ${e}`],
      warnings: [],
      snapshot: '',
      report: { node_count: 0 },
    }
  }
}

/**
 * 反查：谁引用了 target（节点 TID 或 `<tscl>` 定义 id）。
 * 返回 `{target, count, backlinks[], text, kind?}`；找不到抛 KbError。
 */
export function backlinks(nodes, target, defs = null) {
  const defsMap = defs || collectDefs(nodes).defs
  const tid = resolve_path(nodes, target)
  if (tid == null) {
    // 与 kb_read 同一口径：节点找不到时再看是不是 <tscl> 定义
    const defn = defsMap.get(target) || defsMap.get(String(target).replace(/^tscl:/, ''))
    if (defn) {
      const refs = refsToDef(nodes, defn.id, defn.ownerTid)
      const outside = refs.filter((r) => !r.self)
      const lines = [`引用定义 <tscl id="${defn.id}"> 的位置：${outside.length} 处（定义在 ${defn.ownerTid}）`]
      for (const r of outside) {
        lines.push(`- ${r.tid} · ${r.title}${r.legacy ? '（旧语法）' : ''}  ${r.source}`)
      }
      if (!outside.length) lines.push('（没有任何节点展开它）')
      if (refs.length > outside.length) {
        lines.push(`另有 ${refs.length - outside.length} 处在定义所在节点内部（不计入）`)
      }
      return {
        target: defn.id,
        kind: 'def',
        count: outside.length,
        backlinks: outside,
        text: lines.join('\n'),
      }
    }
    throw new KbError(`未找到节点或定义: ${target}`)
  }
  const rows = []
  for (const node of nodes.values()) {
    if (node.tid === tid) continue
    const refs = extractRefs(node.content || '')
    if (refs.some((r) => r.kind !== 'tscl' && r.id === tid)) {
      rows.push({ tid: node.tid, title: node.title, type: node.type, source: node.source })
    }
  }
  const lines = [`引用 ${tid} 的节点：${rows.length} 个`]
  for (const r of rows) lines.push(`- ${r.tid} [${r.type}] ${r.title}  ${r.source}`)
  if (!rows.length) lines.push('（没有任何节点引用它）')
  return { target: tid, count: rows.length, backlinks: rows, text: lines.join('\n') }
}

/** 整库投影成 `<out>/<tid>.md`（每个根节点一份），返回 `{written}` */
export function dumpLibrary(nodes, outDir) {
  const out = path.resolve(outDir)
  fs.mkdirSync(out, { recursive: true })
  const written = []
  for (const tid of lib_root_tids(nodes)) {
    const text = render_subtree(nodes, tid)
    const p = path.join(out, `${tid}.md`)
    fs.writeFileSync(p, text, 'utf8')
    written.push(p)
  }
  return { written }
}
