/**
 * nodekb WebUI —— `kb/webui.py` 的 Node 移植：单页星图 + 7 个只读 API。
 *
 * 契约（与 Python 版逐字对齐）：
 *   GET /               页面（单 HTML，CSS/JS 内联、零外部资源；正文在 ./webui.html）
 *   GET /favicon.ico    204
 *   GET /api/list       200 {"libraries": {名: 路径}}（不需要 kb）
 *   GET /api/graph      200 {"nodes": [...], "edges": [...]}
 *   GET /api/tree       200 {"tree": {...}, "total": N}
 *   GET /api/toc        200 {"tid": ..., "lines": [...]}
 *   GET /api/read       200 {"tid","title","type","source","text"}
 *   GET /api/raw        200 node_info（tid/type/title/parent_tid/sort/source/content）
 *   GET /api/search     200 {"total","count","offset","hits"}（indent=2，与 Python as_json 一致）
 *   参数：kb / tid / node / q / type / limit / offset / hidden；错误体 {"error": ...}。
 *   状态：200 / 204 / 400（缺 kb）/ 404（未知路径、未找到节点）/ 500（解析或 int() 失败）/ 501（非 GET）。
 *
 * 只读：解析走 library.openLibrary（**不**触发 vcs autosnap），任何请求都不写库、不建快照。
 * 依赖：仅 node:http / node:fs / node:path / node:url 与 lib 内模块，无第三方。
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { KbError, loadRegistry, openLibrary } from './library.js'
import { collectDefs } from './engine/defs.js'
import { extractRefs } from './engine/parse.js'
import { node_info, render_node, render_subtree, resolve_path, toc_lines } from './engine/render.js'
import { search } from './engine/search.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 页面正文路径（从 Python `webui.HTML_PAGE` 字节级导出；单 HTML，无外部依赖） */
export const PAGE_PATH = path.join(HERE, 'webui.html')

const SERVER_NAME = 'NodeKBWebUI/0.1'
const JSON_CT = 'application/json; charset=utf-8'
const HTML_CT = 'text/html; charset=utf-8'
const HIDDEN_TRUE = new Set(['1', 'true', 'yes'])
const API_PATHS = new Set(['/api/graph', '/api/tree', '/api/toc', '/api/read', '/api/raw', '/api/search'])
const ERR_MISSING_KB = '缺少 kb 参数（库注册名，/api/list 查看）'

// ---------------------------------------------------------------- Python 兼容小工具

/** `str.strip()` / `str.trim()` 之后仍为空串才算空（Python `query.strip()`） */
function blank(s) {
  return String(s ?? '').trim() === ''
}

/**
 * 码点数（= Python `len(str)`）。JS 的 `.length` 是 UTF-16 单元数，
 * 遇到 emoji 等星平面字符会与 Python 差 1，这里按码点算。
 */
function nchars(s) {
  return [...String(s ?? '')].length
}

/** Python 的 `int(str)`：允许首尾空白、正负号、数字间下划线；失败抛同文案 ValueError。 */
function pyInt(value) {
  const raw = String(value)
  const text = raw.trim()
  if (!/^[+-]?\d(?:_?\d)*$/.test(text)) {
    throw new Error(`invalid literal for int() with base 10: ${pyStrRepr(raw)}`)
  }
  // `int()` 不限精度；WebUI 只用于 limit/offset（上限分别 200/500），安全整数足够
  return Number(text.replace(/_/g, ''))
}

/** Python `repr(str)`（够用版：优先单引号，串里只有单引号时改用双引号） */
function pyStrRepr(s) {
  const hasSingle = s.includes("'")
  const hasDouble = s.includes('"')
  const q = hasSingle && !hasDouble ? '"' : "'"
  let out = q
  for (const ch of s) {
    if (ch === '\\') out += '\\\\'
    else if (ch === q) out += `\\${q}`
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else out += ch
  }
  return out + q
}

/**
 * Python `json.dumps(obj, ensure_ascii=False)`：`", "` / `": "` 分隔、按插入顺序出键。
 * 自己写是为了让对拍可以字节比较（`JSON.stringify` 是 `,` / `:` 无空格）。
 */
function pyjson(value) {
  if (value === null || value === undefined) return 'null'
  const t = typeof value
  if (t === 'string') return JSON.stringify(value)
  if (t === 'boolean') return value ? 'true' : 'false'
  if (t === 'number') return Number.isFinite(value) ? String(value) : 'null'
  if (Array.isArray(value)) return `[${value.map(pyjson).join(', ')}]`
  const keys = Object.keys(value)
  if (!keys.length) return '{}'
  return `{${keys.map((k) => `${JSON.stringify(k)}: ${pyjson(value[k])}`).join(', ')}}`
}

/** Python `json.dumps(obj, ensure_ascii=False, indent=2)`（/api/search 用） */
function pyjsonIndent(value, depth = 0) {
  if (value === null || value === undefined) return 'null'
  const t = typeof value
  if (t === 'string') return JSON.stringify(value)
  if (t === 'boolean') return value ? 'true' : 'false'
  if (t === 'number') return Number.isFinite(value) ? String(value) : 'null'
  const pad = '  '.repeat(depth + 1)
  const outer = '  '.repeat(depth)
  if (Array.isArray(value)) {
    if (!value.length) return '[]'
    return `[\n${value.map((v) => pad + pyjsonIndent(v, depth + 1)).join(',\n')}\n${outer}]`
  }
  const keys = Object.keys(value)
  if (!keys.length) return '{}'
  return `{\n${keys.map((k) => `${pad}${JSON.stringify(k)}: ${pyjsonIndent(value[k], depth + 1)}`).join(',\n')}\n${outer}}`
}

/** Python `parse_qs` 取值语义：第一个值；空值等同缺失（`keep_blank_values=False`）。 */
function q(params, key, dflt = null) {
  if (!params.has(key)) return dflt
  const v = params.get(key)
  if (v === '') return dflt
  return v
}

/**
 * 手工切 URL：不用 `new URL`，避免 dot-segment 归一化。
 * 语义对齐 Python 一侧的 `urlparse(self.path)`，其中 CPython 的 `parse_request` 会先把
 * 以 `//` 开头的请求目标折叠成一个 `/`（所以 `//api/list` 在 Python 里就是 `/api/list`）。
 */
function splitUrl(raw) {
  let s = String(raw === undefined || raw === null ? '' : raw)
  const hash = s.indexOf('#')
  if (hash >= 0) s = s.slice(0, hash)
  let query = ''
  const qi = s.indexOf('?')
  if (qi >= 0) {
    query = s.slice(qi + 1)
    s = s.slice(0, qi)
  }
  if (s.startsWith('//')) s = '/' + s.replace(/^\/+/, '')
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(s)
  if (scheme) s = s.slice(scheme[0].length)
  if (s.startsWith('//')) {
    const rest = s.slice(2)
    const slash = rest.indexOf('/')
    s = slash < 0 ? '' : rest.slice(slash)
  }
  return { pathname: s, params: new URLSearchParams(query) }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

// ---------------------------------------------------------------- 数据整形（逐条对应 Python 私有函数）

/** 对应 `_list_libs()`：只留 .nodekb 真实存在的注册项，按键名排序。 */
export function listLibs() {
  const out = {}
  const entries = Object.entries(loadRegistry()).sort((a, b) => cmpStr(a[0], b[0]))
  for (const [name, info] of entries) {
    const raw = info && typeof info.path === 'string' ? info.path : ''
    if (isDir(path.join(raw, '.nodekb'))) out[name] = raw
  }
  return out
}

/** 对应 `_children()`：按 (sort, tid) 升序。 */
function childrenOf(nodes, tid) {
  const out = []
  for (const n of nodes.values()) if (n.parent_tid === tid) out.push(n)
  out.sort((a, b) => Number(a.sort) - Number(b.sort) || cmpStr(a.tid, b.tid))
  return out
}

/** 对应 `_tree()`：不滤归档节点（页面自己按 hidden 折叠）。 */
export function treeOf(nodes, tid = 'root') {
  const node = nodes.get(tid)
  return {
    tid: node.tid,
    title: node.title || tid,
    type: node.type,
    source: node.source,
    children: childrenOf(nodes, tid).map((c) => treeOf(nodes, c.tid)),
  }
}

/** 对应 `_graph()`：节点（不含 root）+ 边（r:p 层级、r:ref 结构引用，tscl 不算边）。 */
export function graphOf(nodes) {
  const gNodes = []
  for (const [tid, n] of nodes) {
    if (tid === 'root') continue
    gNodes.push({
      tid,
      title: n.title || tid,
      name: n.title || tid,
      type: n.type,
      kind: n.kind ?? 'node',
      nchar: nchars(n.content),
    })
  }
  const edges = []
  const seen = new Set()
  for (const [tid, n] of nodes) {
    if (tid === 'root') continue
    const parent = n.parent_tid
    if (parent && nodes.has(parent) && parent !== 'root') {
      const key = `${parent}\u0000${tid}\u0000p`
      if (!seen.has(key)) {
        seen.add(key)
        edges.push({ s: parent, t: tid, r: 'p' })
      }
    }
    for (const ref of extractRefs(n.content ?? '')) {
      if (ref.kind === 'tscl') continue // 值嵌入不是结构边
      if (nodes.has(ref.id) && ref.id !== tid) {
        const key = `${tid}\u0000${ref.id}\u0000r`
        if (!seen.has(key)) {
          seen.add(key)
          edges.push({ s: tid, t: ref.id, r: 'r' })
        }
      }
    }
  }
  return { nodes: gNodes, edges }
}

// ---------------------------------------------------------------- HTTP 层

function send(res, status, body, ctype) {
  const headers = { Server: SERVER_NAME }
  if (status !== 204) {
    headers['Content-Type'] = ctype
    headers['Content-Length'] = String(body.length)
  }
  res.writeHead(status, headers)
  res.end(status === 204 ? undefined : body)
}

function sendJson(res, status, obj) {
  send(res, status, Buffer.from(pyjson(obj), 'utf8'), JSON_CT)
}

/**
 * Python 的 `str(e)`：KeyError 会带引号（未注册库就是这条路径），
 * 其余异常（ValueError / 解析失败 / int() 失败）原样。
 */
function errorText(err) {
  const msg = err && err.message !== undefined ? String(err.message) : String(err)
  if (err instanceof KbError && msg.startsWith('未注册的库')) return `'${msg}'`
  return msg
}

/** 对应 `BaseHTTPRequestHandler.send_error`（只有非 GET/HEAD 会走到）。 */
function sendPythonError(res, status, message, explain) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const body =
    '<!DOCTYPE HTML>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n' +
    '        <title>Error response</title>\n    </head>\n    <body>\n' +
    '        <h1>Error response</h1>\n' +
    `        <p>Error code: ${status}</p>\n` +
    `        <p>Message: ${esc(message)}</p>\n` +
    `        <p>Error code explanation: ${status} - ${esc(explain)}</p>\n` +
    '    </body>\n</html>\n'
  send(res, status, Buffer.from(body, 'utf8'), 'text/html;charset=utf-8')
}

function handleGet(req, res, ctx) {
  const { pathname, params } = splitUrl(req.url)

  if (pathname === '/') return send(res, 200, ctx.page, HTML_CT)
  if (pathname === '/favicon.ico') return send(res, 204, Buffer.alloc(0), 'image/x-icon')
  if (pathname === '/api/list') return sendJson(res, 200, { libraries: listLibs() })
  if (!API_PATHS.has(pathname)) return sendJson(res, 404, { error: `未知路径: ${pathname}` })

  const kbKey = q(params, 'kb')
  if (!kbKey) return sendJson(res, 400, { error: ERR_MISSING_KB })

  // 读路径：openLibrary 不 autosnap，任何请求都不写库
  const { nodekb, nodes } = openLibrary({ kb: kbKey })

  if (pathname === '/api/graph') return sendJson(res, 200, graphOf(nodes))
  if (pathname === '/api/tree') return sendJson(res, 200, { tree: treeOf(nodes), total: nodes.size })

  const tid = q(params, 'tid') || 'root'
  const resolved = resolve_path(nodes, tid)
  if (resolved === null || resolved === undefined) {
    return sendJson(res, 404, { error: `未找到节点: ${tid}` })
  }

  if (pathname === '/api/toc') {
    const includeHidden = HIDDEN_TRUE.has(q(params, 'hidden', '0'))
    return sendJson(res, 200, { tid: resolved, lines: toc_lines(nodes, resolved, 0, { includeHidden, libRoot: nodekb }) })
  }

  if (pathname === '/api/read') {
    const nodeOnly = HIDDEN_TRUE.has(q(params, 'node', '0'))
    const includeHidden = HIDDEN_TRUE.has(q(params, 'hidden', '0'))
    // Python 传 None（无 defs / 无 lib_root）→ JS 引擎对应空 ctx
    const ctx2 = includeHidden ? { includeHidden: true } : {}
    const text = nodeOnly
      ? render_node(nodes, resolved, ctx2)
      : render_subtree(nodes, resolved, 1, ctx2)
    const info = node_info(nodes, resolved)
    return sendJson(res, 200, {
      tid: resolved,
      title: info.title,
      type: info.type,
      source: info.source,
      text,
    })
  }

  if (pathname === '/api/raw') return sendJson(res, 200, node_info(nodes, resolved))

  // /api/search
  const query = q(params, 'q', '')
  if (blank(query)) return sendJson(res, 200, { count: 0, hits: [] })
  const type = q(params, 'type') || undefined
  const limit = Math.min(pyInt(q(params, 'limit', '30') || 30), 200)
  const offset = Math.min(pyInt(q(params, 'offset', '0') || 0), 500)
  const { defs } = collectDefs(nodes)
  const result = search(nodes, query, {
    profile: q(params,'profile','legacy'), scope: q(params,'scope',''),
    type,
    limit,
    offset,
    defs,
    libRoot: nodekb,
    includeHidden: HIDDEN_TRUE.has(q(params, 'hidden', '0')),
  })
  return send(res, 200, Buffer.from(pyjsonIndent(result), 'utf8'), JSON_CT)
}

/**
 * 启动只读 WebUI。
 *
 * @param {{host?: string, port?: number, quiet?: boolean}} opts
 *   host 默认 127.0.0.1；port 传 0 由系统分配；quiet=true 时不往 stderr 打 4xx/5xx（测试用）。
 * @returns {Promise<{server: import('node:http').Server, url: string, port: number, close: () => Promise<void>}>}
 */
export async function startWebui({ host = '127.0.0.1', port = 8666, quiet = false } = {}) {
  const page = fs.readFileSync(PAGE_PATH) // Buffer：逐字节原样发出
  const ctx = { page }

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      if (!quiet) process.stderr.write(`[webui] ${req.method} ${req.url} 501\n`)
      return sendPythonError(
        res,
        501,
        `Unsupported method (${pyStrRepr(String(req.method))}).`,
        'Server does not support this operation.',
      )
    }
    res.on('finish', () => {
      const code = res.statusCode || 0
      if (!quiet && code >= 400) process.stderr.write(`[webui] ${req.method} ${req.url} ${code}\n`)
    })
    try {
      handleGet(req, res, ctx)
    } catch (err) {
      // 兜底：不崩 server，回 JSON 错误（对应 Python 的 except Exception）
      try {
        sendJson(res, 500, { error: errorText(err) })
      } catch {
        res.destroy()
      }
    }
  })

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      resolve()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const shown =
    host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const url = `http://${shown}:${actualPort}/`

  let closing = null
  function close() {
    if (closing) return closing
    closing = new Promise((resolve) => {
      server.close(() => resolve())
      // keep-alive 空闲连接不会挡住 close()，但会拖住进程：主动断开
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
      const timer = setTimeout(() => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      }, 1000)
      if (typeof timer.unref === 'function') timer.unref()
    })
    return closing
  }

  return { server, url, port: actualPort, close }
}

export default { startWebui, listLibs, treeOf, graphOf, PAGE_PATH }
