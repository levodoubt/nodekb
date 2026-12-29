import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { collectDefs } from './defs.js'
import { render_node, render_subtree, subtreeTids } from './render.js'
import { loadRules, excludedAdviceDirs } from './rules.js'
import { loadIgnore, filterAdvice } from './diag.js'

const source = n => n.source.replace(/#L\d+(?:-L\d+)?$/, '')
export const defaults = { bodyChars:1500, fileChars:4000, subtreeChars:5000, entryChars:800 }

export function readingAudit(nodes, root, opts = {}) {
  const limit = Number(opts.limit ?? 5)
  if (opts.profile !== 'reading' || !Number.isInteger(limit) || limit < 1 || limit > 20)
    throw new Error('profile=reading, limit 1–20')
  const includeHidden = !!(opts.include_hidden ?? opts.hidden)
  const ctx = { libRoot:root, defs:collectDefs(nodes).defs, includeHidden }
  const rules = loadRules(root).rules
  const thresholds = { ...defaults, ...rules?.advice?.reading }
  const ignore = loadIgnore(root).advice
  const scope = opts.scope ?? '.'
  const files = new Map()
  for (const n of nodes.values()) {
    if (n.kind !== 'file' || (n.hidden && !includeHidden)) continue
    const file = path.relative(root, source(n)).split(path.sep).join('/')
    files.set(file, n)
  }
  const target = scope === '.' ? null : nodes.get(scope)
  if (scope !== '.' && (!target || (target.hidden && !includeHidden)))
    throw new Error('scope 需要可见的完整 TID')
  const inside = target && subtreeTids(nodes,target.tid,ctx)
  const groups = new Map()
  const counts = { scanned_nodes:0, scanned_files:0, matched:0, ignored:0, remaining:0, unknown:0 }
  const totals = {}
  function signal(g, code, tid, size, max) {
    if (size == null || size <= max) return false
    counts.matched++
    if (excludedAdviceDirs(rules,code).some(d=>g.file.startsWith(d+'/')) ||
        !filterAdvice([{code,tid}],ignore).length) {
      counts.ignored++
      return false
    }
    counts.remaining++
    totals[code] = (totals[code] || 0)+1
    if (!g.signals.includes(code)) g.signals.push(code)
    g.ratio = Math.max(g.ratio,size/max)
    g.excess = Math.max(g.excess,size-max)
    return true
  }
  function measure(fn) {
    try { return fn().length } catch { counts.unknown++; return null }
  }
  for (const n of nodes.values()) {
    if (n.kind === 'folder' || (!includeHidden && n.hidden) || (inside && !inside.has(n.tid))) continue
    const file = path.relative(root,source(n)).split(path.sep).join('/')
    const owner = files.get(file)
    if (!owner) continue
    counts.scanned_nodes++
    let g = groups.get(file)
    if (!g) {
      counts.scanned_files++
      const tid = owner.tid
      const raw = measure(()=>fs.readFileSync(source(owner),'utf8'))
      const tree = measure(()=>render_subtree(nodes,tid,1,ctx))
      g = { file,tid,file_chars:raw,subtree_chars:tree,whole_file:true,
        signals:[],nodes:[],ratio:0,excess:0 }
      groups.set(file,g)
      if (raw == null || tree == null) g.signals.push('unknown')
      if (file === 'index/entry.md') signal(g,'long-entry',tid,Math.max(raw,tree),thresholds.entryChars)
      signal(g,'long-file',tid,raw,thresholds.fileChars)
      signal(g,'long-subtree',tid,tree,thresholds.subtreeChars)
    }
    const embedSizes = new Map()
    const body = measure(()=>render_node(nodes,n.tid,{...ctx,embedSizes}))
    if (body === null || signal(g,'long-body',n.tid,body,thresholds.bodyChars)) {
      const raw = n.content.length
      const embeds = [...embedSizes].sort((a,b)=>b[1]-a[1]).slice(0,2).map(([id,chars])=>({id,chars}))
      g.nodes.push({ref:n.tid, ...(n.kind==='node'?{node_tid:n.tid}:{}), ...(embeds.length?{embeds}:{}), raw_chars:raw, body_chars:body,
        line:Number(n.source.match(/#L(\d+)(?:-L\d+)?$/)?.[1]),
        fix:body===null?'unknown':raw<=thresholds.bodyChars?'review-embeds':'review-sections'})
    }
  }
  const rows = [...groups.values()].filter(g=>g.signals.length || g.nodes.length)
  rows.sort((a,b)=>Number(b.signals.includes('long-entry'))-Number(a.signals.includes('long-entry')) ||
    b.ratio-a.ratio || b.excess-a.excess || a.file.localeCompare(b.file,'en'))
  const pages = []
  for (const {ratio,excess,...g} of rows) {
    g.nodes.sort((a,b)=>b.body_chars-a.body_chars || a.ref.localeCompare(b.ref,'en'))
    const detail = target?.kind==='file' && target.tid===g.tid
    for (let i=0;i===0 || (detail && i<g.nodes.length);i+=2)
      pages.push({...g,nodes:g.nodes.slice(i,i+2),more_nodes:Math.max(0,g.nodes.length-i-2)})
  }
  const key = createHash('sha256').update(JSON.stringify([root,scope,includeHidden,limit,thresholds,counts,pages])).digest('hex').slice(0,16)
  const pos = opts.cursor ? Number(String(opts.cursor).split('.')[1]) : 0
  if (opts.cursor && (!Number.isSafeInteger(pos) || pos<0 || pos>=pages.length || opts.cursor!==key+'.'+pos))
    throw new Error('cursor 无效或诊断结果已变化')
  const items = pages.slice(pos,pos+limit)
  while (items.length>1 && readingText({errors:[],warnings:[],reading:{items,counts,totals,files:rows.length}}).length>1150) items.pop()
  const cursor = pos+items.length<pages.length ? key+'.'+(pos+items.length) : undefined
  return {scope,thresholds,counts,totals,files:rows.length,items,
    ...(cursor ? {cursor} : {})}
}

export function readingText(report) {
  const {items,counts:c,totals,cursor,files} = report.reading
  const lines = ['阅读成本 · 错误 '+report.errors.length+' 告警 '+report.warnings.length+'（完整结构见普通 diag）',
    ...report.errors.slice(0,3).map(e=>String(e).slice(0,120)),
    '命中 '+c.matched+' 豁免 '+c.ignored+' 剩余 '+c.remaining+' 未知 '+c.unknown+' · '+files+' 文件',
    Object.entries(totals).map(([k,v])=>k+' '+v).join(' ')]
  for (const g of items) {
    lines.push(g.tid+' · 原文 '+(g.file_chars??'?')+' 整支 '+(g.subtree_chars??'?')+' · '+g.signals.join(' '))
    for (const n of g.nodes) lines.push('  '+n.ref+' L'+n.line+' '+n.raw_chars+' → '+(n.body_chars??'?')+' '+n.fix+(n.embeds?.map(e=>' '+e.id+'='+e.chars).join('')||''))
    if (g.more_nodes) lines.push('  另 '+g.more_nodes+' 项，scope='+g.tid)
  }
  if (cursor) lines.push('cursor='+cursor)
  return lines.join('\n')
}
