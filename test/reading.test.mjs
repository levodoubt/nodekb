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
