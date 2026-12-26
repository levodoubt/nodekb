// node test/retrieval.mjs <about-node-memory/.nodekb> compact ranked
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { parse_library } from '../lib/engine/mdlib.js'
import { collectDefs } from '../lib/engine/defs.js'
import { cmdRead, cmdSearch } from '../lib/engine/commands.js'
if (process.argv[2]) run(path.resolve(process.argv[2]), process.argv.slice(3))
function run(libRoot, profiles) {
  const cases = JSON.parse(fs.readFileSync(new URL('retrieval.json', import.meta.url)))
  const nodes = parse_library(libRoot)
  const opts = {libRoot, defs: collectDefs(nodes).defs}
  const visible = [...nodes.values()].filter(n => !n.hidden)
  assert.ok(new Set(cases.map(c => c[0])).size >= 60)
  for (const [,id] of cases) if (id) assert.ok(visible.some(n => n.tid === id), id)
  for (const profile of profiles.length ? profiles : ['compact']) {
    const times = [], rows = [], cold = []
    const queryOne = q => cmdSearch(nodes,q,{...opts,profile})
    for (const [q] of cases.slice(0,8)) queryOne(q)
    for (let pass=0; pass<3; pass++) for (const [q,id] of cases) {
      const start = performance.now()
      const {result,text} = queryOne(q)
      times.push(performance.now()-start)
      if (pass) continue
      const hits = result.hits
      const rank = hits.findIndex(h => h.ref === id || h.ref.startsWith(id+':'))+1
      const sizes = hits.slice(0,3).map(h=>cmdRead(nodes,h.ref,{...opts,auto:true}).text.length)
      const read = sizes[0] || 0
      const untilTarget = sizes.slice(0,rank || 3).reduce((a,b)=>a+b,text.length)
      rows.push({q,id,rank,refs:hits.map(h=>h.ref),first:hits[0]?.ref,search:text.length,read,untilTarget})
    }
    // Repeat with new nodes so the weak field cache cannot carry over.
    if (process.env.COLD) for (const [q] of cases) {
      const start = performance.now()
      const fresh = parse_library(libRoot)
      const r = cmdSearch(fresh,q,{libRoot,profile,defs:collectDefs(fresh).defs})
      cold.push(performance.now()-start)
      assert.equal(r.text,queryOne(q).text)
    }
    cold.sort((a,b)=>a-b)
    times.sort((a,b)=>a-b)
    const pos = rows.filter(r=>r.id)
    const score = list=>[list.length,list.filter(r=>r.rank===1).length,list.filter(r=>r.rank>0&&r.rank<=3).length]
    const summary = {profile,untilTarget:rows.reduce((s,r)=>s+r.untilTarget,0),top:score(pos),mrr3:pos.reduce((s,r)=>s+(r.rank ? 1/r.rank : 0),0)/pos.length,
      cold50:cold[Math.floor(cold.length*.5)],cold95:cold[Math.floor(cold.length*.95)],holdout:score(pos.filter((_,i)=>i%4===3)),
      empty:rows.filter(r=>!r.id&&!r.first).length,search:rows.reduce((s,r)=>s+r.search,0),
      read:rows.reduce((s,r)=>s+r.read,0),p50:times[Math.floor(times.length*.5)],p95:times[Math.floor(times.length*.95)]}
    console.log(JSON.stringify(process.env.DETAIL ? {summary,rows} : summary))
    if (process.env.SHOW_MISSES) console.table(pos.filter(r=>!r.rank))
  }
}
