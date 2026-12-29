import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse_library } from '../lib/engine/mdlib.js'
import { writeInto } from '../lib/engine/write.js'
import { collectDefs } from '../lib/engine/defs.js'
import { computeAdvice } from '../lib/engine/advice.js'
import { toc_lines, subtreeChars } from '../lib/engine/render.js'
import { search } from '../lib/engine/search.js'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nodekb-reading-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const nodekb = path.join(root, '.nodekb')
  fs.mkdirSync(nodekb)
  return { nodekb, nodes: new Map() }
}

test('node spacing, fenced examples, line coordinates and mixed case', t => {
  const lib = fixture(t)
  const file = path.join(lib.nodekb, 'doc.md')
  const sample = '~~~\n<node name="demo">ok</node>\n~~~'
  const content = '# Title\n' + sample + '\n<node name="abc">NodeKB</node>'
  writeInto(lib, { target: 'doc.md', mode: 'create', content })
  const formatted = fs.readFileSync(file, 'utf8')
  assert.ok(formatted.includes(sample + '\n<node name="abc">\n\nNodeKB\n\n</node>'))
  writeInto(lib, { target: 'doc.md', mode: 'replace', content: formatted })
  assert.equal(fs.readFileSync(file, 'utf8'), formatted)
  lib.nodes = parse_library(lib.nodekb, [])
  assert.equal(lib.nodes.get('abc').content, 'NodeKB')
  const find = q => search(lib.nodes, q, { lines: true }).hits
  assert.deepEqual(find('NODEKB'), find('nodekb'))
  assert.equal(find('DeK').find(h => h.ref === 'abc').lines[0].line, 7)
  writeInto(lib, { target: 'abc', mode: 'node', content: '## Title\n- list' })
  assert.ok(fs.readFileSync(file, 'utf8').includes('>\n\n## Title\n- list\n\n</node>'))
})

test('expanded size counts repeated references and suppresses local definition', t => {
  const lib = fixture(t)
  const value = '文'.repeat(5100)
  const ref = '[[tscl="v"]]'
  const content = '# Doc\n<tscl id="v">' + value + '</tscl>\n<node name="abc">\n' + ref.repeat(2) + '\n</node>'
  writeInto(lib, { target: 'doc.md', mode: 'create', content })
  const nodes = parse_library(lib.nodekb, [])
  const { defs } = collectDefs(nodes)
  assert.match(toc_lines(nodes, 'abc')[0], /10200 字符（原文 24）/)
  assert.equal(subtreeChars(nodes, 'doc'), 10200)
  assert.ok(computeAdvice(nodes, defs, lib.nodekb).some(a => a.code === 'long-section' && a.message.includes('abc')))
})

test('extract-tscl threshold', () => {
  for (const size of [30, 31]) {
    const nodes = new Map(['a', 'b'].map(tid => [tid, { tid, kind: 'node', content: '字'.repeat(size) }]))
    assert.equal(computeAdvice(nodes, new Map()).some(a => a.code === 'extract-tscl'), size > 30)
  }
})

import { cmdRead, cmdSearch } from '../lib/engine/commands.js'

test('compact keeps rank, real refs, relative lines and pagination', t => {
  const { nodekb } = fixture(t)
  fs.writeFileSync(path.join(nodekb, 'a.md'), '# A\n' + '## Section\nneedle content\n'.repeat(6))
  const nodes = parse_library(nodekb)
  const opts = { profile: 'compact', libRoot: nodekb, lines: true }
  const compact = cmdSearch(nodes, 'needle', opts)
  const old = cmdSearch(nodes, 'needle')
  assert.deepEqual(old, cmdSearch(nodes, 'needle', { profile: 'legacy' }))
  const next = cmdSearch(nodes, 'needle', { ...opts, offset: 3 })
  assert.deepEqual([...compact.result.hits, ...next.result.hits].map(h => h.ref), old.result.hits.map(h => h.ref))
  assert.equal(compact.result.count, 3)
  assert.equal(next.result.has_more, false)
  assert.match(compact.text, /a:1 .*a.md.*正文第1行/s)
  assert.ok(!compact.text.includes(nodekb))
  assert.equal(cmdSearch(nodes, 'needle', { ...opts, snippet: 2 }).result.hits[0].snippet.length, 2)
})

test('auto navigation, projection cursor and stale cursor handling', t => {
  const { nodekb } = fixture(t)
  const body = '例😀'.repeat(600)
  fs.writeFileSync(path.join(nodekb, 'a.md'), '# A\n## Section\n' + body + '\n## More\n' + 'needle\n'.repeat(8))
  const nodes = parse_library(nodekb)
  const read = (target, opts) => cmdRead(nodes, target, { auto: true, libRoot: nodekb, ...opts })
  assert.equal(read('root').view, 'toc')
  assert.match(read('a').text,/a:1/)
  assert.equal(cmdRead(nodes, 'a').text.includes(body), true)
  assert.equal(read('a:2').text, 'needle\n'.repeat(8).trim())
  assert.ok(read('a', { find: 'needle' }).cursor)
  let cursor, joined = '', calls = 0
  do {
    const res = read('a:1', { maxlen: 101, cursor })
    assert.equal(res.code, 0)
    joined += res.text.split('\n（保持参数')[0]
    cursor = res.cursor
    assert.ok(++calls < 25)
  } while (cursor)
  assert.equal(joined, body)
  assert.equal(read('a:2', { cursor: read('a:1').cursor }).code, 2)
  const tail = read('a:2')
  assert.equal('cursor' in tail, false)
  assert.deepEqual(tail, JSON.parse(JSON.stringify(tail)))
})

import { loadRules } from '../lib/engine/rules.js'

test('ranked: identifier coverage, aliases, subtree, case and fresh visibility', t => {
  const { nodekb } = fixture(t)
  const file = path.join(nodekb,'rules.json')
  fs.writeFileSync(file, JSON.stringify({search:{aliases:{打包:['pack'],pack:['noise']}}}))
  fs.writeFileSync(path.join(nodekb,'guide.md'), '# Guide\n## Build\nnpm pack --cache local\n## Rule\nLong-Section 1.7.0\n## Private {hidden}\npack secret')
  fs.writeFileSync(path.join(nodekb,'other.md'), '# Other\n阈值 noise 1.7.1')
  const nodes = parse_library(nodekb)
  const query = (q,opts={}) => search(nodes,q,{profile:'ranked',libRoot:nodekb,...opts}).hits
  assert.equal(query('long-section 阈值')[0].ref,'guide:2')
  assert.equal(query('ＧＵＩＤＥ:２')[0].ref,'guide:2')
  assert.equal(query('1.7.0')[0].ref,'guide:2')
  assert.equal(query('打包',{lines:true})[0].lines[0].line,3)
  assert.equal(query('打包').length,1)
  assert.equal(query('打包',{includeHidden:true}).length,2)
  assert.equal(query('打包',{scope:'other'}).length,0)
  assert.equal(query('打包',{type:'lessons'}).length,0)
  assert.throws(()=>query('pack',{scope:'missing'}),/scope/)
  assert.deepEqual(query('PACK'),query('pack'))
  assert.equal(search(nodes,'打包',{libRoot:nodekb,profile:'compact'}).total,0)
  nodes.get('guide:1').content = 'replacement'
  assert.equal(query('打包').length,0)
  fs.writeFileSync(file, JSON.stringify({search:{aliases:{bad:42},roles:{doc:'bad'}}}))
  assert.equal(loadRules(nodekb).problems.length,2)
})

test('ranked: phrase, exact address, stable pagination, definition and snippet', t => {
  const {nodekb} = fixture(t)
  fs.writeFileSync(path.join(nodekb,'a.md'), '# Title\n## Cache\ncache background\nnpm pack --cache project\n## Copy\ncache copy\n## End\n<tscl id="fact:tag">cache</tscl>')
  const nodes = parse_library(nodekb)
  const opts = {profile:'ranked',defs:collectDefs(nodes).defs,libRoot:nodekb}
  const q = (s,extra) => search(nodes,s,{...opts,...extra})
  assert.equal(q('a:2').hits[0].ref,'a:2')
  assert.equal(q('fact:tag').hits[0].ref,'a:3')
  assert.equal(q('npm pack cache').hits[0].snippet,'npm pack --cache project')
  const page = q('cache',{limit:1})
  assert.ok(page.has_more)
  assert.deepEqual([...page.hits,...q('cache',{offset:1}).hits],q('cache').hits)
  assert.equal(q('unmatchedtoken').total,0)
})

import { readingAudit, readingText } from '../lib/engine/reading-audit.js'

test('reading audit: thresholds, file detail, ignores, cursor and hidden', t => {
  const {nodekb:root} = fixture(t)
  const write = (name,s)=>fs.writeFileSync(path.join(root,name),s)
  write('a.md','# A\n'+['a','b','c','d'].map(x=>'## '+x+'\n'+x.repeat(80)).join('\n'))
  write('b.md','# B\n'+'x'.repeat(70))
  write('c.md','# C\n'+'x'.repeat(60))
  write('rules.json',JSON.stringify({advice:{reading:{bodyChars:60}}}))
  const audit = opts=>readingAudit(parse_library(root),root,{profile:'reading',limit:1,...opts})
  const first = audit()
  assert.equal(first.totals['long-body'],5)
  assert.equal(first.items[0].more_nodes,2)
  assert.equal(audit({cursor:first.cursor}).items[0].tid,'b')
  assert.throws(()=>audit({scope:'missing'}))
  assert.throws(()=>audit({limit:0}))
  const detail = audit({scope:'a'})
  const detailLast = audit({scope:'a',cursor:detail.cursor})
  assert.equal(detailLast.items[0].nodes.length,2)
  assert.equal('cursor' in detailLast, false)
  assert.deepEqual(detailLast, JSON.parse(JSON.stringify(detailLast)))
  write('diag_ignore.json',JSON.stringify({advice:[{code:'^long-body$',tid:'^b$'}]}))
  assert.equal(audit().counts.ignored,1)
  assert.throws(()=>audit({cursor:first.cursor}))
  assert.match(readingText({reading:audit(),errors:[],warnings:[]}),/long-body/)
  fs.mkdirSync(path.join(root,'.hidden'))
  write('.hidden/d.md','# D\n'+'x'.repeat(80))
  assert.equal(audit({include_hidden:true}).files,audit().files+1)
})

test('reading audit tracks expansion and file exemptions', t => {
  const {nodekb:root} = fixture(t)
  fs.mkdirSync(path.join(root,'doc'))
  fs.writeFileSync(path.join(root,'doc/a.md'),'# A\n<tscl id="fact:x">'+'a'.repeat(1600)+'</tscl>\n## Body\n[[tscl="fact:x"]]')
  fs.writeFileSync(path.join(root,'rules.json'),JSON.stringify({advice:{reading:{fileChars:10},excludeDirs:{'long-file':['doc']}}}))
  const r=readingAudit(parse_library(root),root,{profile:'reading'})
  assert.equal(r.counts.ignored,1)
  assert.equal(r.items[0].nodes.find(n=>n.embeds).embeds[0].chars,1600)
})

import {writeDelta,deltaText} from '../lib/engine/reading-delta.js'

test('write delta opt-in, growth, shrinking and local replacement', t=>{
  const {nodekb}=fixture(t)
  const rules=path.join(nodekb,'rules.json')
  function write(mode,size){
    const nodes=parse_library(nodekb)
    const res=writeInto({nodekb,nodes},{target:'a.md',mode,content:'# A\n'+'字'.repeat(size)})
    const delta=writeDelta(nodekb,nodes,parse_library(nodekb),res)
    assert.deepEqual(writeDelta(nodekb,nodes,null,res),delta)
    return delta
  }
  assert.equal(write('create',1600),undefined)
  fs.writeFileSync(rules,JSON.stringify({advice:{reading:{onWrite:true}}}))
  assert.equal(write('replace',1500),undefined)
  assert.equal(write('replace',1501).items[0].before,1500)
  assert.equal(write('replace',1800),undefined)
  assert.equal(write('replace',2100).items[0].after,2100)
  assert.equal(write('replace',10),undefined)
  assert.match(deltaText(write('append',1600)),/long-body/)
  fs.writeFileSync(path.join(nodekb,'diag_ignore.json'),JSON.stringify({advice:[{tid:'^a$'}]}))
  assert.equal(write('append',1800),undefined)
})

test('definition delta handles indirect references, cap and source-only changes', t=>{
  const {nodekb}=fixture(t)
  const put=(file,s)=>fs.writeFileSync(path.join(nodekb,file),s)
  put('rules.json',JSON.stringify({advice:{reading:{onWrite:true}}}))
  put('a.md','# A\n<tscl id="fact:a">x</tscl>')
  put('b.md','# B\n<tscl id="fact:b">[[tscl="fact:a"]]</tscl>')
  put('c.md','# C\n[[tscl="fact:b"]] [[tscl="fact:b"]]')
  function change(size){
    const nodes=parse_library(nodekb)
    const res=writeInto({nodekb,nodes},{target:'fact:a',mode:'def',content:'w'.repeat(size)})
    return writeDelta(nodekb,nodes,parse_library(nodekb),res)
  }
  assert.equal(change(800).items[0].tid,'c')
  for(let i=0;i<20;i++)put('p'+i+'.md','# P\n[[tscl="fact:a"]]')
  assert.equal(change(1600).status,'partial')
})

test('file, subtree and entry delta plus node editing',t=>{
  const {nodekb}=fixture(t)
  fs.writeFileSync(path.join(nodekb,'rules.json'),JSON.stringify({advice:{reading:{onWrite:true}}}))
  const write=(target,mode,content)=>{
    const nodes=parse_library(nodekb)
    const res=writeInto({nodekb,nodes},{target,mode,content})
    return writeDelta(nodekb,nodes,parse_library(nodekb),res)
  }
  assert.equal(write('index/entry.md','create','# Entry\n## One\n'+'a'.repeat(900)).items[0].code,'long-entry')
  assert.equal(write('index:entry:1','node','a'.repeat(1750)).total,2)
  const d=write('doc/z.md','create','# Z\n'+[1,2,3,4,5].map(i=>'## '+i+'\n'+'a'.repeat(1100)).join('\n'))
  assert.deepEqual(d.items.map(x=>x.code).sort(),['long-file','long-subtree'])
})
