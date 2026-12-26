// Run with node test/reading-cost.mjs <about-node-memory/.nodekb>.
// Measure the actual first response, including formatting and continuation hints.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

if (!process.argv[2]) {
  console.log("Usage: node test/reading-cost.mjs <about-node-memory/.nodekb>")
} else {
  await measure(path.resolve(process.argv[2]))
}

async function measure(kb) {
  const cases = [
    [
      "读操作会自动快照吗",
      "doc:03-semantics:7"
    ],
    [
      "如何恢复归档的节点",
      "doc:03-semantics:8"
    ],
    [
      "写入时如何防止静默损坏",
      "doc:03-semantics:5"
    ],
    [
      "工作区与库定位",
      "doc:03-semantics:6"
    ],
    [
      "TID 怎么判定",
      "doc:03-semantics:4"
    ],
    [
      "DSH 打包用什么缓存",
      "doc:04-release:1"
    ],
    [
      "nodekb 在 Node 18 真机复验",
      "todo:001-pending:22"
    ],
    [
      "电路板视图悬停为什么卡顿",
      "doc:05-performance:5"
    ],
    [
      "kb_rename 属性清单",
      "lessons:006-rename-attr-list"
    ],
    [
      "Python 迁移后还需要对拍吗",
      "doc:07-js-migration:1"
    ],
    [
      "1.7.0 发布结果",
      "doc:04-release:7"
    ],
    [
      "long-section 阈值",
      "doc:03-semantics:12"
    ]
  ]
  let invoke
  if (fs.existsSync(new URL('../lib/mcp_server.js', import.meta.url))) {
    const { callTool } = await import('../lib/mcp_server.js')
    invoke = (name, args) => {
      const r = callTool({ name, arguments: { kb, ...args } })
      assert.ok(!r.isError, r.content[0].text)
      return r.content[0].text
    }
  } else {
    const { buildTools } = await import('../lib/host/tools.js')
    const tools = {}
    buildTools({ tools: { register(t) { tools[t.name] = t } } }, {})
    invoke = async (name, args) => {
      const r = await tools[name].execute({ kb, ...args }, {})
      return args.format === 'json' ? JSON.stringify(r) : r.text
    }
  }

  for (const compact of [false, true]) {
    let search = 0, read = 0, top3 = 0, additional = 0
    for (const [query, expected] of cases) {
      const args = compact ? { query, profile: 'compact' } : { query }
      const text = await invoke('kb_search', args)
      const { hits } = JSON.parse(await invoke('kb_search', { ...args, format: 'json' }))
      assert.ok(hits.length, query)
      if (hits.slice(0, 3).some(h => h.ref === expected)) top3++
      const request = compact ? { target: hits[0].ref, mode: 'auto' } : { target: hits[0].tid }
      let body = await invoke('kb_read', request)
      search += text.length
      read += body.length
      console.log(query, hits[0].ref, text.length, body.length)
      const seen = new Set()
      while (compact) {
        const cursor = body.match(/（保持参数续读 cursor=([a-f0-9]+\.\d+)）/)?.[1]
        if (!cursor) break
        assert.ok(!seen.has(cursor))
        seen.add(cursor)
        body = await invoke('kb_read', { ...request, cursor })
        additional += body.length
      }
    }
    console.log({ compact, search, read, total: search + read, additional, top3, cases: cases.length })
  }
}
