import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {planStructure,formatPlan} from '../lib/engine/plan.js'

function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'preview-g-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  fs.writeFileSync(path.join(root,'a.md'),'# Source\r\n## Alpha\r\n'+'字'.repeat(2600)+'\r\n## Beta\r\nB\r\n')
  fs.writeFileSync(path.join(root,'b.md'),'# Dest\n[[node="a:1"]]\n## Last\nZ\n')
  return root
}

test('reading preview follows moved section, reference rewrite and auto pages',t=>{
  const root=setup(t)
  const plan=[{op:'split',from:'a',nodes:['a:1'],to:'c.md',pointer:true}]
  const legacy=planStructure(root,plan)
  const {reading,...rest}=planStructure(root,plan,{reading:true})
  assert.deepEqual(rest,legacy)
  assert.equal(rest.status,'dry-run')
  assert.equal(rest.reference_rewrites.length,1)
  const x=reading.moved.find(n=>n.before.tid==='a:1')
  assert.equal(x.after.tid,'c:1')
  assert.equal(x.old_tid_reused,true)
  assert.deepEqual(x.after.backlinks,['b'])
  assert.equal(x.before.auto.pages,3)
  assert.equal(x.after.chars,2600)
  assert.equal(reading.before.max_body,reading.after.max_body)
  assert.equal(reading.files.find(f=>f.file==='c.md').before,null)
  assert.match(formatPlan({...rest,reading}),/最大正文未缩短/)
  assert.equal(fs.existsSync(path.join(root,'c.md')),false)
})

test('move keeps explicit id, deleted source stays separate, conflicts reject',t=>{
  const root=setup(t)
  fs.writeFileSync(path.join(root,'d.md'),'# D\n<node name="stable">text</node>\n')
  const move=planStructure(root,[{op:'move',node:'stable',to:'b'}],{reading:true})
  assert.equal(move.status,'dry-run')
  assert.equal(move.reading.moved[0].after.tid,'stable')
  const op={op:'split',from:'d',nodes:['stable'],to:'e.md'}
  const split=planStructure(root,[op],{reading:true})
  assert.equal(split.reading.files.find(f=>f.file==='d.md').after,null)
  assert.equal(fs.existsSync(path.join(root,'d.md')),true)
  const bad=planStructure(root,[{...op,to:'b.md'}],{reading:true})
  assert.equal(bad.status,'rejected')
  assert.equal(bad.reading,undefined)
})

test('final projection includes moved definition and changed inline consumers',t=>{
  const root=setup(t)
  fs.writeFileSync(path.join(root,'d.md'),'# D\n## Value\n<tscl id="fact:x">[[node="a:1"]]</tscl>\n')
  fs.writeFileSync(path.join(root,'e.md'),'# E\n[[tscl="fact:x"]]\n')
  const plan=[{op:'split',from:'a',nodes:['a:1'],to:'much-longer.md'},
    {op:'split',from:'d',nodes:['d:1'],to:'moved.md'}]
  const result=planStructure(root,plan,{reading:true})
  assert.equal(result.status,'dry-run')
  assert.equal(result.tscl_definitions.owner_changes.length,1)
  assert.ok(result.reference_rewrites.some(r=>r.file==='moved.md'))
  const consumer=result.reading.files.find(row=>row.file==='e.md')
  assert.ok(consumer.after.max_body>consumer.before.max_body)
  assert.equal(consumer.after.file_chars,consumer.before.file_chars)
})
