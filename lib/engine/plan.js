/**
 * plan —— 结构手术纯 dry-run 规划器。
 *
 * 只读真实库：解析计划 → 校验 → 在内存里把行搬进各文件的投影状态 →
 * 用系统临时目录的一次性库副本做投影诊断 → 输出有序算子、文件清单、
 * 旧→新 TID 映射、引用重写清单与计划后诊断。
 *
 * 本模块**没有任何写入真实库的代码路径**：`planStructure()` 不提供 apply/execute，
 * 临时副本在返回前（含异常路径）一定被删除。
 *
 * 算子（按顺序作用于上一算子的投影状态）：
 *   split: { op:'split', from, to, nodes:[tid…], title?, pointer? }
 *     from  源文件节点 TID 或库内相对路径；nodes 是源文件内的 `##` 段或顶层显式节点 TID；
 *     to    目标新文件的库内相对路径（必须不存在）；title 缺省取源文件 H1 或文件名；
 *     pointer=true 时源文件保留一行 `> 已拆分至 [[node="<新文件TID>"]]` 指针；
 *     pointer 缺省 false：源文件只剩标题/空白时删除，否则保留剩余内容。
 *   move: { op:'move', node, to, after?, before? }
 *     node  要搬的 `##` 段或顶层显式节点 TID；to 是已存在的目标文件；
 *     after / before 为目标文件内的锚点节点 TID（二选一，缺省追加到文件末尾）。
 *     源文件不删除。若源文件与目标文件相同则拒绝（本算子不做同文件重排）。
 *
 * 语义要点：
 * - 重写只作用于真实语法（围栏与行内代码之外）：`[[node="…"]]`、`[[…]]` 旧语法、
 *   `<node>` 的 `parent=` 属性；`tid=` / `name=` 与 `[[tscl]]` 定义 id 不改。
 * - 位置型 `##` 段 TID 按标题行 provenance 映射；显式节点 TID 稳定；
 *   tscl 定义随 owner 块移动，只报告 owner 变化；定义体内的真实引用同样按规则重写。
 * - 围栏、行内代码与示例不改；无法安全投影、目标冲突、重复 TID、旧 TID 找不到去向时
 *   整份计划拒绝（不输出看似可执行的部分计划）。
 */

import { comparePlan, formatReadingPlan } from './plan-reading.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parse_library, splitLines, section_tid, ROOT_TID, HIDDEN_SUFFIX } from './mdlib.js'
import { parseAttrs, makeFenceTracker, codeRegions, slugify } from './parse.js'
import { collectDefs } from './defs.js'
import { computeAdvice } from './advice.js'
import { diag } from './diag.js'
import { resolve_path } from './render.js'

const LIMITATIONS = [
  '仅生成 dry-run 计划，不写入真实库；本模块不提供 apply/execute。',
  '计划后诊断在系统临时目录的一次性库副本中执行，临时副本在本次调用结束前删除；不模拟 MCP/HTTP 响应缓存、WebUI 或并发修改。',
  '引用重写只覆盖围栏与行内代码之外的真实语法（[[node="…"]]、[[…]] 旧语法、<node> 的 parent 属性）；不改写围栏、行内代码与示例文本。',
  '位置型 ## 段 TID 按标题行 provenance 映射（插章节会漂移）；显式节点 tid=/name= 保持不变，tscl 定义 id 不变，只报告 owner 变化。',
  '算子按顺序作用于上一算子的投影状态：后续算子的节点 TID 按当前投影状态解析；同一行内容被搬动后不会再次搬动。',
  'split 仅当源文件除被拆块与一级标题外没有其它实质内容且 pointer=false 时删除源文件；move 不删除源文件。',
  '计划按逐行模型计算；若后续落盘，受影响文件将统一以 LF 换行重写；不校验 Markdown 渲染可读性与人工排版。',
  '诊断比较只要求计划后不新增 error；基线已有 error 仍原样展示，不被本工具修复。',
]

class PlanReject extends Error {
  constructor(message) {
    super(String(message))
    this.name = 'PlanReject'
  }
}

function reject(message) {
  throw new PlanReject(message)
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/')
}

function relFromAbs(baseDir, abs) {
  return toPosix(path.relative(baseDir, path.resolve(abs)))
}

function isHiddenRel(rel) {
  return String(rel).split('/').includes('.hidden')
}

function normalizeMdRel(input) {
  let s = String(input ?? '').trim().replace(/\\/g, '/')
  if (!s) reject('路径不能为空')
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) reject(`路径必须是库内相对路径：「${input}」`)
  if (!/\.md$/i.test(s)) s += '.md'
  const segs = []
  const rawSegs = s.split('/').filter((seg) => seg && seg !== '.')
  for (let i = 0; i < rawSegs.length; i++) {
    const seg = rawSegs[i]
    if (seg === '..') reject(`路径不允许包含 ..：「${input}」`)
    if (seg.startsWith('.')) {
      if (i < rawSegs.length - 1) {
        reject(`目录段不能以点开头（解析器会跳过点目录，规划器也不接受；.hidden/ 是归档目录，不参与结构手术）：「${input}」`)
      }
      reject(`文件名不能以点开头（知识库文件命名约定，规划器不接受）：「${input}」`)
    }
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) reject(`路径含非法字符：「${input}」`)
    if (/[. ]$/.test(seg)) reject(`路径段不能以点或空格结尾：「${input}」`)
    segs.push(seg)
  }
  if (!segs.length) reject(`路径无效：「${input}」`)
  return segs.join('/')
}

function folderTid(parts) {
  return parts.length ? parts.map(slugify).join(':') : ROOT_TID
}

function fileTidFromLogical(logicalParts, fileName) {
  const ftid = folderTid(logicalParts)
  const stem = slugify(path.basename(fileName, path.extname(fileName)))
  return ftid !== ROOT_TID ? `${ftid}:${stem}` : stem
}

function fileTidFromRel(rel) {
  const parts = String(rel).split('/')
  const name = parts.pop()
  return fileTidFromLogical(parts, name)
}

function blankLine() {
  return { text: '', orig: null }
}

/**
 * 按 mdlib.parse_library 的走法列出库内实际会被解析的 md 文件，
 * 记录物理相对路径（含 .hidden）与节点 TID。返回顺序与解析顺序一致。
 */
function walkLibrary(root) {
  const files = []
  const seenFolders = new Set([ROOT_TID])
  const dupFolders = []
  const walk = (dir, logicalParts, physParts, hiddenFile) => {
    const ftid = folderTid(logicalParts)
    const ftype = logicalParts.length ? slugify(logicalParts[logicalParts.length - 1]) : 'root'
    let skipFiles = false
    if (ftid !== ROOT_TID && !hiddenFile) {
      if (seenFolders.has(ftid)) {
        dupFolders.push(ftid)
        skipFiles = true
      } else {
        seenFolders.add(ftid)
      }
    }
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    const dirs = entries
      .filter((e) => e.isDirectory() && (!e.name.startsWith('.') || e.name === '.hidden'))
      .map((e) => e.name)
      .sort()
    const fileNames = entries
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort()
    if (!skipFiles) {
      for (const name of fileNames) {
        if (!name.endsWith('.md')) continue
        const abs = path.join(dir, name)
        const rel = [...physParts, name].join('/')
        files.push({
          abs,
          rel,
          fileTid: fileTidFromLogical(logicalParts, name),
          hiddenFile,
          folderType: ftype,
          parentTid: ftid,
        })
      }
    }
    for (const name of dirs) {
      const sub = path.join(dir, name)
      if (name === '.hidden') {
        walk(sub, logicalParts, [...physParts, name], true)
        continue
      }
      if (hiddenFile) {
        const subTid = folderTid([...logicalParts, name])
        if (seenFolders.has(subTid)) {
          dupFolders.push(subTid)
          continue
        }
        seenFolders.add(subTid)
        walk(sub, [...logicalParts, name], [...physParts, name], true)
        continue
      }
      walk(sub, [...logicalParts, name], [...physParts, name], hiddenFile)
    }
  }
  walk(root, [], [], false)
  return { files, dupFolders }
}

const ENDS_WITH_NL_RE = /(\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029])$/

function loadStates(root, walkInfo) {
  const states = new Map()
  for (const f of walkInfo.files) {
    if (states.has(f.rel)) continue
    const raw = fs.readFileSync(f.abs, 'utf8')
    const texts = splitLines(raw)
    const lines = texts.map((t, i) => ({ text: t, orig: { file: f.rel, line: i + 1 } }))
    states.set(f.rel, {
      rel: f.rel,
      abs: f.abs,
      fileTid: f.fileTid,
      folderType: f.folderType,
      parentTid: f.parentTid,
      hiddenFile: f.hiddenFile,
      originalText: raw,
      endsWithNewline: ENDS_WITH_NL_RE.test(raw),
      lines,
      dirty: false,
      created: false,
      deleted: false,
    })
  }
  return states
}

function stateText(st) {
  if (!st.created && !st.dirty) return st.originalText
  if (!st.lines.length) return ''
  const joined = st.lines.map((l) => l.text).join('\n')
  return joined + (st.endsWithNewline ? '\n' : '')
}

/**
 * 按 mdlib.parse_file 的结构规则扫描一个文件的块：
 * - `##` 段块（含标题行与段内正文行；若段内插入了顶层显式 <node>，标记 interleaved）
 * - 顶层显式 <node> 块（含嵌套节点与闭合行；嵌套 TID 记入 nestedTids，不能单独搬）
 * 返回的 line index 为 0 起的物理行号。
 */
function scanFile(st) {
  const n = st.lines.length
  const rawText = (i) => st.lines[i].text
  const clean = (i) => (i > 0 ? rawText(i) : rawText(i).replace(/^\uFEFF+/, ''))
  const H1_RE = /^#\s+(.*)$/
  const H2_RE = /^##\s+(.*)$/

  let h1Index = -1
  let h1Title = ''
  {
    const ft = makeFenceTracker()
    for (let i = 0; i < n; i++) {
      const text = clean(i)
      if (ft(text) !== 'outside') continue
      const m = H1_RE.exec(text)
      if (m) {
        h1Index = i
        h1Title = m[1].trim()
        break
      }
    }
  }

  const blocks = []
  const byTid = new Map()
  const nestedTids = new Map()
  const dupTids = []
  const register = (block) => {
    blocks.push(block)
    if (byTid.has(block.tid)) dupTids.push(block.tid)
    else byTid.set(block.tid, block)
  }

  let currentSection = null
  let secIndex = 0
  const fence = makeFenceTracker()
  let tsclOpen = false
  const stack = [] // { kind:'top'|'nested', block, tid }
  const addLine = (block, i) => {
    if (!block) return
    block.lines.push(i)
    if (i > block.end) block.end = i
  }
  const owner = () => (stack.length ? stack[0].block : currentSection)

  for (let i = 0; i < n; i++) {
    const line = clean(i)
    if (i === h1Index) continue
    if (fence(line) !== 'outside') {
      addLine(owner(), i)
      continue
    }
    if (tsclOpen) {
      addLine(owner(), i)
      if (/^\s*<\/tscl>\s*$/.test(line)) tsclOpen = false
      continue
    }
    if (/^\s*<tscl\b/.test(line)) {
      addLine(owner(), i)
      const gt = line.indexOf('>')
      const after = gt >= 0 ? line.slice(gt + 1) : ''
      if (!/<\/tscl>/.test(after)) tsclOpen = true
      continue
    }
    if (stack.length) {
      const topBlock = stack[0].block
      addLine(topBlock, i)
      if (line.trim() === '</node>') {
        stack.pop()
        continue
      }
      if (line.replace(/^\s+/, '').startsWith('<node')) {
        const attrs = parseAttrs(line)
        const name = (attrs.name || attrs.tid || '').trim()
        if (name) {
          nestedTids.set(name, topBlock)
          const gt = line.indexOf('>')
          const rest = gt >= 0 ? line.slice(gt + 1) : ''
          if (!rest.includes('</node>')) stack.push({ kind: 'nested', block: topBlock, tid: name })
        }
        // 缺 name/tid：整行按正文处理，仍属于当前显式块
        continue
      }
      continue
    }
    if (line.trim() === '</node>') continue // 孤立闭标签：解析器忽略
    if (line.replace(/^\s+/, '').startsWith('<node')) {
      const attrs = parseAttrs(line)
      const name = (attrs.name || attrs.tid || '').trim()
      if (!name) {
        addLine(currentSection, i)
        continue
      }
      if (currentSection) currentSection.interleaved = true
      const block = {
        kind: 'node',
        tid: name,
        title: (attrs.title || '').trim() || name,
        start: i,
        end: i,
        lines: [i],
        interleaved: false,
        attrs,
        parentAttr: (attrs.parent || '').trim(),
      }
      register(block)
      const gt = line.indexOf('>')
      const rest = gt >= 0 ? line.slice(gt + 1) : ''
      if (!rest.includes('</node>')) stack.push({ kind: 'top', block, tid: name })
      continue
    }
    const m2 = H2_RE.exec(line)
    if (m2) {
      secIndex += 1
      let title = m2[1].trim() || '(unnamed)'
      const secHidden = HIDDEN_SUFFIX.test(title)
      if (secHidden) title = title.replace(HIDDEN_SUFFIX, '').trim() || '(unnamed)'
      const tid = section_tid(st.fileTid, title, secIndex)
      const block = {
        kind: 'section',
        tid,
        title,
        start: i,
        end: i,
        lines: [i],
        interleaved: false,
        hidden: secHidden,
      }
      currentSection = block
      register(block)
      continue
    }
    addLine(currentSection, i)
  }
  return { h1Index, h1Title, blocks, byTid, nestedTids, dupTids }
}

function trimBlankEdges(lineObjs) {
  let a = 0
  let b = lineObjs.length
  while (a < b && lineObjs[a].text.replace(/^\uFEFF+/, '').trim() === '') a++
  while (b > a && lineObjs[b - 1].text.replace(/^\uFEFF+/, '').trim() === '') b--
  return lineObjs.slice(a, b)
}

function blockLineObjs(st, block) {
  return block.lines.map((i) => st.lines[i])
}

function insertBlockAt(lines, idx, movedLines) {
  const before = lines.slice(0, idx)
  const after = lines.slice(idx)
  const out = [...before]
  if (out.length && out[out.length - 1].text.trim() !== '') out.push(blankLine())
  out.push(...movedLines)
  if (after.length && after[0].text.trim() !== '') out.push(blankLine())
  out.push(...after)
  return out
}

function insertPointerAfterH1(lines, h1LineObj, pointerLine) {
  const at = h1LineObj ? lines.indexOf(h1LineObj) : -1
  if (at < 0) {
    return [pointerLine, blankLine(), ...lines]
  }
  const out = lines.slice(0, at + 1)
  if (out.length && out[out.length - 1].text.trim() !== '') out.push(blankLine())
  out.push(pointerLine)
  if (lines.length > at + 1 && lines[at + 1].text.trim() !== '') out.push(blankLine())
  out.push(...lines.slice(at + 1))
  return out
}

function fileTidMapOfStates(states) {
  const map = new Map()
  for (const st of states.values()) {
    if (st.deleted) continue
    if (!map.has(st.fileTid)) map.set(st.fileTid, [])
    map.get(st.fileTid).push(st)
  }
  return map
}

function resolveSourceFile(states, token, label = '源文件') {
  const raw = String(token ?? '').trim()
  if (!raw) reject(`${label}引用为空`)
  const byTid = fileTidMapOfStates(states)
  const tidHits = byTid.get(raw) || []
  if (tidHits.length === 1) return tidHits[0]
  if (tidHits.length > 1) reject(`${label} TID 不唯一: ${raw}`)
  let rel
  try {
    rel = normalizeMdRel(raw)
  } catch (e) {
    reject(`${label}不存在: ${raw}（${e.message}）`)
  }
  const st = states.get(rel)
  if (!st || st.deleted) reject(`${label}不存在: ${raw}`)
  return st
}

function resolveExistingFile(states, token, label = '目标文件') {
  const raw = String(token ?? '').trim()
  if (!raw) reject(`${label}引用为空`)
  const byTid = fileTidMapOfStates(states)
  const tidHits = byTid.get(raw) || []
  if (tidHits.length === 1) return tidHits[0]
  if (tidHits.length > 1) reject(`${label} TID 不唯一: ${raw}`)
  let rel
  try {
    rel = normalizeMdRel(raw)
  } catch (e) {
    reject(`${label}不存在: ${raw}（${e.message}）`)
  }
  const st = states.get(rel)
  if (!st || st.deleted) reject(`${label}不存在: ${raw}`)
  return st
}

function ensureVisible(st, what) {
  if (st.hiddenFile || isHiddenRel(st.rel)) reject(`禁止对归档（隐藏）文件执行结构手术: ${what}（${st.rel}）`)
}

function findBlockInFile(st, tid) {
  const scan = scanFile(st)
  if (scan.dupTids.includes(tid)) reject(`文件内 TID 重复，无法安全处理: ${tid}（${st.rel}）`)
  if (scan.byTid.has(tid)) {
    const block = scan.byTid.get(tid)
    if (block.kind === 'section' && block.interleaved) {
      reject(`段 ${tid} 与显式节点交错，无法安全搬动（${st.rel}）；请改为移动显式节点或先调整结构`)
    }
    return block
  }
  if (scan.nestedTids.has(tid)) {
    reject(`嵌套显式节点 ${tid} 不能单独拆分/搬动（随外层节点移动；${st.rel}）`)
  }
  return null
}

function findBlockAcrossFiles(states, tid) {
  const hits = []
  const nestedHits = []
  for (const st of states.values()) {
    if (st.deleted) continue
    if (st.hiddenFile || isHiddenRel(st.rel)) continue
    const scan = scanFile(st)
    if (scan.dupTids.includes(tid)) reject(`文件内 TID 重复，无法安全搬动: ${tid}（${st.rel}）`)
    if (scan.byTid.has(tid)) hits.push({ st, block: scan.byTid.get(tid) })
    else if (scan.nestedTids.has(tid)) nestedHits.push({ st, tid })
  }
  if (hits.length > 1) reject(`节点 TID 不唯一，无法确定要搬哪个: ${tid}（${hits.map((h) => h.st.rel).join('、')}）`)
  if (hits.length === 1) {
    const hit = hits[0]
    if (hit.block.kind === 'section' && hit.block.interleaved) {
      reject(`段 ${tid} 与显式节点交错，无法安全搬动（${hit.st.rel}）；请改为移动显式节点或先调整结构`)
    }
    return hit
  }
  if (nestedHits.length) {
    reject(`嵌套显式节点 ${tid} 不能单独搬动（随外层节点移动；${nestedHits.map((h) => h.st.rel).join('、')}）`)
  }
  return null
}

function planRejected(errors, extra = {}) {
  const report = {
    tool: 'plan',
    dry_run: true,
    status: 'rejected',
    operators: [],
    steps: [],
    files: { create: [], modify: [], delete: [], keep_pointer: [] },
    tid_map: {},
    stable_tids: [],
    parent_changes: [],
    reference_rewrites: [],
    tscl_definitions: { owner_changes: [] },
    diagnostics: extra.diagnostics || {
      scope: '未执行（计划被拒绝）',
      before: null,
      after: null,
      new_errors: [],
      new_warnings: [],
    },
    limitations: LIMITATIONS,
    errors: Array.isArray(errors) ? errors.map(String) : [String(errors)],
  }
  return report
}

/**
 * @param {string} libDir  .nodekb 目录（真实库，只读）
 * @param {object|Array} planInput  { ops:[…] } 或算子数组
 * @returns {object} dry-run 报告（status='dry-run' 或 'rejected'）
 */
export function planStructure(libDir, planInput, {reading=false}={}) {
  const root = path.resolve(libDir)
  try {
    let stStat
    try {
      stStat = fs.statSync(root)
    } catch {
      reject(`库目录不存在: ${libDir}`)
    }
    if (!stStat.isDirectory()) reject(`库目录不存在: ${libDir}`)

    let ops
    if (Array.isArray(planInput)) ops = planInput
    else if (planInput && typeof planInput === 'object' && Array.isArray(planInput.ops)) ops = planInput.ops
    else reject('计划必须是算子数组，或 {"ops":[…]}')
    if (!ops.length) reject('计划是空的：没有任何算子')

    const walkInfo = walkLibrary(root)
    const states = loadStates(root, walkInfo)

    const steps = []
    const stepPaths = new Set()
    const keepPointerRels = new Set()
    const deletedToNewFile = new Map() // 旧文件节点 TID → 新文件节点 TID（split 删除源文件时）
    const movedLineRefs = new Set()
    const movedTids = new Set()
    const operators = []

    const pushStep = (step) => {
      steps.push(step)
      if (step.op === 'create_file' || step.op === 'modify_file' || step.op === 'delete_file' || step.op === 'keep_pointer') {
        stepPaths.add(step.path)
      }
    }

    const checkFreshTargetDir = (rel) => {
      const parts = rel.split('/')
      parts.pop()
      let cur = root
      for (const p of parts) {
        cur = path.join(cur, p)
        if (fs.existsSync(cur)) {
          let s
          try {
            s = fs.statSync(cur)
          } catch {
            s = null
          }
          if (s && !s.isDirectory()) reject(`目标路径的父级不是目录: ${rel}`)
        }
      }
    }

    const assertNotMoved = (st, block, tid) => {
      for (const idx of block.lines) {
        if (movedLineRefs.has(st.lines[idx])) {
          reject(`节点 ${tid} 的行已在之前的算子中被搬动，不能重复搬动/拆分（${st.rel}）`)
        }
      }
    }

    ops.forEach((rawOp, idx) => {
      const order = idx + 1
      const where = `第 ${order} 个算子`
      if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) reject(`${where}必须是对象`)
      const opName = rawOp.op
      if (opName !== 'split' && opName !== 'move') {
        reject(`${where}：未知的 op ${JSON.stringify(opName)}（只支持 split / move）`)
      }

      if (opName === 'split') {
        if (rawOp.title !== undefined && (typeof rawOp.title !== 'string' || !rawOp.title.trim())) {
          reject(`${where}（split）：title 必须是非空字符串`)
        }
        if (rawOp.pointer !== undefined && typeof rawOp.pointer !== 'boolean') {
          reject(`${where}（split）：pointer 必须是布尔值`)
        }
        if (!Array.isArray(rawOp.nodes) || !rawOp.nodes.length) {
          reject(`${where}（split）：nodes 必须是非空 TID 数组`)
        }
        const nodeTids = []
        const seenNodes = new Set()
        for (const t of rawOp.nodes) {
          if (typeof t !== 'string' || !t.trim()) reject(`${where}（split）：nodes 里必须是非空 TID 字符串`)
          const tid = t.trim()
          if (seenNodes.has(tid)) reject(`${where}（split）：nodes 里重复列出 ${tid}`)
          seenNodes.add(tid)
          nodeTids.push(tid)
        }
        const src = resolveSourceFile(states, rawOp.from, `${where}（split）源文件`)
        ensureVisible(src, `${where}（split）源文件 ${src.rel}`)
        let toRel
        try {
          toRel = normalizeMdRel(rawOp.to)
        } catch (e) {
          reject(`${where}（split）：${e.message}`)
        }
        if (isHiddenRel(toRel)) reject(`${where}（split）：禁止把结构手术目标放进归档目录: ${toRel}`)
        if (toRel === src.rel) reject(`${where}（split）：目标文件不能是源文件本身: ${toRel}`)
        if (states.has(toRel) || fs.existsSync(path.join(root, toRel))) {
          reject(`${where}（split）：目标已存在: ${toRel}`)
        }
        checkFreshTargetDir(toRel)
        // 目标 TID 与现有文件/节点冲突在投影阶段由重复 TID 检查兜底，这里先给出直观提示
        const newFileTid = fileTidFromRel(toRel)
        if (fileTidMapOfStates(states).has(newFileTid)) {
          reject(`${where}（split）：目标文件 TID 已存在: ${newFileTid}（${toRel}）`)
        }

        const scan = scanFile(src)
        const selected = []
        for (const tid of nodeTids) {
          const block = findBlockInFile(src, tid)
          if (!block) reject(`${where}（split）：节点 ${tid} 不在源文件 ${src.rel} 内`)
          if (block.kind !== 'section' && block.kind !== 'node') {
            reject(`${where}（split）：只能拆分 ## 段或顶层显式节点: ${tid}`)
          }
          assertNotMoved(src, block, tid)
          selected.push(block)
        }
        selected.sort((a, b) => a.start - b.start)
        // 两个块的行集合不得重叠（嵌套节点已拒绝；段与显式块本应不相交）
        const usedLineIdx = new Set()
        for (const b of selected) {
          for (const li of b.lines) {
            if (usedLineIdx.has(li)) reject(`${where}（split）：所选节点行范围重叠: ${b.tid}`)
            usedLineIdx.add(li)
          }
        }

        const newTitle = (rawOp.title || '').trim() || scan.h1Title || path.basename(toRel, '.md')
        const pointer = rawOp.pointer === true
        const pointerLine = pointer
          ? { text: `> 已拆分至 [[node="${newFileTid}"]]`, orig: null, noRewrite: true }
          : null

        const newLines = [{ text: `# ${newTitle}`, orig: null }, blankLine()]
        selected.forEach((b, i) => {
          const trimmed = trimBlankEdges(blockLineObjs(src, b))
          newLines.push(...trimmed)
          if (i < selected.length - 1) newLines.push(blankLine())
        })

        // 从源文件删去所选块的全部原始行
        const removeIdx = new Set()
        for (const b of selected) {
          for (const li of b.lines) {
            removeIdx.add(li)
            movedLineRefs.add(src.lines[li])
            movedTids.add(b.tid)
          }
        }
        const remaining = src.lines.filter((_, i) => !removeIdx.has(i))
        const h1LineObj = scan.h1Index >= 0 ? src.lines[scan.h1Index] : null
        const hasRemainingBody = remaining.some((l) => {
          if (l === h1LineObj) return false
          return l.text.replace(/^\uFEFF+/, '').trim() !== ''
        })
        src.dirty = true

        // 新文件状态
        const createdState = {
          rel: toRel,
          abs: path.join(root, toRel),
          fileTid: newFileTid,
          folderType: (() => {
            const parts = toRel.split('/')
            parts.pop()
            return parts.length ? slugify(parts[parts.length - 1]) : 'root'
          })(),
          parentTid: (() => {
            const parts = toRel.split('/')
            parts.pop()
            return folderTid(parts)
          })(),
          hiddenFile: false,
          originalText: '',
          endsWithNewline: true,
          lines: newLines,
          dirty: true,
          created: true,
          deleted: false,
        }
        states.set(toRel, createdState)
        pushStep({
          op: 'create_file',
          path: toRel,
          reason: 'split',
          from: src.rel,
          nodes: selected.map((b) => b.tid),
        })

        if (!hasRemainingBody) {
          if (pointer && pointerLine) {
            const kept = []
            if (h1LineObj) kept.push(h1LineObj, blankLine())
            kept.push(pointerLine)
            src.lines = kept
            src.endsWithNewline = true
            keepPointerRels.add(src.rel)
            pushStep({ op: 'keep_pointer', path: src.rel, target: newFileTid, to: toRel })
          } else {
            src.deleted = true
            src.lines = []
            deletedToNewFile.set(src.fileTid, newFileTid)
            pushStep({ op: 'delete_file', path: src.rel, to: toRel })
          }
        } else if (pointer && pointerLine) {
          src.lines = insertPointerAfterH1(remaining, h1LineObj, pointerLine)
          src.endsWithNewline = true
          keepPointerRels.add(src.rel)
          pushStep({ op: 'keep_pointer', path: src.rel, target: newFileTid, to: toRel })
        } else {
          src.lines = remaining
          pushStep({ op: 'modify_file', path: src.rel, reason: 'remove_split_nodes', to: toRel })
        }

        operators.push({
          order,
          op: 'split',
          from: src.rel,
          from_tid: src.fileTid,
          to: toRel,
          to_tid: newFileTid,
          nodes: selected.map((b) => b.tid),
          title: newTitle,
          pointer,
        })
        return
      }

      // move
      if (typeof rawOp.node !== 'string' || !rawOp.node.trim()) reject(`${where}（move）：node 必须是非空 TID 字符串`)
      const nodeTid = rawOp.node.trim()
      for (const k of ['after', 'before']) {
        if (rawOp[k] !== undefined && rawOp[k] !== null && (typeof rawOp[k] !== 'string' || !rawOp[k].trim())) {
          reject(`${where}（move）：${k} 必须是非空 TID 字符串`)
        }
      }
      const hasAfter = rawOp.after !== undefined && rawOp.after !== null
      const hasBefore = rawOp.before !== undefined && rawOp.before !== null
      if (hasAfter && hasBefore) reject(`${where}（move）：after 与 before 不能同时给出`)
      const anchor = hasAfter ? rawOp.after.trim() : hasBefore ? rawOp.before.trim() : null
      if (anchor === nodeTid) reject(`${where}（move）：锚点不能是被搬节点本身: ${nodeTid}`)

      const hit = findBlockAcrossFiles(states, nodeTid)
      if (!hit) {
        // 给出更明确的拒绝原因：可能是文件节点/文件夹节点
        const fileHit = (fileTidMapOfStates(states).get(nodeTid) || [])[0]
        if (fileHit) reject(`${where}（move）：只能搬 ## 段或顶层显式节点，不能搬文件节点: ${nodeTid}`)
        reject(`${where}（move）：未找到要搬的节点: ${nodeTid}`)
      }
      const src = hit.st
      const block = hit.block
      ensureVisible(src, `${where}（move）源文件 ${src.rel}`)
      assertNotMoved(src, block, nodeTid)

      const dst = resolveExistingFile(states, rawOp.to, `${where}（move）目标文件`)
      ensureVisible(dst, `${where}（move）目标文件 ${dst.rel}`)
      if (dst.rel === src.rel) {
        reject(`${where}（move）：目标文件不能是源文件本身（同文件重排不在本算子范围）: ${dst.rel}`)
      }

      let anchorBlock = null
      if (anchor) {
        anchorBlock = findBlockInFile(dst, anchor)
        if (!anchorBlock) reject(`${where}（move）：锚点节点 ${anchor} 不在目标文件 ${dst.rel} 内`)
      }

      const movedLines = trimBlankEdges(blockLineObjs(src, block))
      if (!movedLines.length) reject(`${where}（move）：节点 ${nodeTid} 没有可搬的正文行`)

      // 目标：先加（位置在锚点前/后或末尾）
      let insertIdx = dst.lines.length
      if (anchorBlock) insertIdx = hasBefore ? anchorBlock.start : anchorBlock.end + 1
      dst.lines = insertBlockAt(dst.lines, insertIdx, movedLines)
      dst.dirty = true
      const position = anchor ? (hasBefore ? 'before' : 'after') : 'end'
      pushStep({
        op: 'modify_file',
        path: dst.rel,
        reason: anchor ? `insert_node_${position}:${anchor}` : 'append_node',
        node: nodeTid,
      })

      // 源：后减（不删除源文件）；先按旧索引记录原始行对象，再替换数组
      const oldLineObjs = block.lines.map((li) => src.lines[li])
      const removeIdx = new Set(block.lines)
      src.lines = src.lines.filter((_, i) => !removeIdx.has(i))
      src.dirty = true
      for (const lo of oldLineObjs) movedLineRefs.add(lo)
      movedTids.add(nodeTid)
      pushStep({
        op: 'modify_file',
        path: src.rel,
        reason: 'remove_node',
        node: nodeTid,
        to: dst.rel,
      })

      operators.push({
        order,
        op: 'move',
        node: nodeTid,
        from: src.rel,
        from_tid: src.fileTid,
        to: dst.rel,
        to_tid: dst.fileTid,
        position,
        anchor: anchor || null,
      })
    })

    // 引用重写与诊断需要旧库、投影节点
    const before = diagnoseRoot(root)

    // 结构投影（先算 TID 映射，再重写引用）
    let mapping
    let structuralProj
    withTempProjection(root, states, (tmpRoot) => {
      const proj = parseProjection(tmpRoot)
      const projDup = normalizedProblems(proj.problems, tmpRoot, root).filter((p) => /^重复 TID/.test(p))
      const beforeDup = normalizedProblems(before.problems, root, root).filter((p) => /^重复 TID/.test(p))
      const newDup = multisetDiff(projDup, beforeDup)
      if (newDup.length) reject(`投影出现重复 TID: ${newDup[0]}`)

      mapping = computeTidMapping({
        oldNodes: before.nodes,
        projNodes: proj.nodes,
        states,
        oldBase: root,
        projBase: tmpRoot,
        deletedToNewFile,
        movedTids,
        beforeProblems: before.problems,
        projProblems: proj.problems,
        root,
      })

      const rewriteResult = rewriteReferences({
        states,
        oldNodes: before.nodes,
        oldDefs: before.collected.defs,
        projNodes: proj.nodes,
        projDefs: proj.collected.defs,
        tidMap: mapping.map,
      })
      if (rewriteResult.errors.length) {
        reject(rewriteResult.errors.join('\n'))
      }
      structuralProj = { proj, rewrites: rewriteResult.rewrites }
    })

    // 后置引用重写只统计文件改动：补步骤与文件清单前先把最终诊断算了
    let readingReport
    let afterInfo
    withTempProjection(root, states, (tmpRoot) => {
      const proj = parseProjection(tmpRoot)
      if (reading && !(proj.report.errors || []).length) readingReport=comparePlan(root,before,tmpRoot,proj,states,mapping)
      const afterErrors = normalizeMessages(proj.report.errors || [], tmpRoot, root)
      const afterWarnings = normalizeMessages(proj.report.warnings || [], tmpRoot, root)
      const beforeErrors = before.report.errors || []
      const beforeWarnings = before.report.warnings || []
      const newErrors = multisetDiff(afterErrors, beforeErrors)
      const newWarnings = multisetDiff(afterWarnings, beforeWarnings)
      afterInfo = {
        errors: afterErrors,
        warnings: afterWarnings,
        newErrors,
        newWarnings,
        node_count: proj.report.node_count,
        advice_count: (proj.report.advice || []).length,
      }
    })

    // 补充只由引用重写触发的 modify_file 步骤
    for (const st of states.values()) {
      if (st.deleted) continue
      if (st.created) continue
      if (!st.dirty) continue
      if (keepPointerRels.has(st.rel)) continue
      const already = steps.some((s) => s.path === st.rel && s.op !== 'create_file')
      if (!already) {
        pushStep({ op: 'modify_file', path: st.rel, reason: 'reference_rewrite' })
      }
    }

    const diagnostics = {
      scope: '临时副本投影（已清理）',
      before: {
        error_count: (before.report.errors || []).length,
        warning_count: (before.report.warnings || []).length,
        errors: before.report.errors || [],
        warnings: before.report.warnings || [],
      },
      after: {
        error_count: afterInfo.errors.length,
        warning_count: afterInfo.warnings.length,
        errors: afterInfo.errors,
        warnings: afterInfo.warnings,
        node_count: afterInfo.node_count,
      },
      new_errors: afterInfo.newErrors,
      new_warnings: afterInfo.newWarnings,
    }

    if (afterInfo.newErrors.length) {
      return planRejected(
        [`计划后诊断新增 ${afterInfo.newErrors.length} 个 error，计划被拒绝：`, ...afterInfo.newErrors],
        { diagnostics },
      )
    }

    const numberedSteps = steps.map((s, i) => ({ step: i + 1, ...s }))
    const files = {
      create: [],
      modify: [],
      delete: [],
      keep_pointer: [],
    }
    for (const st of states.values()) {
      if (st.deleted) files.delete.push(st.rel)
      else if (st.created) files.create.push(st.rel)
      else if (keepPointerRels.has(st.rel)) files.keep_pointer.push(st.rel)
      else if (st.dirty) files.modify.push(st.rel)
    }
    for (const arr of Object.values(files)) arr.sort()

    const tidMapObj = {}
    for (const [k, v] of [...mapping.map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      tidMapObj[k] = v
    }

    const report = {
      tool: 'plan',
      dry_run: true,
      status: 'dry-run',
      operators,
      ...(reading ? {reading:readingReport ?? {unavailable:true}} : {}),
      steps: numberedSteps,
      files,
      tid_map: tidMapObj,
      stable_tids: [...mapping.stableTids],
      parent_changes: mapping.parentChanges,
      reference_rewrites: structuralProj.rewrites,
      tscl_definitions: { owner_changes: mapping.ownerChanges },
      diagnostics,
      limitations: LIMITATIONS,
      errors: [],
    }
    return report
  } catch (e) {
    if (e instanceof PlanReject) return planRejected([e.message])
    throw e
  }
}

// ------------------------------------------------------------------ 投影与诊断

function withTempProjection(root, states, fn) {
  const tempRel = path.relative(fs.realpathSync(root), fs.realpathSync(os.tmpdir()))
  if (!path.isAbsolute(tempRel) && tempRel !== '..' && !tempRel.startsWith('..'+path.sep)) reject('临时目录不得位于真实库内')
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nodekb-plan-'))
  const tmpRoot = path.join(base, 'lib')
  try {
    fs.cpSync(root, tmpRoot, {
      recursive: true,
      filter: src => path.basename(src) !== '.git' && (src === root || !fs.lstatSync(src).isSymbolicLink()),
    })
    for (const st of states.values()) {
      const abs = path.join(tmpRoot, st.rel)
      if (st.deleted) {
        try {
          fs.rmSync(abs, { force: true })
        } catch {
          // 不存在/删不掉都让后续解析暴露
        }
      } else if (st.created || st.dirty) {
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, stateText(st), 'utf8')
      }
    }
    return fn(tmpRoot)
  } finally {
    try {
      fs.rmSync(base, { recursive: true, force: true })
    } catch {
      // 清理失败不影响结果
    }
  }
}

function diagnoseRoot(root) {
  const problems = []
  const nodes = parse_library(root, problems)
  const collected = collectDefs(nodes)
  const advice = computeAdvice(nodes, collected.defs, root, {})
  const { report } = diag(nodes, { problems, strict: false, libRoot: root, advice })
  return { nodes, problems, collected, report }
}

function parseProjection(tmpRoot) {
  const problems = []
  const nodes = parse_library(tmpRoot, problems)
  const collected = collectDefs(nodes)
  const advice = computeAdvice(nodes, collected.defs, tmpRoot, {})
  const { report } = diag(nodes, { problems, strict: false, libRoot: tmpRoot, advice })
  return { nodes, problems, collected, report }
}

function normalizeMessages(list, tmpRoot, root) {
  const pairs = [
    [tmpRoot, root],
    [toPosix(tmpRoot), toPosix(root)],
  ]
  return list.map((m) => {
    let s = String(m)
    for (const [a, b] of pairs) {
      if (a) s = s.split(a).join(b)
    }
    return s
  })
}

function normalizedProblems(list, tmpRoot, root) {
  return normalizeMessages(list, tmpRoot, root)
}

function multisetDiff(afterList, beforeList) {
  const counts = new Map()
  for (const s of beforeList) counts.set(s, (counts.get(s) || 0) + 1)
  const diff = []
  for (const s of afterList) {
    const c = counts.get(s) || 0
    if (c > 0) counts.set(s, c - 1)
    else diff.push(s)
  }
  return diff
}

// ------------------------------------------------------------------ TID 映射

function sourceHead(node) {
  const src = String(node && node.source ? node.source : '')
  const m = /#L(\d+)(?:-L(\d+))?$/.exec(src)
  if (!m) return { abs: src, line: 0 }
  return { abs: src.slice(0, m.index), line: Number(m[1]) }
}

function relOfNodeSource(node, base) {
  const { abs } = sourceHead(node)
  if (!abs) return ''
  return relFromAbs(base, abs)
}

function computeTidMapping({
  oldNodes,
  projNodes,
  states,
  oldBase,
  projBase,
  deletedToNewFile,
  movedTids,
}) {
  const map = new Map()
  const reverse = new Map()
  const add = (oldTid, newTid, where) => {
    if (!oldTid || !newTid) return
    if (oldTid === newTid) return
    if (!projNodes.has(newTid)) {
      reject(`TID 映射目标不存在: ${oldTid} → ${newTid}（${where}）`)
    }
    if (map.has(oldTid) && map.get(oldTid) !== newTid) {
      reject(`TID 映射冲突: ${oldTid} 同时映射到 ${map.get(oldTid)} 与 ${newTid}`)
    }
    if (reverse.has(newTid) && reverse.get(newTid) !== oldTid) {
      reject(`TID 映射不唯一: ${reverse.get(newTid)} 与 ${oldTid} 都指向 ${newTid}`)
    }
    map.set(oldTid, newTid)
    reverse.set(newTid, oldTid)
  }

  // 旧段：按标题行位置索引
  const oldSectionByLoc = new Map()
  for (const old of oldNodes.values()) {
    if (old.kind !== 'section') continue
    const { abs, line } = sourceHead(old)
    if (!abs || !line) continue
    const rel = relFromAbs(oldBase, abs)
    oldSectionByLoc.set(`${rel}#L${line}`, old)
  }
  const oldSections = [...oldNodes.values()].filter((n) => n.kind === 'section')
  const mappedOldSections = new Set()

  // 投影段：通过行 provenance 找回旧标题行
  for (const pn of projNodes.values()) {
    if (pn.kind !== 'section') continue
    const { abs, line } = sourceHead(pn)
    if (!abs || !line) continue
    const rel = relFromAbs(projBase, abs)
    const st = states.get(rel)
    const lineObj = st && !st.deleted ? st.lines[line - 1] : null
    if (!lineObj || !lineObj.orig) continue
    const old = oldSectionByLoc.get(`${lineObj.orig.file}#L${lineObj.orig.line}`)
    if (!old) continue
    mappedOldSections.add(old.tid)
    add(old.tid, pn.tid, `段 ${old.tid} → ${pn.tid}`)
  }
  for (const old of oldSections) {
    if (!mappedOldSections.has(old.tid)) {
      reject(`无法安全映射位置型段 TID: ${old.tid}（${old.source} 的标题行在投影中不再是段标题）`)
    }
  }

  // 显式节点：TID = name/tid，必须原样保留（含嵌套节点）
  for (const old of oldNodes.values()) {
    if (old.kind !== 'node') continue
    if (!projNodes.has(old.tid)) {
      reject(`显式节点 ${old.tid} 在投影中消失（移动/拆分不得静默丢弃显式节点）`)
    }
  }

  // 文件节点：同 rel 保持不变；被拆空删除的走 deletedToNewFile 映射
  for (const old of oldNodes.values()) {
    if (old.kind !== 'file') continue
    const rel = relOfNodeSource(old, oldBase)
    const st = states.get(rel)
    if (st && !st.deleted) {
      const pn = projNodes.get(old.tid)
      if (!pn || pn.kind !== 'file') {
        reject(`文件节点 ${old.tid} 在投影中消失（${rel}）`)
      }
      continue
    }
    const targetTid = deletedToNewFile.get(old.tid)
    if (!targetTid) reject(`文件 ${rel} 在投影中消失却没有记录去向`)
    const pn = projNodes.get(targetTid)
    if (!pn || pn.kind !== 'file') reject(`文件 ${rel} 的映射目标不存在: ${targetTid}`)
    add(old.tid, targetTid, `文件 ${rel} 被删除 → ${targetTid}`)
  }

  // 新建文件必须真实出现在投影里
  for (const st of states.values()) {
    if (!st.created || st.deleted) continue
    const pn = projNodes.get(st.fileTid)
    if (!pn || pn.kind !== 'file') {
      reject(`新建文件在投影中未生成文件节点: ${st.rel}（期望 TID ${st.fileTid}）`)
    }
  }

  // 父节点变化（隐式父跟着文件走，显式 parent 属性重写在 reference_rewrites 里另记）
  const parentChanges = []
  for (const old of oldNodes.values()) {
    const newTid = map.get(old.tid) || old.tid
    if (!projNodes.has(newTid)) continue
    if (old.kind === 'folder' || old.kind === 'root') continue
    const pn = projNodes.get(newTid)
    if (!pn) continue
    if (String(old.parent_tid ?? '') !== String(pn.parent_tid ?? '')) {
      parentChanges.push({
        tid: newTid,
        old_tid: old.tid,
        from: old.parent_tid,
        to: pn.parent_tid,
      })
    }
  }

  // 稳定 TID：被搬动但在投影中 TID 未变的节点（显式节点）
  const stableTids = []
  for (const tid of movedTids) {
    if (!oldNodes.has(tid)) continue
    if (!projNodes.has(tid)) continue
    if (map.has(tid)) continue
    if (!stableTids.includes(tid)) stableTids.push(tid)
  }

  // tscl 定义：id 不变，owner 可能随块变化
  const oldDefs = collectDefs(oldNodes).defs
  const projDefs = collectDefs(projNodes).defs
  const ownerChanges = []
  for (const [id, oldDef] of oldDefs) {
    const pd = projDefs.get(id)
    if (!pd) reject(`tscl 定义 ${id} 在投影中消失（不得静默丢弃定义）`)
    if (oldDef.ownerTid !== pd.ownerTid) {
      ownerChanges.push({ id, from: oldDef.ownerTid, to: pd.ownerTid })
    }
  }

  return { map, stableTids, parentChanges, ownerChanges }
}

// ------------------------------------------------------------------ 引用重写

const REF_RE = /\[\[node\s*=\s*"([^"]+)"\]\]|\[\[tscl\s*=\s*"([^"]+)"\]\]|\[\[(?!node\s*=|tscl\s*=)([a-zA-Z0-9\u4e00-\u9fff:._-]+)\]\]/g
const NODE_TAG_RE = /<node\b[^>]*>/g
const PARENT_ATTR_RE = /(\bparent\s*=\s*)(["'])([^"']*)\2/g

function resolveInNodes(nodes, id) {
  if (nodes.has(id)) return id
  try {
    return resolve_path(nodes, id)
  } catch {
    return null
  }
}

/** 引用重写（内部步骤；导出以便对无法安全映射的拒绝分支做独立单测） */
export function rewriteReferences({ states, oldNodes, oldDefs, projNodes, projDefs, tidMap }) {
  const rewrites = []
  const errors = []

  const mapNodeRef = (id, raw) => {
    const canon = resolveInNodes(oldNodes, id)
    if (!canon) return { skip: true } // 基线已悬空：保持原样，不做猜测
    let desired
    if (tidMap.has(canon)) desired = tidMap.get(canon)
    else if (projNodes.has(canon)) desired = canon
    else return { error: `无法安全映射引用 ${raw}（旧目标 ${canon} 在投影中没有去向）` }
    if (!projNodes.has(desired)) return { error: `TID 映射目标不存在: ${desired}（来自 ${raw}）` }
    const hitProj = resolveInNodes(projNodes, id)
    if (hitProj === desired) return { skip: true }
    return { newId: desired }
  }

  const mapParentValue = (val, raw) => {
    const trimmed = valueTrim(val)
    if (!trimmed) return { skip: true }
    if (!oldNodes.has(trimmed)) return { skip: true } // 原本就悬空的 parent，不动
    const desired = tidMap.has(trimmed) ? tidMap.get(trimmed) : projNodes.has(trimmed) ? trimmed : null
    if (!desired) return { error: `无法安全映射 parent 属性 ${raw}（旧目标 ${trimmed} 没有去向）` }
    if (desired === trimmed) return { skip: true }
    return { newVal: val.replace(trimmed, desired) }
  }

  const valueTrim = (v) => String(v ?? '').trim()

  const files = [...states.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  for (const st of files) {
    if (st.deleted) continue
    const fence = makeFenceTracker()
    for (let i = 0; i < st.lines.length; i++) {
      const lineObj = st.lines[i]
      const line = lineObj.text
      const status = fence(line)
      if (status !== 'outside') continue
      if (lineObj.noRewrite) continue
      const len = line.length
      const regions = codeRegions(line)
        .map(([a, b]) => [Math.max(0, a), Math.min(len, b)])
        .filter(([a, b]) => b > a)
        .sort((a, b) => a[0] - b[0])
      const gaps = []
      let pos = 0
      for (const [a, b] of regions) {
        if (a > pos) gaps.push([pos, a])
        pos = Math.max(pos, b)
      }
      if (pos < len) gaps.push([pos, len])
      if (!gaps.length) continue

      const edits = []
      for (const [segStart, segEnd] of gaps) {
        const segment = line.slice(segStart, segEnd)
        const matches = []
        for (const m of segment.matchAll(REF_RE)) {
          matches.push({ type: 'ref', index: m.index, length: m[0].length, m })
        }
        for (const m of segment.matchAll(NODE_TAG_RE)) {
          matches.push({ type: 'tag', index: m.index, length: m[0].length, m })
        }
        matches.sort((a, b) => a.index - b.index)
        let lastEnd = -1
        for (const mm of matches) {
          if (mm.index < lastEnd) continue
          lastEnd = mm.index + mm.length
          const absStart = segStart + mm.index
          if (mm.type === 'ref') {
            const m = mm.m
            const kind = m[1] !== undefined ? 'node' : m[2] !== undefined ? 'tscl' : 'legacy'
            const id = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]
            const raw = m[0]
            if (kind === 'tscl') {
              if (oldDefs.has(id) && !projDefs.has(id)) {
                errors.push(`tscl 定义 ${id} 在投影中丢失（引用 ${raw}）`)
              }
              continue
            }
            if (kind === 'legacy' && oldDefs.has(id)) {
              // 实为宏的旧语法引用：定义 id 不变，只校验定义仍在
              if (!projDefs.has(id)) errors.push(`tscl 定义 ${id} 在投影中丢失（引用 ${raw}）`)
              continue
            }
            const res = mapNodeRef(id, raw)
            if (res.error) {
              errors.push(res.error)
              continue
            }
            if (res.skip) continue
            const after = kind === 'node' ? `[[node="${res.newId}"]]` : `[[${res.newId}]]`
            edits.push({
              start: absStart,
              end: absStart + raw.length,
              replacement: after,
              kind: kind === 'node' ? 'node' : 'legacy',
              before: raw,
              after,
            })
          } else {
            const tag = mm.m[0]
            for (const am of tag.matchAll(PARENT_ATTR_RE)) {
              const attrText = am[0]
              const val = am[3]
              const res = mapParentValue(val, attrText)
              if (res.error) {
                errors.push(res.error)
                continue
              }
              if (res.skip) continue
              const after = `${am[1]}${am[2]}${res.newVal}${am[2]}`
              const attrAbsStart = absStart + am.index
              edits.push({
                start: attrAbsStart,
                end: attrAbsStart + attrText.length,
                replacement: after,
                kind: 'parent',
                before: attrText,
                after,
              })
            }
          }
        }
      }

      if (!edits.length) continue
      edits.sort((a, b) => a.start - b.start)
      let newLine = ''
      let cursor = 0
      for (const ed of edits) {
        if (ed.start < cursor) continue // 理论上不会重叠
        newLine += line.slice(cursor, ed.start) + ed.replacement
        cursor = ed.end
        rewrites.push({
          file: st.rel,
          line: i + 1,
          column: ed.start + 1,
          kind: ed.kind,
          before: ed.before,
          after: ed.after,
        })
      }
      newLine += line.slice(cursor)
      if (newLine !== line) {
        lineObj.text = newLine
        st.dirty = true
      }
    }
  }
  return { rewrites, errors }
}

// ------------------------------------------------------------------ 人读格式

export function formatPlan(report) {
  const lines = []
  const r = report || {}
  if (r.status === 'rejected') {
    lines.push('结构手术 dry-run：已拒绝')
    for (const e of r.errors || []) lines.push(`  ✗ ${e}`)
    if (r.diagnostics && r.diagnostics.new_errors && r.diagnostics.new_errors.length) {
      lines.push('计划后诊断新增 error:')
      for (const e of r.diagnostics.new_errors) lines.push(`  ✗ ${e}`)
    }
    return lines.join('\n')
  }

  if (r.reading) return r.reading.unavailable ? '只读预演 · 结构错误导致阅读量未知，详见 --json' : formatReadingPlan(r)
  lines.push('结构手术 dry-run（未写入真实库）')
  lines.push('')
  lines.push(`算子（${(r.operators || []).length} 个，按顺序应用）：`)
  for (const op of r.operators || []) {
    if (op.op === 'split') {
      lines.push(
        `  ${op.order}. split ${op.from} → ${op.to}` +
          `（节点 ${op.nodes.join('、')}；标题「${op.title}」；pointer=${op.pointer}）`,
      )
    } else {
      const pos = op.position === 'end' ? '末尾' : `${op.position} ${op.anchor}`
      lines.push(`  ${op.order}. move ${op.node}：${op.from} → ${op.to}（位置 ${pos}）`)
    }
  }

  lines.push('')
  lines.push(`步骤（${(r.steps || []).length} 个）：`)
  for (const st of r.steps || []) {
    const extra = st.reason ? `（${st.reason}）` : ''
    lines.push(`  ${st.step}. ${st.op} ${st.path}${extra}`)
  }

  lines.push('')
  lines.push('文件清单：')
  const f = r.files || {}
  for (const p of f.create || []) lines.push(`  + 创建 ${p}`)
  for (const p of f.modify || []) lines.push(`  ~ 修改 ${p}`)
  for (const p of f.delete || []) lines.push(`  - 删除 ${p}`)
  for (const p of f.keep_pointer || []) lines.push(`  > 保留指针 ${p}`)

  lines.push('')
  const tm = Object.entries(r.tid_map || {})
  if (tm.length) {
    lines.push('TID 映射（旧 → 新，仅列变化的）：')
    for (const [a, b] of tm) lines.push(`  ${a} → ${b}`)
  } else {
    lines.push('TID 映射：无变化')
  }
  if ((r.stable_tids || []).length) {
    lines.push(`稳定 TID（被搬动但 TID 未变）：${r.stable_tids.join('、')}`)
  }
  if ((r.parent_changes || []).length) {
    lines.push('父节点变化：')
    for (const pc of r.parent_changes) lines.push(`  ${pc.tid}：${pc.from} → ${pc.to}`)
  }
  const ownerChanges = r.tscl_definitions?.owner_changes || []
  if (ownerChanges.length) {
    lines.push('tscl 定义 owner 变化（定义 id 不变）：')
    for (const oc of ownerChanges) lines.push(`  ${oc.id}：${oc.from} → ${oc.to}`)
  }

  lines.push('')
  const rw = r.reference_rewrites || []
  if (rw.length) {
    lines.push(`引用重写（${rw.length} 处）：`)
    for (const x of rw) lines.push(`  ${x.file}:${x.line}:${x.column} [${x.kind}] ${x.before} → ${x.after}`)
  } else {
    lines.push('引用重写：无')
  }

  lines.push('')
  const d = r.diagnostics || {}
  if (d.before && d.after) {
    lines.push(`计划后诊断（${d.scope || '临时副本投影'}）：`)
    lines.push(
      `  前：${d.before.error_count} error / ${d.before.warning_count} warning` +
        `；后：${d.after.error_count} error / ${d.after.warning_count} warning`,
    )
    if ((d.new_errors || []).length) {
      lines.push('  新增 error：')
      for (const e of d.new_errors) lines.push(`    ✗ ${e}`)
    } else {
      lines.push('  新增 error：无')
    }
    if ((d.new_warnings || []).length) {
      lines.push('  新增 warning：')
      for (const w of d.new_warnings) lines.push(`    ! ${w}`)
    }
  } else {
    lines.push('计划后诊断：未执行')
  }

  lines.push('')
  lines.push('限制：')
  for (const l of r.limitations || []) lines.push(`  - ${l}`)
  if ((r.errors || []).length) {
    lines.push('')
    lines.push('错误：')
    for (const e of r.errors) lines.push(`  ✗ ${e}`)
  }
  return lines.join('\n')
}
