import path from 'node:path'
import { writeLengths } from './write.js'
import { parse_file, resolveHidden } from './mdlib.js'
import { extractRefs, slugify } from './parse.js'
import { collectDefs } from './defs.js'
import { render_node, render_subtree } from './render.js'
import { loadRules, excludedAdviceDirs } from './rules.js'
import { loadIgnore, filterAdvice } from './diag.js'
import { defaults } from './reading-audit.js'

const fileOf = n => n.source.replace(/#L\d+(?:-L\d+)?$/, '')
const sameFile = (n,res) => n.source && path.relative(res.abs,fileOf(n)) === ''

// Standalone DSH CLI has no post-write parse. Replace just this file in memory.
function localView(before,res) {
  const parts = res.rel.slice(0,-3).split('/').map(slugify)
  const tid = parts.join(':')
  parts.pop()
  const after = new Map()
  for (const [id,n] of before) if (!sameFile(n,res)) after.set(id,{...n})
  for (const n of parse_file(res.abs,tid,parts.at(-1)||'root',parts.join(':')||'root')) {
    if (after.has(n.tid)) throw new Error('duplicate')
    after.set(n.tid,n)
  }
  resolveHidden(after)
  return after
}

function affected(nodes,defs,changed,res) {
  const dirty = new Set()
  for (const n of nodes.values()) if (sameFile(n,res)) dirty.add(n.tid)
  if (!changed.size) return dirty
  const refs = text => text.includes('[[') ? extractRefs(text).filter(r=>r.kind!=='node') : []
  const reverse = new Map()
  for (const [id,d] of defs) for (const r of refs(d.body)) {
    if (!reverse.has(r.id)) reverse.set(r.id,new Set())
    reverse.get(r.id).add(id)
  }
  for (const id of changed) for (const owner of reverse.get(id)||[]) changed.add(owner)
  for (const n of nodes.values()) {
    if (!n.hidden && refs(n.content).some(r=>changed.has(r.id))) dirty.add(n.tid)
  }
  return dirty
}

function compare(root,before,after,res,rules,opts) {
  const a = {libRoot:root,defs:collectDefs(before).defs}
  const b = {libRoot:root,defs:collectDefs(after).defs}
  const changed = new Set()
  for (const [id,d] of b.defs) if (a.defs.get(id)?.body!==d.body) changed.add(id)
  const dirty = affected(after,b.defs,changed,res)
  const files = new Set()
  const roots = new Set()
  for (const id of dirty) {
    let n = after.get(id)
    if (n.hidden) continue
    files.add(fileOf(n))
    const seen = new Set()
    while (n && !seen.has(n.tid)) {
      seen.add(n.tid)
      if (n.kind==='file') roots.add(n.tid)
      n = after.get(n.parent_tid)
    }
  }
  if (files.size>20) return {status:'partial',files:files.size,items:[]}
  const ignore = loadIgnore(root).advice
  const items = []
  function check(n,code,old,value,max) {
    if (value<=max || (old>max && value-old<300)) return
    const file = path.relative(root,fileOf(n)).split(path.sep).join('/')
    if (excludedAdviceDirs(rules,code).some(d=>file.startsWith(d+'/')) ||
        !filterAdvice([{code,tid:n.tid}],ignore).length) return
    items.push({tid:n.tid,code,before:old,after:value})
  }
  for (const id of dirty) {
    const n = after.get(id)
    if (n.hidden) continue
    const prev = before.get(id)
    if (!changed.size && prev?.content===n.content) continue
    const value = render_node(after,id,b).length
    if (value>opts.bodyChars) check(n,'long-body',prev?render_node(before,id,a).length:0,value,opts.bodyChars)
  }
  for (const id of roots) {
    const n = after.get(id)
    const [old,value] = sameFile(n,res) ? writeLengths.get(res) : [0,0]
    check(n,'long-file',old,value,opts.fileChars)
    const entry = path.relative(root,fileOf(n)).split(path.sep).join('/')==='index/entry.md'
    const tree = render_subtree(after,id,1,b).length
    if (tree<=opts.subtreeChars && !entry) continue
    const prev = before.has(id)?render_subtree(before,id,1,a).length:0
    check(n,'long-subtree',prev,tree,opts.subtreeChars)
    if (entry) check(n,'long-entry',Math.max(old,prev),Math.max(value,tree),opts.entryChars)
  }
  if (!items.length) return
  items.sort((x,y)=>Number(y.code==='long-entry')-Number(x.code==='long-entry') ||
    Number(y.code==='long-body')-Number(x.code==='long-body') || (y.after-y.before)-(x.after-x.before))
  return {status:'ok',total:items.length,items:items.slice(0,2)}
}

export function writeDelta(root,before,after,res) {
  try {
    const rules = loadRules(root).rules
    const config = rules?.advice?.reading
    if (!config?.onWrite || res.rel.split('/').includes('.hidden')) return
    return compare(root,before,after || localView(before,res),res,rules,{...defaults,...config})
  } catch {
    return {status:'unavailable',items:[]}
  }
}

export function deltaText(delta) {
  if (delta.status==='unavailable') return '阅读建议不可用'
  if (delta.status==='partial') return '阅读建议：影响 '+delta.files+' 个文件，未完整检查，请用 kb_diag profile=reading'
  return '阅读建议：'+delta.items.map(x=>x.tid+' '+x.code+' '+x.before+'→'+x.after+' 字符').join('，')+'。按独立问题分节或检查内联。'
}
