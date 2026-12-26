// Opt-in ranked search. Cache only lexical fields, never visibility, roles or scores.
import path from 'node:path'
import { loadRules } from './rules.js'
import { resolve_path, subtreeTids } from './render.js'

const fold = s => s.normalize('NFKC').toLowerCase()
const tokens = s => s.match(/[\u4e00-\u9fff]+|[a-z0-9_]+(?:[.:-][a-z0-9_]+)*/g) || []
const cache = new WeakMap()
const weights = [3, 1.5, 1]
const lengths = [0.3, 0.2, 0.65]
const stop = new Set('怎么 如何 是否 什么 一个 目前 需要 为什么 可以 这个 那个 进行 已经 以及 还是 不能 不会 应该 时候 问题'.split(' '))

function split(word, add) {
  if (/^[\u4e00-\u9fff]/.test(word)) {
    for (let i=1; i<word.length; i++) {
      const g = word.slice(i-1,i+1)
      if (!stop.has(g)) add(g,1)
    }
  } else {
    add(word,1)
    if (/[.:-]/.test(word) && !/^v?\d+(\.\d+)+$/.test(word)) {
      for (const part of word.split(/[.:-]/)) if (part.length > 1) add(part,.3)
    }
  }
}

function fields(n) {
  const raw = [n.title,n.tid,n.content]
  const prev = cache.get(n)
  if (prev && raw.every((s,i)=>s===prev.raw[i])) return prev
  const text = raw.map(fold)
  const data = text.map(s => {
    const tf = new Map()
    let size = 0
    const add = t => { tf.set(t,(tf.get(t)||0)+1); size++ }
    for (const word of tokens(s)) split(word,add)
    return { tf,size }
  })
  const row = {raw,text,data}
  cache.set(n,row)
  return row
}

function roleFactor(n,query,rules,root) {
  const file = root && n.source ? path.relative(root,n.source.split('#L')[0]).replaceAll('\\','/') : ''
  const role = rules.find(([key])=>key.endsWith('/') ? file.startsWith(key) : file===key)?.[1] || n.type
  const history = role==='history' || role==='git-history'
  if (/历史|变更|旧版|以前/.test(query)) return history ? 1.15 : 1
  if (/待办|复验|后续/.test(query)) return role==='todo' ? 1.2 : 1
  if (/踩坑|报错|异常|故障/.test(query)) return role==='lessons' ? 1.2 : 1
  if (/入口|导航/.test(query)) return role==='navigation' || role==='index' ? 1.2 : 1
  return role==='doc' ? 1.12 : history || role==='navigation' || role==='index' ? .9 : 1
}

export function rankNodes(nodes,query,{type,scope,includeHidden,libRoot,defs}) {
  const q = fold(query.trim())
  if (!q) return {rows:[],terms:[]}
  let inside
  if (scope) {
    const parent = resolve_path(nodes,scope)
    if (!parent) throw new Error('未找到 scope: '+scope)
    inside = subtreeTids(nodes,parent,{includeHidden})
  }
  const config = loadRules(libRoot).rules?.search || {}
  const roles = Object.entries(config.roles || {}).sort(([a],[b])=>b.length-a.length)
  const terms = new Map()
  function add(t,w) {
    if (terms.size < 64 || terms.has(t)) terms.set(t,Math.max(w,terms.get(t)||0))
  }
  const words = tokens(q)
  for (const word of words) split(word,add)
  for (const [key,values] of Object.entries(config.aliases || {})) {
    if (!q.includes(fold(key))) continue
    for (const v of values) for (const word of tokens(fold(v))) split(word,(t,w)=>add(t,w*.65))
  }
  const corpus = [], avg = [0,0,0], df = new Map()
  for (const n of nodes.values()) {
    if ((!includeHidden && n.hidden) || (type && n.type!==type) || (inside && !inside.has(n.tid))) continue
    if (n.kind==='folder' && fold(n.tid)!==q && fold(n.title)!==q) continue
    const row = fields(n)
    corpus.push({n,...row})
    for (let i=0;i<3;i++) avg[i]+=row.data[i].size
    for (const t of terms.keys()) if (row.data.some(f=>f.tf.has(t))) df.set(t,(df.get(t)||0)+1)
  }
  const N = corpus.length
  const important = words.filter(t=>/[._:-]/.test(t) && df.has(t))
  for (const [t,w] of terms) {
    const freq = df.get(t)||0
    if (!freq) terms.delete(t)
    else terms.set(t,w*Math.log(1+(N-freq+.5)/(freq+.5)))
  }
  const ranked = [], owner = defs?.get(query.trim())?.ownerTid
  const mass = [...terms.values()].reduce((a,b)=>a+b,0)
  for (const {n,text,data} of corpus) {
    const exact = n.tid===query.trim() ? 3 : text[1]===q ? 2 : n.tid===owner ? 1 : 0
    let score=0, covered=0, strong=0
    for (const [t,w] of terms) {
      let tf=0
      for (let i=0;i<3;i++) {
        const f = data[i].tf.get(t)
        if (f) tf += weights[i]*f/(1-lengths[i]+lengths[i]*data[i].size*N/(avg[i]||1))
      }
      if (!tf) continue
      score += w*tf*2.2/(1.2+tf)
      covered+=w
      if (important.includes(t)) strong++
    }
    const literal = text.some(s=>s.includes(q))
    if (!exact && !literal && (!score || (important.length && !strong))) continue
    if (text[0]===q) score+=8
    else if (text[0].includes(q)) score+=4
    else if (literal) score+=1
    score *= (1+.18*covered/(mass||1))*roleFactor(n,q,roles,libRoot)
    ranked.push({n,exact,score,strong,literal})
  }
  ranked.sort((a,b)=>b.exact-a.exact || b.strong-a.strong || b.score-a.score ||
    (a.n.tid<b.n.tid?-1:1))
  const threshold = (ranked[0]?.score||0)*.18
  const rows = ranked.filter(r=>r.exact || r.literal || r.strong || r.score>=threshold).map(r=>r.n)
  return {rows,terms:[...terms.keys()],weights:terms,q}
}

// Preserve source lines and rank rendered lines separately. Never invent source coordinates.
export function bestLines(text,plan,budget) {
  const rows = []
  for (const [i,line] of text.split('\n').entries()) {
    const s = fold(line)
    let score = s.includes(plan.q) ? 5 : 0, peak = 0, at = Math.max(0,s.indexOf(plan.q))
    for (const [t,w] of plan.weights) {
      const pos = s.indexOf(t)
      if (pos<0) continue
      score+=w
      if (w>peak) { peak=w; at=pos }
    }
    if (!score) continue
    const start = Math.max(0,Math.min(line.length-budget,at-Math.floor(budget/2)))
    rows.push({i,score:score/(1+line.length/600),text:line.slice(start,start+budget).trim()})
  }
  return rows.sort((a,b)=>b.score-a.score || a.i-b.i)
}
