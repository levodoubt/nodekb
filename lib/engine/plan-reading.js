import fs from 'node:fs'
import path from 'node:path'
import { render_node, render_subtree } from './render.js'
import { cmdRead } from './commands.js'
import { extractRefs } from './parse.js'

function auto(nodes,tid,ctx) {
  let cursor, first, total=0, pages=0
  do {
    const r=cmdRead(nodes,tid,{...ctx,auto:true,cursor})
    if (r.code || ++pages>256) return null
    first ??= {view:r.view,first_chars:r.text.length}
    total+=r.text.length
    cursor=r.cursor
  } while(cursor)
  return {...first,pages,total_chars:total}
}

function measure(fn) {
  try { return fn().length } catch { return null }
}

function snapshot(root,{nodes,collected}) {
  const ctx={libRoot:root,defs:collected.defs}
  const files=new Map(), bodies=new Map(), incoming=new Map()
  for (const n of nodes.values()) {
    if (n.hidden || n.kind==='folder') continue
    const abs=n.source.replace(/#L\d+(?:-L\d+)?$/,'')
    const rel=path.relative(root,abs).split(path.sep).join('/')
    if (!files.has(rel)) files.set(rel,{max_body:0})
    const f=files.get(rel)
    if (n.kind==='file') {
      f.tid=n.tid
      f.file_chars=measure(()=>fs.readFileSync(abs,'utf8'))
      f.subtree_chars=measure(()=>render_subtree(nodes,n.tid,1,ctx))
    }
    const chars=measure(()=>render_node(nodes,n.tid,ctx))
    f.max_body=chars===null || f.max_body===null ? null : Math.max(f.max_body,chars)
    bodies.set(n.tid,{file:rel,chars})
    for(const r of extractRefs(n.content)) {
      if(r.kind==='tscl' || (r.kind==='legacy' && ctx.defs.has(r.id))) continue
      if(!incoming.has(r.id)) incoming.set(r.id,new Set())
      incoming.get(r.id).add(n.tid)
    }
  }
  function detail(rel) {
    const f=files.get(rel)
    return f?.tid ? {...f,auto:auto(nodes,f.tid,ctx)} : null
  }
  function node(tid) {
    const item=bodies.get(tid)
    if(!item) return null
    return {tid,...item,auto:auto(nodes,tid,ctx),backlinks:[...(incoming.get(tid)||[])]}
  }
  return {files,bodies,detail,node}
}

function summary(rows,key) {
  const values=rows.map(x=>x[key]).filter(Boolean)
  const max=k=>values.some(x=>x[k]==null)?null:values.reduce((m,x)=>Math.max(m,x[k]),0)
  return {files:values.length,max_body:max('max_body'),max_file:max('file_chars'),
    max_subtree:max('subtree_chars'),fragments:values.filter(x=>x.file_chars!=null && x.file_chars<500).length}
}

// Compare final, post-rewrite snapshots. Include indirect changes outside the edited files.
export function comparePlan(root,before,tmpRoot,after,states,mapping) {
  const a=snapshot(root,before), b=snapshot(tmpRoot,after)
  const affected=new Set()
  for (const st of states.values()) if(st.dirty || st.created || st.deleted) affected.add(st.rel)
  for (const [file,f] of b.files) {
    if (JSON.stringify(a.files.get(file))!==JSON.stringify(f)) affected.add(file)
  }
  const moved=[]
  for (const [tid,old] of a.bodies) {
    const next=mapping.map.get(tid) ?? tid
    const now=b.bodies.get(next)
    if (old.chars!==now?.chars) affected.add(old.file)
    if (before.nodes.get(tid).kind==='file' || (old.file===now?.file && next===tid)) continue
    moved.push({before:a.node(tid),after:b.node(next),old_tid_reused:tid!==next && after.nodes.has(tid)})
  }
  const files=[...affected].sort().map(file=>({file,before:a.detail(file),after:b.detail(file)}))
  return {scope:'affected_visible_files',files,moved,before:summary(files,'before'),after:summary(files,'after'),
    review:['核对旧位置与同名错指、库外脚本及散文引用。','auto 页数仅指当前视图，目录不含下钻成本。碎片按原文不足 500 字符统计。']}
}

export function formatReadingPlan(r) {
  const {files,moved,before:a,after:b,review}=r.reading
  const show=n=>n??'?'
  const pair=k=>show(a[k])+'→'+show(b[k])
  const lines=['只读预演 · 未写库 · 受影响可见文件 '+pair('files'),
    '最大正文 '+pair('max_body')+' · 最大原文 '+pair('max_file')+' · 最大整支 '+pair('max_subtree')+' · 碎片 '+pair('fragments')]
  function info(f) {
    if(!f) return '—'
    const v=f.auto
    return [f.file_chars,f.max_body,f.subtree_chars].map(show).join('/')+' '+(v?v.view+' '+v.first_chars+'字/'+v.pages+'页':'?')
  }
  lines.push('原文/正文峰值/整支 · auto 首屏与页数')
  for(const f of files.slice(0,5)) lines.push(f.file+' '+info(f.before)+' → '+info(f.after))
  for(const n of moved.slice(0,3)) lines.push(n.before.tid+' → '+(n.after?.tid??'?')+' 正文 '+show(n.before.chars)+'→'+show(n.after?.chars)+' 续页 '+show(n.before.auto ? n.before.auto.pages-1 : null)+'→'+show(n.after?.auto ? n.after.auto.pages-1 : null)+(n.old_tid_reused?' 旧地址已复用':''))
  lines.push('TID 变化 '+Object.keys(r.tid_map).length+' · 引用重写 '+r.reference_rewrites.length+' · 定义迁移 '+r.tscl_definitions.owner_changes.length+' · 新增告警 '+r.diagnostics.new_warnings.length)
  if(a.max_body!==null && b.max_body>=a.max_body) lines.push('最大正文未缩短，需另查分节。')
  lines.push(...review,'完整映射、反链与诊断见 --json。')
  return lines.map(s=>s.length>150?s.slice(0,149)+'…':s).join('\n')
}
