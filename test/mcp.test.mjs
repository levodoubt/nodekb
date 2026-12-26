/**
 * test/mcp.test.mjs —— MCP Server 的协议级验收。
 *
 * 全部用**真实子进程**（`spawn(node, ['run_mcp.mjs'])`）走 stdio：不 import server 直接调函数，
 * 因为「进程能否启动、stdout 是否被日志污染、stdin 关闭后能否退出」正是协议的一部分。
 * 每个用例建一个临时库（os.tmpdir()），跑完删掉。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import {
  FIXTURE,
  ENTRY,
  REPO_ROOT,
  McpSession,
  buildBareLibrary,
  buildFixture,
  makeTempDir,
  readText,
  rmrf,
  writeText,
} from '../testutil/mcp.mjs'

const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
const TOOLS_PY = JSON.parse(fs.readFileSync(new URL('./fixtures/mcp_tools.python.json', import.meta.url), 'utf8'))

const ALL_TOOLS = [
  'kb_list',
  'kb_read',
  'kb_search',
  'kb_diag',
  'kb_backlinks',
  'kb_rename',
  'kb_write',
  'kb_hide',
  'kb_init',
  'kb_register',
  'kb_vcs_status',
]

// 刻意分歧：定义写入/改名能力与已审阅的 VCS 快照描述；其余字段仍与 Python 清单逐字比对。
const DIFF_PATHS = {
  kb_search: ['description','inputSchema.properties.profile','inputSchema.properties.scope'],
  kb_read: [
    'inputSchema.properties.cursor','inputSchema.properties.mode.enum','inputSchema.properties.mode.description',
    'description',
    'inputSchema.properties.target.description',
    'inputSchema.properties.find.description',
  ],
  kb_diag: ['description','inputSchema.properties.profile','inputSchema.properties.scope','inputSchema.properties.limit','inputSchema.properties.cursor','inputSchema.properties.include_hidden'],
  kb_backlinks: ['description'],
  kb_hide: ['description'],
  kb_init: ['description'],
  kb_write: [
    'description',
    'inputSchema.properties.target.description',
    'inputSchema.properties.content.description',
    'inputSchema.properties.mode.enum',
    'inputSchema.properties.mode.description',
  ],
  kb_rename: [
    'description',
    'inputSchema.properties.target.description',
    'inputSchema.properties.new_name.description',
  ],
  kb_vcs_status: ['description'],
}

/** 删掉刻意分歧的字段，剩下的必须与 Python 清单逐字一致 */
function withoutIntendedDiff(tools) {
  const copy = structuredClone(tools)
  for (const tool of copy) {
    for (const dotted of DIFF_PATHS[tool.name] || []) {
      const parts = dotted.split('.')
      let owner = tool
      for (const key of parts.slice(0, -1)) owner = owner[key]
      delete owner[parts[parts.length - 1]]
    }
  }
  return copy
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function txt(resp) {
  return resp.result.content[0].text
}

function git(kb, ...args) {
  // stdio 显式给 pipe：execFileSync 默认会把子进程 stderr 转到父进程（临时库 autocrlf 警告会刷屏）
  return execFileSync('git', ['-C', kb, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function head(kb) {
  return git(kb, 'rev-parse', 'HEAD')
}

function headMsg(kb) {
  return git(kb, 'log', '-1', '--pretty=%s')
}

/** 给夹具库建一个确定的初始提交（引擎的 autosnap 自己带 author，这里用 -c 免依赖全局配置） */
function initGit(kb, msg = 'fixture init') {
  const g = (...a) =>
    execFileSync('git', ['-C', kb, '-c', 'user.name=nodekb-test', '-c', 'user.email=nodekb@test', ...a], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  g('init', '-q')
  g('add', '-A')
  g('commit', '-qm', msg)
  return g('rev-parse', 'HEAD')
}

async function open(t, cwd, defaultKb = null) {
  // 夹具测试默认由会话层显式补 kb（走「显式 kb」路径）；「省略 kb 落工作区默认库」由
  // 用例 17 用真实省略调用来覆盖（服务端按 schema/冻结决策解析 cwd/.nodekb）。
  const autoKb =
    defaultKb === null && fs.existsSync(path.join(cwd, '.nodekb')) ? path.join(cwd, '.nodekb') : defaultKb
  const s = await McpSession.start({ cwd, defaultKb: autoKb })
  t.after(async () => {
    if (!s.exitInfo) await s.close().catch(() => {})
    if (!s.exitInfo) await s.kill().catch(() => {})
    try {
      s.rl.close()
    } catch {
      /* 已关 */
    }
  })
  return s
}

function assertClean(s) {
  assert.deepEqual(s.violations, [], 'stdout 只允许 JSON-RPC 消息')
}

/** 正则转义（路径文案断言用） */
function esc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * format=json 调一次工具并解析结构化结果。
 * 回执契约：文本模式只给 content[0].text（结构化字段被丢弃），
 * JSON 模式把去掉 text 的 value 序列化进 content[0].text。
 */
async function data(s, method, args = {}) {
  const resp = await s.callTool(method, { ...args, format: 'json' })
  assert.equal(resp.result.isError, false, txt(resp))
  return JSON.parse(txt(resp))
}

/* ── 1. 协议层 ─────────────────────────────────────────────────────── */

test('1 协议：initialize / notifications / 未知方法与 ping / 脏输入 / 退出', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const s = await open(t, dir)

  const init = await s.request(
    'initialize',
    { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'nodekb-test', version: '0' } },
    { id: 1 }
  )
  assert.equal(init.jsonrpc, '2.0')
  assert.equal(init.id, 1)
  assert.deepEqual(init.result, {
    protocolVersion: '2025-03-26',
    capabilities: { tools: {} },
    serverInfo: { name: 'nodekb', version: PKG.version },
  })

  // 通知不回包：发完等一下，stdout 不该有任何东西
  s.notify('notifications/initialized')
  await sleep(120)
  assert.deepEqual(s.violations, [])

  // ping：Python 版没有这个方法 → -32601（与 Python 一致，不额外加协议能力）
  const ping = await s.request('ping', undefined, { id: 3 })
  assert.equal(ping.id, 3)
  assert.deepEqual(ping.error, { code: -32601, message: '未知方法: ping' })

  // 通知 + 紧接着 tools/list：id 必须对得上（中间没有多出来的初始化回包）
  const sentinel2 = await s.notifyThenPing('notifications/initialized')
  assert.ok(Array.isArray(sentinel2.result.tools))
  const sentinel3 = await s.notifyThenPing('notifications/cancelled', { requestId: 1 })
  assert.ok(Array.isArray(sentinel3.result.tools))

  // 未知方法 → -32601，且没有 result
  const unknown = await s.request('unknown/method', {}, { id: 9 })
  assert.equal(unknown.id, 9)
  assert.deepEqual(unknown.error, { code: -32601, message: '未知方法: unknown/method' })
  assert.equal('result' in unknown, false)

  // 非 JSON 行 / 空行 / 非对象 JSON：静默跳过，不影响后续请求
  s.writeRaw('this is not json')
  s.writeRaw('')
  s.writeRaw('{ broken json')
  s.writeRaw('[1,2,3]')
  s.writeRaw('null')
  await sleep(120)
  assert.deepEqual(s.violations, [])
  const list4 = await s.request('tools/list', undefined, { id: 4 })
  assert.equal(list4.result.tools.length, 11)

  // 缺 id 的请求：按通知处理，不回包
  s.writeRaw(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' }))
  await sleep(120)
  assert.deepEqual(s.violations, [])

  // id=0 是合法 id（不能当成通知）
  const zero = await s.request('tools/list', undefined, { id: 0 })
  assert.equal(zero.id, 0)

  const exit = await s.close()
  assert.deepEqual(exit, { code: 0, signal: null })
  assert.equal(s.stderr.trim(), '', '正常路径不应往 stderr 写东西')
  assertClean(s)
})

/* ── 2. tools/list ────────────────────────────────────────────────────── */

test('2 tools/list：11 个工具与 Python 清单逐字段一致（含 schema）', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const s = await open(t, dir)

  const resp = await s.request('tools/list', undefined, { id: 1 })
  const tools = resp.result.tools
  assert.equal(tools.length, 11)
  assert.deepEqual(tools.map((x) => x.name), ALL_TOOLS)
  // 与 Python `_tools()` 的导出逐字一致：name / description / inputSchema 全字段
  // 定义能力及已审阅的 VCS 描述存在显式差异，见 DIFF_PATHS。
  assert.deepEqual(withoutIntendedDiff(tools), withoutIntendedDiff(TOOLS_PY))

  const by = Object.fromEntries(tools.map((x) => [x.name, x]))
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.ok(tool.description && tool.description.length > 0, `${tool.name} 缺 description`)
  }

  // 三个代表工具深比对（required / enum / 类型 / 关键描述）
  assert.deepEqual(by.kb_read.inputSchema.required, ['target'])
  assert.deepEqual(by.kb_read.inputSchema.properties.mode.enum, ['subtree', 'node', 'toc', 'raw', 'auto'])
  assert.deepEqual(by.kb_read.inputSchema.properties.format.enum, ['text', 'json'])
  for (const k of ['maxlen', 'offset', 'limit', 'depth']) {
    assert.equal(by.kb_read.inputSchema.properties[k].type, 'integer', `kb_read.${k}`)
  }
  assert.equal(by.kb_read.inputSchema.properties.include_hidden.type, 'boolean')
  assert.equal(by.kb_read.description, '读知识库的一个节点。')

  assert.deepEqual(by.kb_write.inputSchema.required, ['target', 'content'])
  assert.deepEqual(by.kb_write.inputSchema.properties.mode.enum, ['append', 'replace', 'create', 'node', 'def'])
  assert.match(by.kb_write.description, /写库并立刻自检/)
  assert.doesNotMatch(by.kb_write.description, /mode=append/)
  assert.match(by.kb_write.inputSchema.properties.content.description, /def 模式下是定义体本身/)
  assert.match(by.kb_rename.description, /定义改名只改定义 id/)
  assert.match(by.kb_rename.inputSchema.properties.new_name.description, /完整新定义 ID/)
  assert.doesNotMatch(by.kb_rename.inputSchema.properties.new_name.description, /不 slugify/)
  assert.equal(by.kb_write.inputSchema.properties.allow_hidden.type, 'boolean')
  assert.doesNotMatch(by.kb_write.description, /四道静默损坏拦截/)

  assert.equal(by.kb_hide.inputSchema.required, undefined)
  assert.deepEqual(Object.keys(by.kb_hide.inputSchema.properties).sort(), ['kb', 'target', 'unhide'])
  assert.match(by.kb_hide.description, /归档/)

  await s.close()
  assertClean(s)
})

/* ── 3. kb_init / kb_list / kb_register ───────────────────────────────── */

test('3 kb_init / kb_list / kb_register：幂等、git、拒绝上级目录、注册表落点', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const s = await open(t, dir)

  // 没有库时的目录视图
  const list0 = await s.callTool('kb_list')
  assert.match(txt(list0), /^可用于 kb_\* 工具的 nodekb 库：/)

  // 默认 kb_init → 建 .nodekb + git init + 初始提交（结构化字段走 format=json）
  const kb = path.join(dir, '.nodekb')
  const initData = await data(s, 'kb_init')
  assert.equal(initData.nodekb, kb)
  assert.ok(initData.created.length > 0)
  assert.deepEqual(initData.skipped, [])
  for (const f of initData.created) assert.ok(fs.existsSync(path.join(kb, f)), `缺文件 ${f}`)

  // 文本回执（幂等：第二次不新建）
  const init = await s.callTool('kb_init')
  assert.equal(init.result.isError, false)
  assert.match(txt(init), new RegExp(`库目录: ${esc(kb)}`))
  assert.match(txt(init), /版本控制: /)
  assert.match(txt(init), /没有新建文件（骨架已存在）/)
  assert.ok(fs.existsSync(path.join(kb, 'README.md')))
  assert.ok(fs.existsSync(path.join(kb, '.git')))
  assert.equal(headMsg(kb), 'nodekb init')

  // 幂等：created 为空、skipped 有值、不报错
  const init2 = await data(s, 'kb_init')
  assert.deepEqual(init2.created, [])
  assert.ok(init2.skipped.length > 0)

  // 工作区默认库分支
  const list1 = await s.callTool('kb_list')
  assert.ok(txt(list1).includes(`- （工作区默认）  ${dir}`), txt(list1))
  assert.ok(Array.isArray((await data(s, 'kb_list')).libs))

  // 指向不存在的路径 → 库不存在文案
  const missing = await s.callTool('kb_read', { kb: path.join(dir, 'nope'), target: 'doc:00-overview' })
  assert.equal(missing.result.isError, true)
  assert.match(txt(missing), /库目录不存在/)

  // 已登记的库名
  await s.callTool('kb_list')

  // kb_init 的 dir 是库目录本身：传上级项目目录要拒绝
  const project = path.join(dir, 'some-project')
  writeText(path.join(project, 'README.md'), '# 项目\n')
  const badParent = await s.callTool('kb_init', { dir: project })
  assert.equal(badParent.result.isError, true)
  assert.match(txt(badParent), /kb_init 的 dir 是\*\*库目录本身\*\*/)
  assert.equal(fs.existsSync(path.join(project, '.nodekb')), false)

  // 目录名必须叫 .nodekb
  const badName = await s.callTool('kb_init', { dir: 'custom' })
  assert.equal(badName.result.isError, true)
  assert.match(txt(badName), /目录名应叫 \.nodekb/)

  // 多层路径 + parts 过滤
  const nestedInit = await data(s, 'kb_init', { dir: 'deep/.nodekb', parts: ['doc'] })
  assert.equal(nestedInit.nodekb, path.join(dir, 'deep', '.nodekb'))
  assert.ok(nestedInit.created.some((f) => f.startsWith('doc/')))
  assert.equal(nestedInit.created.some((f) => f.startsWith('lessons/')), false)

  // kb_register：把另一个已存在的库登记进 cwd/kb_registry.json
  const other = path.join(dir, 'other')
  const otherInit = await data(s, 'kb_init', { dir: path.join(other, '.nodekb') })
  assert.equal(otherInit.nodekb, path.join(other, '.nodekb'))
  const reg = await s.callTool('kb_register', { dir: other, name: 'other-lib' })
  assert.equal(reg.result.isError, false)
  assert.match(txt(reg), /已登记: other-lib → /)
  const regData = await data(s, 'kb_register', { dir: other, name: 'other-lib' })
  assert.equal(regData.file, path.join(dir, 'kb_registry.json'))
  assert.ok(fs.existsSync(regData.file))
  const regJson = JSON.parse(fs.readFileSync(regData.file, 'utf8'))
  assert.equal(regJson.libraries['other-lib'].path, other)

  // 登记后可直接按名字用
  const list2 = await s.callTool('kb_list')
  assert.ok(txt(list2).includes(`- other-lib  ${other}  （项目注册表）`), txt(list2))
  const byName = await s.callTool('kb_read', { kb: 'other-lib', target: '' })
  assert.equal(byName.result.isError, false)
  assert.ok(txt(byName).length > 0)

  // 错误路径
  const noDir = await s.callTool('kb_register', {})
  assert.equal(noDir.result.isError, true)
  assert.match(txt(noDir), /dir 不能为空/)
  const noKb = await s.callTool('kb_register', { dir: path.join(dir, 'ghost-project') })
  assert.equal(noKb.result.isError, true)
  assert.match(txt(noKb), /下没有 \.nodekb\//)
  const passedLibItself = await s.callTool('kb_register', { dir: path.join(other, '.nodekb') })
  assert.equal(passedLibItself.result.isError, true)

  await s.close()
  assertClean(s)
})

/* ── 4. kb_list dead 分支 ─────────────────────────────────────────────── */

test('4 kb_list：登记指向不存在路径时隐藏并提示', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  writeText(
    path.join(dir, 'kb_registry.json'),
    JSON.stringify({ libraries: { ghost: { path: path.join(dir, 'ghost') } } }, null, 2)
  )
  const s = await open(t, dir)
  const list = await s.callTool('kb_list')
  const body = txt(list)
  assert.match(body, /另有 \d+ 条登记指向不存在的路径，已隐藏：/)
  assert.ok(body.includes('ghost'), body)
  const ghost = (await data(s, 'kb_list')).libs.find((r) => r.name === 'ghost')
  assert.ok(ghost, '死链登记也要出现在 libs 里（exists=false）')
  assert.equal(ghost.exists, false)
  // format=json 时不带 text 字段
  const asJson = await s.callTool('kb_list', { format: 'json' })
  const parsed = JSON.parse(txt(asJson))
  assert.equal('text' in parsed, false)
  assert.ok(Array.isArray(parsed.libs))
  await s.close()
  assertClean(s)
})

/* ── 5. kb_read：四种 mode / 窗口 / find / maxlen / 定义 / 中文 / CRLF ── */

test('5 kb_read：subtree / node / toc / raw、窗口、find、maxlen、tscl、中文、CRLF', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  // subtree：整支投影，[[tscl]] 展开、[[node]] 展开
  const sub = await s.callTool('kb_read', { target: 'doc:01-build' })
  assert.equal(sub.result.isError, false)
  const subData = await data(s, 'kb_read', { target: 'doc:01-build' })
  assert.equal(subData.kb, kb)
  assert.equal(subData.mode, 'subtree')
  assert.equal(subData.target, 'doc:01-build')
  assert.equal(subData.code, 0)
  assert.equal(subData.tid, 'doc:01-build')
  const subText = txt(sub)
  assert.ok(subText.includes('# 构建'))
  assert.ok(subText.includes('data/kv'), '[[tscl]] 应该展开成定义值')
  assert.ok(subText.includes('ABI 固定为 3。'))
  assert.ok(subText.includes('## 第一节'))
  assert.equal(subData.chars, [...subText].length)

  // node：本节点正文（文件节点）—— 带 ## 子节时给反直觉提示
  const nodeOnly = await s.callTool('kb_read', { target: 'doc:01-build', mode: 'node' })
  const nodeText = txt(nodeOnly)
  // node 模式回的是渲染后的正文：定义内联、嵌套 <node> 不在正文里（与 Python 一致）
  assert.ok(nodeText.includes('引用定义：data/kv'), nodeText)
  assert.match(nodeText, /本节点含 \d+ 个子节/)
  assert.ok(!nodeText.includes('## 第一节'), 'node 模式只回本节点正文，不含子节')

  // node 窗口：offset/limit → 双坐标头
  const win = await s.callTool('kb_read', { target: 'doc:01-build', mode: 'node', offset: 2, limit: 2 })
  const winText = txt(win)
  assert.match(winText, /^\[.+#L\d+-L\d+ · 本节点第 2–3 行 \/ 共 \d+ 行\]/)
  assert.ok(winText.includes('展开定义：data/kv'))

  // toc：默认两层；depth=0 只列本节点；depth=3 展开到子节
  const toc = await s.callTool('kb_read', { target: 'doc', mode: 'toc' })
  const tocText = txt(toc)
  assert.match(tocText, /^- doc · /)
  assert.ok(tocText.includes('doc:01-build · 构建'))
  const toc1 = await s.callTool('kb_read', { target: 'doc', mode: 'toc', depth: 1 })
  assert.match(txt(toc1), /个子节未展开/)
  const toc0 = await s.callTool('kb_read', { target: 'doc', mode: 'toc', depth: 0 })
  assert.ok(!txt(toc0).includes('doc:01-build'), 'depth=0 只列目标节点本身')
  const toc3 = await s.callTool('kb_read', { target: 'doc:01-build', mode: 'toc', depth: 3 })
  assert.ok(txt(toc3).includes('第一节'), txt(toc3))

  // raw：元信息 + 原文（JSON）
  const raw = await s.callTool('kb_read', { target: 'doc:01-build', mode: 'raw' })
  const rawObj = JSON.parse(txt(raw))
  assert.equal(rawObj.tid, 'doc:01-build')
  assert.equal(rawObj.type, 'doc')
  assert.equal(rawObj.parent_tid, 'doc')
  for (const k of ['tid', 'type', 'title', 'parent_tid', 'sort', 'source', 'content']) {
    assert.ok(k in rawObj, `raw 缺字段 ${k}`)
  }

  // format=json：结构里没有 text
  const asJson = await s.callTool('kb_read', { target: 'doc:01-build', format: 'json' })
  const jsonObj = JSON.parse(txt(asJson))
  assert.equal(jsonObj.tid, 'doc:01-build')
  assert.equal(jsonObj.mode, 'subtree')
  assert.equal('text' in jsonObj, false)
  assert.ok(jsonObj.chars > 0)

  // find：命中
  const find = await s.callTool('kb_read', { target: 'doc:01-build', find: 'ABI' })
  const findText = txt(find)
  assert.match(findText, /找到 1 处（本支，最多列 20 处）/)
  assert.ok(findText.includes('ABI 固定为 3。'))
  const findData = await data(s, 'kb_read', { target: 'doc:01-build', find: 'ABI' })
  assert.equal(findData.find, 'ABI')
  assert.equal(findData.hits, 1)
  assert.equal(findData.loose, false)

  // find：整串没中 → 词退让（loose）
  const loose = await s.callTool('kb_read', { target: 'doc:04-find', find: 'Fresnel coefficient' })
  assert.equal(loose.result.isError, false)
  assert.equal((await data(s, 'kb_read', { target: 'doc:04-find', find: 'Fresnel coefficient' })).loose, true)
  assert.match(txt(loose), /整串没中，改成「每个词都要出现」的退让匹配：Fresnel \+ coefficient/)
  assert.ok(txt(loose).includes('Fresnel reflection coefficient 为一。'))

  // find：未命中 → isError，原文案
  const miss = await s.callTool('kb_read', { target: 'doc:04-find', mode: 'node', find: 'zzz' })
  assert.equal(miss.result.isError, true)
  assert.equal(txt(miss), '未命中: zzz（本节点）')

  // maxlen：按字符截窗 + 续读坐标（maxlen 只是窗口上限，未切到行中间时不出现「已按 maxlen 截断」）
  const clipped = await s.callTool('kb_read', { target: 'doc:01-build', maxlen: 12 })
  const clipText = txt(clipped)
  assert.match(clipText, /^\[整支第 1–\d+ 行 \/ 共 \d+ 行\]/)
  assert.match(clipText, /（后面还有 \d+ 行，继续用 offset=\d+（maxlen=12））/)
  assert.ok(clipText.length < 240)

  // subtree 行窗
  const winSub = await s.callTool('kb_read', { target: 'doc:01-build', offset: 2, limit: 3 })
  assert.match(txt(winSub), /^\[整支第 2–4 行 \/ 共 \d+ 行\]/)
  assert.ok(txt(winSub).includes('继续用 offset=5'))

  // tscl 定义：名字直接读 / 带 tscl: 前缀
  const def = await s.callTool('kb_read', { target: 'kvpath' })
  assert.equal(def.result.isError, false)
  assert.equal((await data(s, 'kb_read', { target: 'kvpath' })).def, 'kvpath')
  assert.ok(txt(def).includes('data/kv'))
  // `tscl:` 前缀只在 kb_backlinks 里认；kb_read 的定义查找是精确 id（与 Python 一致）
  const def2 = await s.callTool('kb_read', { target: 'tscl:kvpath' })
  assert.equal(def2.result.isError, true)
  assert.match(txt(def2), /^未找到节点: tscl:kvpath/)

  // 中文路径（文件夹 + 文件 TID）、UTF-8 往返
  const cn = await s.callTool('kb_read', { target: 'doc:中文-目录:中文文件' })
  assert.equal(cn.result.isError, false)
  assert.ok(txt(cn).includes('中文标题'))
  assert.ok(txt(cn).includes('中文正文内容。'))

  // CRLF 文件：内容按 LF 读出，不带 \r
  const crlf = await s.callTool('kb_read', { target: 'lessons:001-crlf' })
  assert.equal(crlf.result.isError, false)
  assert.ok(txt(crlf).includes('第一行'))
  assert.equal(txt(crlf).includes('\r'), false)

  await s.close()
  assertClean(s)
})

/* ── 6. kb_read：前缀 / 歧义 / 归档 ──────────────────────────────────── */

test('6 kb_read：唯一前缀、歧义候选、未找到、归档节点与 include_hidden', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  // 唯一前缀（doc:01 → doc:01-build）；回执里的 tid 是 target 原文（引擎 subtree 结果不带 tid，
  // Python 的 MCP 层同样用 target 兜底），文本能读出「# 构建」即证明已解析
  const prefix = await s.callTool('kb_read', { target: 'doc:01' })
  assert.equal(prefix.result.isError, false)
  assert.equal((await data(s, 'kb_read', { target: 'doc:01' })).tid, 'doc:01')
  assert.ok(txt(prefix).includes('# 构建'))

  // 歧义：doc:0 命中多个 → 未找到 + 候选
  const amb = await s.callTool('kb_read', { target: 'doc:0' })
  assert.equal(amb.result.isError, true)
  assert.match(txt(amb), /^未找到节点: doc:0；候选: /)
  assert.ok(txt(amb).includes('doc:00-overview'))

  // 完全未找到
  const nope = await s.callTool('kb_read', { target: 'nope' })
  assert.equal(nope.result.isError, true)
  assert.match(txt(nope), /未找到节点: nope/)

  // 归档：默认不出现在整支里，include_hidden 才展开；按 TID 始终可直读
  const hidden = await s.callTool('kb_hide', { target: 'lessons/001-crlf.md' })
  assert.equal(hidden.result.isError, false)
  assert.match(txt(hidden), /已归档: lessons:001-crlf/)
  const rootDefault = await s.callTool('kb_read', { target: '' })
  assert.equal(txt(rootDefault).includes('CRLF 文件'), false, '归档节点默认不进整支')
  const rootHidden = await s.callTool('kb_read', { target: '', include_hidden: true })
  assert.ok(txt(rootHidden).includes('CRLF 文件'), 'include_hidden=true 要展开归档分支')

  const direct = await s.callTool('kb_read', { target: 'lessons:001-crlf' })
  assert.equal(direct.result.isError, false)
  assert.ok(txt(direct).includes('第一行'))
  assert.ok(txt(direct).includes('此节点标记为隐藏'))

  // toc 默认也不列归档节点
  const toc = await s.callTool('kb_read', { target: 'lessons', mode: 'toc' })
  assert.ok(!txt(toc).includes('001-crlf'), txt(toc))
  const tocHidden = await s.callTool('kb_read', { target: 'lessons', mode: 'toc', include_hidden: true })
  assert.ok(txt(tocHidden).includes('001-crlf'))

  await s.close()
  assertClean(s)
})

/* ── 7. kb_search ─────────────────────────────────────────────────────── */

test('7 kb_search：命中、类型过滤、分页、LIKE 兜底、隐藏开关', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const hit = await s.callTool('kb_search', { query: '构建' })
  assert.equal(hit.result.isError, false)
  const ranked = await data(s, 'kb_search', { query: '构建', profile: 'ranked', scope: 'doc:01-build' })
  assert.ok(ranked.hits.length && ranked.hits.every(h=>h.ref.startsWith('doc:01-build')))
  const compact = await data(s, 'kb_search', { query: '构建', profile: 'compact' })
  assert.ok(compact.hits.length > 0 && compact.hits.length <= 3)
  const auto = await data(s, 'kb_read', { target: compact.hits[0].ref, mode: 'auto' })
  assert.equal(auto.mode, 'auto')
  assert.ok(auto.view)
  const hitData = await data(s, 'kb_search', { query: '构建' })
  assert.ok(hitData.total >= 1)
  assert.ok(Array.isArray(hitData.hits))
  assert.ok(txt(hit).includes('doc:01-build'))
  assert.ok(txt(hit).includes('[doc] 构建'))

  // type 过滤：folder 节点没有正文 → 无匹配
  const byType = await s.callTool('kb_search', { query: '构建', type: 'folder' })
  assert.equal((await data(s, 'kb_search', { query: '构建', type: 'folder' })).total, 0)
  assert.equal(txt(byType), '无匹配: 构建')

  // 分页：limit=1 且还有更多 → 文案给下一页 offset
  const page = await s.callTool('kb_search', { query: '为', limit: 1 })
  const pageData = await data(s, 'kb_search', { query: '为', limit: 1 })
  assert.equal(pageData.count, 1)
  assert.ok(pageData.total > 1)
  assert.match(txt(page), /还有 \d+ 条，用 offset=1 继续翻/)

  // LIKE 子串兜底：2-gram 命中不了，但 tid 子串命中「文-目」
  const like = await s.callTool('kb_search', { query: '文-目' })
  assert.ok((await data(s, 'kb_search', { query: '文-目' })).total >= 1, txt(like))
  assert.ok(txt(like).includes('中文-目录'))

  // 行级命中
  const lines = await s.callTool('kb_search', { query: 'ABI', lines: true })
  const linesData = await data(s, 'kb_search', { query: 'ABI', lines: true })
  assert.ok(linesData.hits.length >= 1)
  assert.ok(Array.isArray(linesData.hits[0].lines))
  assert.match(txt(lines), /#L\d+/)

  // 隐藏：默认搜不到，include_hidden 才出现
  await s.callTool('kb_hide', { target: 'lessons/001-crlf.md' })
  const noHidden = await s.callTool('kb_search', { query: 'CRLF' })
  assert.equal((await data(s, 'kb_search', { query: 'CRLF' })).total, 0)
  const withHidden = await s.callTool('kb_search', { query: 'CRLF', include_hidden: true })
  assert.ok((await data(s, 'kb_search', { query: 'CRLF', include_hidden: true })).total >= 1)
  assert.ok(txt(withHidden).includes('lessons:001-crlf'))
  assert.ok(txt(withHidden).includes('（隐藏）'))

  await s.close()
  assertClean(s)
})

/* ── 8. kb_diag ───────────────────────────────────────────────────────── */

test('8 kb_diag：ok / warning / error 三档、strict、format=json', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildBareLibrary(dir)
  const s = await open(t, dir)

  const ok = await s.callTool('kb_diag')
  assert.equal(ok.result.isError, false)
  // 文本回执本身就是 report 的 JSON
  const okObj = JSON.parse(txt(ok))
  assert.equal(okObj.exit_code, 0)
  assert.equal(okObj.status, 'ok')
  assert.ok(okObj.node_count > 0)
  assert.equal((await data(s, 'kb_diag')).kb, kb)
  assert.match(txt(await s.callTool('kb_diag',{profile:'reading'})),/阅读成本/)
  assert.equal((await data(s,'kb_diag',{profile:'reading'})).reading.thresholds.bodyChars,1500)

  // 未被引用的定义 → warning（exit_code 仍 0）
  const warnFile = await s.callTool('kb_write', {
    target: 'doc/01-warn.md',
    mode: 'create',
    content: '# 警告\n\n<tscl id="unused">没被引用</tscl>\n',
  })
  assert.equal(warnFile.result.isError, false)
  const warnOnly = await s.callTool('kb_diag')
  assert.equal(warnOnly.result.isError, false)
  const warnObj = JSON.parse(txt(warnOnly))
  assert.equal(warnObj.exit_code, 0)
  assert.ok(warnObj.warnings.length >= 1)
  assert.ok(txt(warnOnly).includes('未被引用的定义'))

  // strict：warning 也当失败
  const strict = await s.callTool('kb_diag', { strict: true })
  assert.equal(strict.result.isError, true)
  assert.equal((await data(s, 'kb_diag', { strict: true })).exit_code, 2)

  // format=json 不抛异常，按 exit_code 给判断依据
  const strictJson = await s.callTool('kb_diag', { strict: true, format: 'json' })
  assert.equal(strictJson.result.isError, false)
  const strictObj = JSON.parse(txt(strictJson))
  assert.equal(strictObj.exit_code, 2)
  assert.ok(strictObj.warnings.length >= 1)

  // error 档：悬空引用
  await s.callTool('kb_write', { target: 'doc/02-bad.md', mode: 'create', content: '# 坏\n\n[[node="nope"]]\n' })
  const err = await s.callTool('kb_diag')
  assert.equal(err.result.isError, true)
  const errObj = JSON.parse(txt(err))
  assert.equal(errObj.exit_code, 2)
  assert.ok(errObj.errors.length >= 1)
  assert.match(JSON.stringify(errObj.errors), /悬空|引用/)
  const errJson = await s.callTool('kb_diag', { format: 'json' })
  assert.equal(errJson.result.isError, false)
  assert.equal(JSON.parse(txt(errJson)).exit_code, 2)

  await s.close()
  assertClean(s)
})

test('8b kb_diag：rules.json 的 advice.excludeDirs 与 layout.sentenceLine 经 MCP 生效', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildBareLibrary(dir)
  const sharedLine = '重复出现在很多文件里的同一句正文，长度超过三十个字符以验证重复提炼建议。'
  for (const folder of ['git-history', 'git-history-notes']) {
    for (let i = 0; i < 10; i++) {
      writeText(
        path.join(kb, folder, `g${i}.md`),
        `# ${folder} ${i}\n\n这是文件 ${i} 的一小段正文内容。\n${sharedLine}\n`
      )
    }
  }
  writeText(path.join(kb, 'doc', '01-wrapped.md'), '# 折行\n\n第一行还没写完\n第二行补完。\n')
  const s = await open(t, dir)

  const plain = await data(s, 'kb_diag')
  assert.ok(plain.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history'))
  assert.ok(!plain.warnings.some((w) => /sentenceLine|rules-sentence-line/.test(w)))

  writeText(
    path.join(kb, 'rules.json'),
    JSON.stringify({
      advice: { excludeDirs: { 'merge-fragments': ['git-history/'] } },
      layout: { sentenceLine: { doc: true } },
    })
  )
  const ruled = await data(s, 'kb_diag')
  assert.ok(!ruled.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history'))
  assert.ok(ruled.advice.some((a) => a.code === 'merge-fragments' && a.node === 'git-history-notes'))
  assert.ok(ruled.advice.some((a) => a.code === 'extract-tscl'))
  assert.ok(ruled.warnings.some((w) => /doc\/01-wrapped\.md 第 3 行/.test(w)))
  assert.equal(ruled.exit_code, 0)

  const strict = await s.callTool('kb_diag', { strict: true, format: 'json' })
  assert.equal(strict.result.isError, false)
  assert.equal(JSON.parse(txt(strict)).exit_code, 2)
  await s.close()
  assertClean(s)
})

/* ── 9. kb_backlinks ──────────────────────────────────────────────────── */

test('9 kb_backlinks：节点、tscl 定义、未找到（KeyError 单引号文案）', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const node = await s.callTool('kb_backlinks', { target: 'doc:02-nested' })
  assert.equal(node.result.isError, false)
  const nodeData = await data(s, 'kb_backlinks', { target: 'doc:02-nested' })
  assert.equal(nodeData.target, 'doc:02-nested')
  assert.equal(nodeData.kb, kb)
  assert.ok(nodeData.count >= 1)
  assert.ok(txt(node).includes('doc/01-build.md'))

  const def = await s.callTool('kb_backlinks', { target: 'kvpath' })
  assert.equal(def.result.isError, false)
  const defData = await data(s, 'kb_backlinks', { target: 'kvpath' })
  assert.equal(defData.kind, 'def')
  // 定义所在节点内部的展开不计入（Python refs_to_def 的 self 语义），todo/README.md 那处计入
  assert.equal(defData.count, 1, txt(def))
  assert.ok(txt(def).includes('todo/README.md'), txt(def))
  assert.equal((await data(s, 'kb_backlinks', { target: 'tscl:kvpath' })).kind, 'def')

  // 定义本身没被任何地方引用时 count=0
  const none = await s.callTool('kb_backlinks', { target: 'fact:abi' })
  assert.equal(none.result.isError, false)
  assert.equal((await data(s, 'kb_backlinks', { target: 'fact:abi' })).count, 0)

  const missing = await s.callTool('kb_backlinks', { target: 'nope' })
  assert.equal(missing.result.isError, true)
  assert.equal(txt(missing), "错误: '未找到节点或定义: nope'")

  await s.close()
  assertClean(s)
})

/* ── 10. kb_write ─────────────────────────────────────────────────────── */

test('10 kb_write：四个 mode、五道拦截、回执与快照', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  const head0 = initGit(kb)
  const s = await open(t, dir)

  // create（新建文件）→ 成功 + autosnap + 库状态
  const created = await s.callTool('kb_write', {
    target: 'lessons/003-new.md',
    mode: 'create',
    content: '# 新文件\n\n正文。\n',
  })
  assert.equal(created.result.isError, false)
  const createdText = txt(created)
  assert.match(createdText, /^已写入 lessons\/003-new\.md（\d+ 字节，mode=create，新建文件）/)
  assert.match(createdText, /快照: autosnap: \d+ 处变更/)
  assert.match(createdText, /库状态: \d+ 节点，0 error \/ \d+ warning/)
  assert.equal(readText(path.join(kb, 'lessons/003-new.md')), '# 新文件\n\n正文。\n')
  const head1 = head(kb)
  assert.notEqual(head1, head0)
  assert.match(headMsg(kb), /^autosnap: \d+ 处变更$/)

  // append（文件已存在 → 追加，回执不带「新建文件」）
  const appended = await s.callTool('kb_write', { target: 'lessons/003-new.md', mode: 'append', content: '追加一行。\n' })
  assert.equal(appended.result.isError, false)
  assert.ok(!txt(appended).includes('，新建文件）'))
  const appendedBody = readText(path.join(kb, 'lessons/003-new.md'))
  assert.ok(appendedBody.includes('# 新文件'))
  assert.ok(appendedBody.includes('追加一行。'))

  // replace（整篇覆盖）
  const replaced = await s.callTool('kb_write', {
    target: 'lessons/003-new.md',
    mode: 'replace',
    content: '# 整篇\n\n替换后。\n',
  })
  assert.equal(replaced.result.isError, false)
  assert.equal(readText(path.join(kb, 'lessons/003-new.md')), '# 整篇\n\n替换后。\n')

  // append 到 CRLF 文件：原文件换行风格保留（不混排）
  const crlf = await s.callTool('kb_write', { target: 'lessons/001-crlf.md', mode: 'append', content: '第三行\n' })
  assert.equal(crlf.result.isError, false)
  const crlfRaw = fs.readFileSync(path.join(kb, 'lessons/001-crlf.md'), 'utf8')
  assert.ok(crlfRaw.includes('第三行'))
  assert.ok(crlfRaw.includes('\r\n'))
  assert.equal(/(?<!\r)\n/.test(crlfRaw), false, 'CRLF 文件里不该混进裸 LF')

  // node（就地改一个 <node> 块）
  const nodeWrite = await s.callTool('kb_write', { target: 'fact:abi', mode: 'node', content: 'ABI 固定为 4。' })
  assert.equal(nodeWrite.result.isError, false)
  assert.ok(txt(nodeWrite).includes('节点: fact:abi'))
  const buildBody = readText(path.join(kb, 'doc/01-build.md'))
  assert.ok(buildBody.includes('ABI 固定为 4。'))
  assert.ok(!buildBody.includes('ABI 固定为 3。'))

  /* 五道拦截 */
  const noTarget = await s.callTool('kb_write', {})
  assert.equal(noTarget.result.isError, true)
  assert.match(txt(noTarget), /target 必填/)

  const outside = await s.callTool('kb_write', { target: '../outside.md', content: 'x' })
  assert.equal(outside.result.isError, true)
  assert.match(txt(outside), /拒绝写库外路径/)

  const unbalanced = await s.callTool('kb_write', {
    target: 'doc/05-unbalanced.md',
    mode: 'create',
    content: '<node name="a:b">\n正文\n',
  })
  assert.equal(unbalanced.result.isError, true)
  assert.match(txt(unbalanced), /1 个 <node> 开标签、只有 0 个 <\/node>/)
  assert.equal(fs.existsSync(path.join(kb, 'doc/05-unbalanced.md')), false)

  const dupCreate = await s.callTool('kb_write', { target: 'doc/00-overview.md', mode: 'create', content: '# x\n' })
  assert.equal(dupCreate.result.isError, true)
  assert.match(txt(dupCreate), /已存在。要追加用 mode=append，要整篇覆盖用 mode=replace/)

  const tidAppend = await s.callTool('kb_write', { target: 'fact:abi', mode: 'append', content: 'x' })
  assert.equal(tidAppend.result.isError, true)
  assert.match(txt(tidAppend), /只能配 mode=node/)

  const pathNode = await s.callTool('kb_write', { target: 'doc/00-overview.md', mode: 'node', content: 'x' })
  assert.equal(pathNode.result.isError, true)
  assert.match(txt(pathNode), /是文件路径，请用 append \/ replace \/ create/)

  const unknownNode = await s.callTool('kb_write', { target: 'fact:nope', mode: 'node', content: 'x' })
  assert.equal(unknownNode.result.isError, true)
  assert.match(txt(unknownNode), /库里没有显式节点「fact:nope」/)

  // 归档节点默认拒绝写，allow_hidden=true 才放行
  const hidden = await s.callTool('kb_hide', { target: 'doc/02-nested.md' })
  assert.equal(hidden.result.isError, false)
  const hiddenWrite = await s.callTool('kb_write', { target: 'fact:kv', mode: 'node', content: 'kv 是动态的。' })
  assert.equal(hiddenWrite.result.isError, true)
  assert.match(txt(hiddenWrite), /归档（隐藏）节点/)
  assert.match(txt(hiddenWrite), /allow_hidden: true/)
  const allowed = await s.callTool('kb_write', {
    target: 'fact:kv',
    mode: 'node',
    content: 'kv 是动态的。',
    allow_hidden: true,
  })
  assert.equal(allowed.result.isError, false)
  assert.ok(txt(allowed).includes('已写入'))

  // format=json：写类工具的结构化字段（path/mode/snapshot/errors）
  const jw = await data(s, 'kb_write', { target: 'lessons/004-json.md', mode: 'create', content: '# JSON\n' })
  assert.equal(jw.path, 'lessons/004-json.md')
  assert.equal(jw.mode, 'create')
  assert.equal(jw.errors, 0)
  assert.match(jw.snapshot, /^autosnap: \d+ 处变更$/)

  await s.close()
  assertClean(s)
})

/* ── 11. 写后自检有 error → 不快照 ───────────────────────────────────── */

test('11 kb_write：写后 diag 有 error 时不快照（HEAD 不动）', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const headBefore = head(kb)
  const bad = await s.callTool('kb_write', {
    target: 'doc/05-bad.md',
    mode: 'create',
    content: '# 坏引用\n\n[[node="nope"]]\n',
  })
  assert.equal(bad.result.isError, false, '写本身是成功的')
  const body = txt(bad)
  assert.ok(fs.existsSync(path.join(kb, 'doc/05-bad.md')))
  assert.match(body, /未快照：写后自检有 error，修好后的下一次写入会一并快照/)
  assert.match(body, /需要修:/)
  assert.match(body, /  ✗ /)
  // 结构化字段：errors 是条数（number）、snapshot 空（换一个仍未修的路径，避免重复写）
  const bad2 = await data(s, 'kb_write', { target: 'doc/06-bad2.md', mode: 'create', content: '# 坏2\n\n[[node="nope2"]]\n' })
  assert.ok(bad2.errors >= 1)
  assert.ok(typeof bad2.errors === 'number')
  assert.equal(bad2.snapshot, '')
  assert.equal(head(kb), headBefore, '写后 diag 有 error 时不能前进 HEAD')

  await s.close()
  assertClean(s)
})

/* ── 12. kb_rename ────────────────────────────────────────────────────── */

test('12 kb_rename：成功、大小写、撞名、属性/引用重写、dry_run', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  // 成功：改文件名 + TID，引用跟着改
  const rename = await s.callTool('kb_rename', { target: 'doc/01-build.md', new_name: '01-building.md' })
  assert.equal(rename.result.isError, false)
  assert.match(txt(rename), /已重命名「doc\/01-build\.md」→「doc\/01-building\.md」/)
  // 结构化报告（dry_run 复用同一路径不会动盘）
  const rd = await data(s, 'kb_rename', { target: 'doc/01-building.md', new_name: '01-b2.md', dry_run: true })
  assert.equal(rd.from, 'doc/01-building.md')
  assert.equal(rd.to, 'doc/01-b2.md')
  assert.equal(rd.tid, 'doc:01-building')
  assert.equal(rd.new_tid, 'doc:01-b2')
  assert.equal(rd.dry_run, true)
  assert.equal(rd.renamed, false)
  assert.ok(rd.rewritten.length >= 1, 'dry_run 也会报告将重写哪些文件')
  assert.match(txt(rename), /更新了 \d+ 处引用/)
  assert.match(txt(rename), /快照: autosnap: \d+ 处变更/)
  assert.match(headMsg(kb), /^autosnap: \d+ 处变更$/)
  assert.ok(fs.existsSync(path.join(kb, 'doc/01-building.md')))
  assert.ok(!fs.existsSync(path.join(kb, 'doc/01-build.md')))
  // [[node="doc:01-build"]] 被改写
  assert.ok(readText(path.join(kb, 'doc/00-overview.md')).includes('doc:01-building'))
  // parent= 属性被改写
  assert.ok(readText(path.join(kb, 'doc/02-nested.md')).includes('parent="doc:01-building"'))

  // tid= / name= 属性也被改写。夹具在这里才建：它复刻 doc:04-find 的 TID，会被 diag 报冲突，
  // 放在首次 rename 的快照断言之后，避免干扰那一步的自检
  writeText(
    path.join(kb, 'doc/08-attrs.md'),
    '# 属性\n\n<node name="doc:04-find" tid="doc:04-find" parent="doc">\n占位。\n</node>\n'
  )
  const attrs = await s.callTool('kb_rename', { target: 'doc/04-find.md', new_name: '04-finder.md' })
  assert.equal(attrs.result.isError, false)
  const attrsBody = readText(path.join(kb, 'doc/08-attrs.md'))
  assert.ok(attrsBody.includes('name="doc:04-finder"'), attrsBody)
  assert.ok(attrsBody.includes('tid="doc:04-finder"'), attrsBody)
  assert.ok(!attrsBody.includes('doc:04-find"'))

  // 只改大小写：TID 不变
  const caseOnly = await s.callTool('kb_rename', { target: 'doc/00-overview.md', new_name: '00-Overview.md' })
  assert.equal(caseOnly.result.isError, false)
  assert.match(txt(caseOnly), /只改了大小写/)
  const caseData = await data(s, 'kb_rename', { target: 'doc/00-Overview.md', new_name: '00-overview.md', dry_run: true })
  assert.equal(caseData.case_only, true)
  assert.equal(caseData.tid, 'doc:00-overview')
  assert.ok(fs.readdirSync(path.join(kb, 'doc')).includes('00-Overview.md'))

  // 撞名：目标文件已存在 → 拒绝
  const collide = await s.callTool('kb_rename', { target: 'doc/01-building.md', new_name: '00-Overview.md' })
  assert.equal(collide.result.isError, true)
  assert.match(txt(collide), /目标已存在: doc\/00-Overview\.md/)

  // dry_run：只报告，不动盘、不写快照
  const headBefore = head(kb)
  const dry = await s.callTool('kb_rename', { target: 'doc/01-building.md', new_name: '01-y.md', dry_run: true })
  assert.equal(dry.result.isError, false)
  assert.match(txt(dry), /（演练，未落盘）已重命名「doc\/01-building\.md」→「doc\/01-y\.md」/)
  const dryData = await data(s, 'kb_rename', { target: 'doc/01-building.md', new_name: '01-y.md', dry_run: true })
  assert.equal(dryData.dry_run, true)
  assert.equal(dryData.renamed, false)
  assert.ok(fs.existsSync(path.join(kb, 'doc/01-building.md')))
  assert.equal(head(kb), headBefore)

  // 缺参数
  const noName = await s.callTool('kb_rename', { target: 'doc/01-building.md' })
  assert.equal(noName.result.isError, true)
  assert.match(txt(noName), /new_name 不能为空/)
  const noTarget = await s.callTool('kb_rename', { new_name: 'x.md' })
  assert.equal(noTarget.result.isError, true)
  assert.match(txt(noTarget), /target 不能为空/)

  await s.close()
  assertClean(s)
})

/* ── 13. kb_hide ──────────────────────────────────────────────────────── */

test('13 kb_hide：归档/恢复、oversize、未编号段改名、参数互斥', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  // 归档文件（整份搬进 .hidden/）——JSON 模式拿结构化字段
  const hideData = await data(s, 'kb_hide', { target: 'doc:00-overview' })
  assert.equal(hideData.hidden, true)
  assert.equal(hideData.tid, 'doc:00-overview')
  assert.equal(hideData.path, 'doc/.hidden/00-overview.md')
  assert.ok(fs.existsSync(path.join(kb, 'doc/.hidden/00-overview.md')))
  assert.ok(!fs.existsSync(path.join(kb, 'doc/00-overview.md')))

  // 文本回执（另一份，验证文案与 autosnap）
  const hide = await s.callTool('kb_hide', { target: 'doc/02-nested.md' })
  assert.equal(hide.result.isError, false)
  assert.match(txt(hide), /已归档: doc:02-nested（doc\/\.hidden\/02-nested\.md，file）/)
  assert.match(txt(hide), /移动: doc\/02-nested\.md → doc\/\.hidden\/02-nested\.md/)
  assert.match(txt(hide), /快照: autosnap: \d+ 处变更/)
  assert.match(headMsg(kb), /^autosnap: \d+ 处变更$/)

  // 恢复（同 TID）
  const unhide = await s.callTool('kb_hide', { unhide: 'doc:00-overview' })
  assert.equal(unhide.result.isError, false)
  assert.match(txt(unhide), /已恢复: doc:00-overview/)
  assert.equal(readText(path.join(kb, 'doc/00-overview.md')), FIXTURE.overview)

  // 未编号段：归档时改名成 archived-N（位置序号会漂移）
  const section = await s.callTool('kb_hide', { target: 'lessons:002-unnumbered:1' })
  assert.equal(section.result.isError, false, txt(section))
  assert.match(txt(section), /已归档: lessons:002-unnumbered:archived-1/)
  assert.match(txt(section), /TID 已改: lessons:002-unnumbered:1 → lessons:002-unnumbered:archived-1/)
  assert.match(txt(section), /段标题没有编号/)
  assert.ok(fs.existsSync(path.join(kb, 'lessons/.hidden/.archive.json')))
  const restored = await s.callTool('kb_hide', { unhide: 'lessons:002-unnumbered:archived-1' })
  assert.equal(restored.result.isError, false)
  assert.match(txt(restored), /已恢复: lessons:002-unnumbered:archived-1/)

  // oversize：单条正文 > 12288 字节 → 单独成文并提示
  const big = '# 大段\n\n## 超长\n\n' + 'x'.repeat(13000) + '\n'
  const bigWrite = await s.callTool('kb_write', { target: 'doc/09-big.md', mode: 'create', content: big })
  assert.equal(bigWrite.result.isError, false)
  const oversized = await s.callTool('kb_hide', { target: 'doc:09-big:1' })
  assert.equal(oversized.result.isError, false, txt(oversized))
  assert.match(txt(oversized), /超出上限: 这条正文本身 \d+ 字节 > 该目录上限 12288 字节/)
  assert.match(txt(oversized), /kb_diag 会对这份归档文档报体积 warning/)
  const archivedDoc = (txt(oversized).match(/归档文档: ([^（\s]+)/) || [])[1]
  assert.ok(archivedDoc, txt(oversized))
  assert.ok(fs.existsSync(path.join(kb, archivedDoc)))

  // 参数互斥 / 全缺
  const both = await s.callTool('kb_hide', { target: 'doc:00-overview', unhide: 'doc:00-overview' })
  assert.equal(both.result.isError, true)
  assert.match(txt(both), /target 与 unhide 只能给一个/)
  const neither = await s.callTool('kb_hide', {})
  assert.equal(neither.result.isError, true)
  assert.match(txt(neither), /没有参数：要归档传 target，要恢复传 unhide/)

  // 库根不能归档
  const root = await s.callTool('kb_hide', { target: 'root' })
  assert.equal(root.result.isError, true)
  assert.match(txt(root), /库根节点，不能归档/)

  await s.close()
  assertClean(s)
})

/* ── 14. kb_vcs_status ────────────────────────────────────────────────── */

test('14 kb_vcs_status：有仓库（history/dirty）、无仓库（未初始化文案）', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const st = await s.callTool('kb_vcs_status', { count: 1 })
  assert.equal(st.result.isError, false)
  const stData = await data(s, 'kb_vcs_status', { count: 1 })
  assert.equal(stData.kb, kb)
  assert.equal(stData.nodekb, kb)
  assert.equal(stData.history.length, 1)
  // history 元素是 "<短hash> <日期> <subject>"，不是纯 subject
  assert.match(stData.history[0], /fixture init$/)
  assert.match(txt(st), /^库（.+）/)
  assert.match(txt(st), /最近 1 条快照:/)
  assert.match(txt(st), /未提交改动: 无/)

  // 未提交改动
  writeText(path.join(kb, 'doc/10-dirty.md'), '# 脏\n')
  const dirty = await s.callTool('kb_vcs_status')
  assert.match(txt(dirty), /未提交改动: 1 个文件/)

  // 无 git 的库
  const bareDir = makeTempDir()
  t.after(() => rmrf(bareDir))
  buildBareLibrary(bareDir)
  const bare = await s.callTool('kb_vcs_status', { kb: path.join(bareDir, '.nodekb') })
  assert.equal(bare.result.isError, false)
  assert.match(txt(bare), /库未初始化 git/)
  assert.match(txt(bare), /读取与检索不受影响；要历史快照请 kb_init 重建骨架/)

  await s.close()
  assertClean(s)
})

/* ── 15. 错误路径 ─────────────────────────────────────────────────────── */

test('15 错误路径：未知工具、缺参数、库不存在、参数类型错', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  buildFixture(dir)
  const s = await open(t, dir)

  const unknown = await s.callTool('kb_nope', {})
  assert.equal(unknown.result.isError, true)
  assert.equal(txt(unknown), '未知工具: kb_nope')

  // arguments 缺失 / 不是对象
  const noArgs = await s.request('tools/call', { name: 'kb_list' }, { id: 1 })
  assert.equal(noArgs.result.content[0].text.startsWith('可用于 kb_*'), true)
  const weirdArgs = await s.request('tools/call', { name: 'kb_list', arguments: 'x' }, { id: 2 })
  assert.equal(weirdArgs.result.isError, false)
  const noName = await s.request('tools/call', {}, { id: 3 })
  assert.equal(txt(noName), '未知工具: None')

  // 缺必填：kb_write 没 content
  const noContent = await s.callTool('kb_write', { target: 'doc/00-overview.md' })
  assert.equal(noContent.result.isError, true)
  assert.match(txt(noContent), /content/)

  // 库不存在 / 未注册名
  const missing = await s.callTool('kb_read', { kb: path.join(dir, 'nowhere'), target: 'root' })
  assert.equal(missing.result.isError, true)
  assert.match(txt(missing), /库目录不存在/)
  const unregistered = await s.callTool('kb_read', { kb: 'no-such-lib', target: 'root' })
  assert.equal(unregistered.result.isError, true)
  assert.match(txt(unregistered), /未注册的库/)

  // 参数类型错：maxlen 不是整数 → 工具级错误，不是崩溃
  const badInt = await s.callTool('kb_read', { target: 'doc:00-overview', maxlen: 'abc' })
  assert.equal(badInt.result.isError, true)
  assert.match(txt(badInt), /错误: invalid literal for int/)

  // 工具级异常不污染协议：后续请求照常
  const after = await s.callTool('kb_read', { target: 'doc:00-overview' })
  assert.equal(after.result.isError, false)

  await s.close()
  assertClean(s)
})

/* ── 16. 读类工具不产生快照 ───────────────────────────────────────────── */

test('16 读类工具调用前后 HEAD 不变', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const before = head(kb)
  await s.callTool('kb_list')
  await s.callTool('kb_read', { target: 'doc:01-build' })
  await s.callTool('kb_read', { target: 'doc:01-build', mode: 'toc' })
  await s.callTool('kb_search', { query: '构建' })
  await s.callTool('kb_diag')
  await s.callTool('kb_backlinks', { target: 'doc:02-nested' })
  await s.callTool('kb_vcs_status')
  await s.callTool('kb_rename', { target: 'doc/01-build.md', new_name: '01-x.md', dry_run: true })
  await s.callTool('kb_read', { target: 'doc:01-build', format: 'json' })
  assert.equal(head(kb), before, '读类工具（含 dry_run）不能自动快照')

  await s.close()
  assertClean(s)
})

/* ── 17. 省略 kb 落工作区默认库；显式空值/0 仍与 Python 同报未指定库 ─────────── */

test('17 省略 kb 用工作区默认库（schema/冻结决策），空串与 0 报未指定库', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  // defaultKb=null 时 callTool 不注入 kb —— 这里测的就是真实「不传 kb」路径
  const s = await McpSession.start({ cwd: dir, defaultKb: null })
  t.after(async () => {
    if (!s.exitInfo) await s.close().catch(() => {})
    if (!s.exitInfo) await s.kill().catch(() => {})
    try {
      s.rl.close()
    } catch {
      /* 已关 */
    }
  })

  const omitted = await s.callTool('kb_read', { target: 'doc' })
  assert.equal(omitted.result.isError, false, txt(omitted))
  assert.match(txt(omitted), /概览/)

  const label = await s.callTool('kb_read', { kb: '（工作区默认）', target: 'doc' })
  assert.equal(label.result.isError, false, txt(label))

  for (const empty of ['', 0, false, null]) {
    const bad = await s.callTool('kb_read', { kb: empty, target: 'doc' })
    assert.equal(bad.result.isError, true, String(empty))
    assert.match(txt(bad), /未指定库/)
  }

  // 相对路径形态的 kb 在回执里原样回显（与 Python 回显入参解析结果的口径一致）
  const st = await s.callTool('kb_vcs_status', { kb: '.nodekb' })
  assert.equal(st.result.isError, false, txt(st))
  assert.match(txt(st), /库（\.nodekb）/)

  // depth 非整数 → 工具级错误（Python int() 文案），会话照常
  const badDepth = await s.callTool('kb_read', { target: 'doc', mode: 'toc', depth: 'abc' })
  assert.equal(badDepth.result.isError, true)
  assert.match(txt(badDepth), /invalid literal for int\(\) with base 10: 'abc'/)

  const ok = await s.callTool('kb_read', { target: 'doc:00-overview' })
  assert.equal(ok.result.isError, false, txt(ok))

  await s.close()
  assertClean(s)
})

/* ── 18. kb_write mode=def ────────────────────────────────────────────── */

test('18 kb_write mode=def：只换定义体，结构化回执带 kind/def/owner', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)

  const res = await s.callTool('kb_write', { target: 'kvpath', mode: 'def', content: 'data/kv-v2' })
  assert.equal(res.result.isError, false, txt(res))
  assert.match(txt(res), /已写入 doc\/01-build\.md（\d+ 字节，mode=def）/)
  assert.match(txt(res), /定义: <tscl id="kvpath">/)
  const body = readText(path.join(kb, 'doc/01-build.md'))
  assert.ok(body.includes('<tscl id="kvpath">data/kv-v2</tscl>'), body)
  assert.ok(body.includes('[[tscl="kvpath"]]'), '标签外的引用文字与其它行不动')
  assert.match(headMsg(kb), /^autosnap: \d+ 处变更$/)

  // format=json：结构化字段不能被包装层丢掉
  const d = await data(s, 'kb_write', { target: 'kvpath', mode: 'def', content: 'data/kv-v3' })
  assert.equal(d.kind, 'def')
  assert.equal(d.def, 'kvpath')
  assert.equal(d.owner, 'doc:01-build')
  assert.equal(d.mode, 'def')
  assert.equal(readText(path.join(kb, 'doc/01-build.md')).includes('data/kv-v3'), true)

  // 没有这个定义 → 工具级错误，会话照常
  const missing = await s.callTool('kb_write', { target: 'no:such', mode: 'def', content: 'x' })
  assert.equal(missing.result.isError, true)
  assert.match(txt(missing), /没有 <tscl id="no:such"> 这个定义/)

  await s.close()
  assertClean(s)
})

/* ── 19. kb_rename tscl: 定义改名 ─────────────────────────────────────── */

test('19 kb_rename tscl: 定义改名：精确改定义与引用，dry_run 不动盘', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)
  const buildBefore = readText(path.join(kb, 'doc/01-build.md'))
  const todoBefore = readText(path.join(kb, 'todo/README.md'))
  const headBefore = head(kb)

  // dry_run：报告 + 结构化字段，磁盘与 HEAD 都不动
  const dry = await s.callTool('kb_rename', { target: 'tscl:kvpath', new_name: 'kv:path2', dry_run: true })
  assert.equal(dry.result.isError, false, txt(dry))
  assert.match(txt(dry), /（演练，未落盘）已重命名定义 <tscl id="kvpath"> → <tscl id="kv:path2">/)
  const dryData = await data(s, 'kb_rename', { target: 'tscl:kvpath', new_name: 'kv:path2', dry_run: true })
  assert.equal(dryData.kind, 'def')
  assert.equal(dryData.from, 'kvpath')
  assert.equal(dryData.to, 'kv:path2')
  assert.equal(dryData.owner, 'doc:01-build')
  assert.equal(dryData.owner_path, 'doc/01-build.md')
  assert.equal(dryData.dry_run, true)
  assert.equal(dryData.renamed, false)
  assert.equal(readText(path.join(kb, 'doc/01-build.md')), buildBefore)
  assert.equal(readText(path.join(kb, 'todo/README.md')), todoBefore)
  assert.equal(head(kb), headBefore)

  // 实写：定义 id 与两处 [[tscl=…]] 一起改
  const res = await s.callTool('kb_rename', { target: 'tscl:kvpath', new_name: 'kv:path2' })
  assert.equal(res.result.isError, false, txt(res))
  assert.match(txt(res), /已重命名定义 <tscl id="kvpath"> → <tscl id="kv:path2">/)
  assert.match(txt(res), /定义在 doc\/01-build\.md（doc:01-build）/)
  const buildAfter = readText(path.join(kb, 'doc/01-build.md'))
  assert.ok(buildAfter.includes('<tscl id="kv:path2">data/kv</tscl>'), buildAfter)
  assert.ok(buildAfter.includes('[[tscl="kv:path2"]]'), buildAfter)
  assert.ok(!buildAfter.includes('kvpath'))
  assert.ok(readText(path.join(kb, 'todo/README.md')).includes('[[tscl="kv:path2"]]'))
  assert.match(headMsg(kb), /^autosnap: \d+ 处变更$/)

  // 拒绝：新旧相同
  const same = await s.callTool('kb_rename', { target: 'tscl:kv:path2', new_name: 'kv:path2' })
  assert.equal(same.result.isError, true)
  assert.match(txt(same), /新旧定义 ID 相同/)

  await s.close()
  assertClean(s)
})

test('20 kb_rename tscl: 部分落盘：结构化标 partial、不快照、回执不谎报成功', async (t) => {
  const dir = makeTempDir()
  t.after(() => rmrf(dir))
  const kb = buildFixture(dir)
  initGit(kb)
  const s = await open(t, dir)
  const todoFile = path.join(kb, 'todo/README.md')
  const todoBefore = readText(todoFile)
  const headBefore = head(kb)

  // 一次实写：定义标签落盘、引用文件写不进去 → 只能是 partial
  fs.chmodSync(todoFile, 0o444) // 只读：引用文件必然写不进去
  let partialData
  try {
    partialData = await data(s, 'kb_rename', { target: 'tscl:kvpath', new_name: 'kv:path9' })
  } finally {
    fs.chmodSync(todoFile, 0o666)
  }
  // 结构化字段必须在顶层：调用方不能把它读成全部成功
  assert.equal(partialData.kind, 'def')
  assert.equal(partialData.partial, true)
  assert.equal(partialData.status, 'partial')
  assert.equal(partialData.renamed, true)
  assert.ok(partialData.skipped.some((x) => x.path === 'todo/README.md'), JSON.stringify(partialData.skipped))
  assert.ok(partialData.rewritten.some((x) => x.def === true && x.path === 'doc/01-build.md'))
  assert.equal(readText(todoFile), todoBefore)
  // 部分落盘不快照：HEAD 还停在起始提交
  assert.equal(head(kb), headBefore)
  await s.close()
  assertClean(s)
})
