/**
 * testutil/mcp.mjs —— MCP Server 的子进程会话辅助（只给测试用，不放 test/ 下）。
 *
 * 用真实子进程走 stdio：spawn node run_mcp.mjs，逐行发 JSON、逐行收 JSON。
 * 同时校验 stdout 的纪律：每一行都必须是合法 JSON 且带 jsonrpc:"2.0"（协议污染直接算失败）。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '..')
export const ENTRY = path.join(REPO_ROOT, 'run_mcp.mjs')

/** 临时目录（用完由调用方 cleanup） */
export function makeTempDir(prefix = 'nodekb-mcp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

export function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true })
}

/** Windows 上 git 可能把换行转成 CRLF：统一按 LF 比较 */
export function readText(p) {
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
}

/** 写文件（自动建目录）；text 里的 \n 原样保留，便于造 CRLF 夹具 */
export function writeText(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text, 'utf8')
}

export class McpSession {
  constructor(child, { cwd, defaultKb = null } = {}) {
    this.child = child
    this.cwd = cwd
    /** 夹具默认库：不显式传 kb 的 tools/call 用它补 kb（服务端规则：省略 kb → 用服务进程 cwd/.nodekb，不存在则报未指定库） */
    this.defaultKb = defaultKb
    this.stderr = ''
    this.violations = []
    this.pending = []
    this.exitInfo = null
    this.nextId = 0
    this.closed = false

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => {
      this.stderr += d
    })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.rl = rl
    rl.on('line', (line) => {
      const raw = String(line)
      if (raw.trim() === '') return
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        this.violations.push(`stdout 非 JSON 行: ${raw.slice(0, 200)}`)
        return
      }
      if (!msg || msg.jsonrpc !== '2.0') this.violations.push(`stdout 非 JSON-RPC 2.0: ${raw.slice(0, 200)}`)
      const waiter = this.pending.shift()
      if (waiter) waiter.resolve(msg)
      else this.violations.push(`多余的 stdout 消息（无人等待）: ${raw.slice(0, 200)}`)
    })

    child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal }
      this.closed = true
      while (this.pending.length) {
        const w = this.pending.shift()
        w.reject(new Error(`进程已退出（code=${code}, signal=${signal}），等不到响应`))
      }
    })
  }

  /** 启动会话：cwd 决定 kb_registry.json 落点；defaultKb 供夹具自动补 kb（Python 无工作区默认库） */
  static async start({ cwd = REPO_ROOT, defaultKb = null } = {}) {
    const child = spawn(process.execPath, [ENTRY], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
    })
    const session = new McpSession(child, { cwd, defaultKb })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    return session
  }

  /** 直接写一行原始文本（用来发非 JSON 行 / 空行） */
  writeRaw(text) {
    this.child.stdin.write(text + '\n')
  }

  /** 发一条消息；有 id 才等回包。返回解析后的消息（含 jsonrpc/id/result|error） */
  request(method, params, { id = null, expectResponse = true } = {}) {
    const msg = { jsonrpc: '2.0', method }
    if (params !== undefined) msg.params = params
    if (id !== null) msg.id = id
    const wait = expectResponse
      ? new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`等待 ${method} 回包超时（10s）；stderr=${this.stderr.slice(-800)}`))
          }, 10000)
          this.pending.push({
            resolve: (m) => {
              clearTimeout(timer)
              resolve(m)
            },
            reject: (e) => {
              clearTimeout(timer)
              reject(e)
            },
          })
        })
      : Promise.resolve(null)
    this.child.stdin.write(JSON.stringify(msg) + '\n')
    return wait
  }

  /** 发通知（不带 id，不回包） */
  notify(method, params) {
    const msg = { jsonrpc: '2.0', method }
    if (params !== undefined) msg.params = params
    this.child.stdin.write(JSON.stringify(msg) + '\n')
  }

  /**
   * 发通知后立刻发 tools/list：这次回包必须紧接其后 —— 证明中间没有别的回包。
   * 不用 ping（Python 版没有 ping，回 -32601）。
   */
  async notifyThenPing(method, params) {
    const id = this.nextId++
    this.notify(method, params)
    return this.request('tools/list', undefined, { id })
  }

  async callTool(name, args = {}) {
    const merged =
      this.defaultKb !== null && args.kb === undefined ? { kb: this.defaultKb, ...args } : args
    const id = this.nextId++
    const resp = await this.request('tools/call', { name, arguments: merged }, { id })
    return resp
  }

  /** 等进程退出（stdin 关闭后应正常退出 0） */
  async waitExit(timeoutMs = 15000) {
    if (this.exitInfo) return this.exitInfo
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('进程 15s 内没有退出')), timeoutMs)
      this.child.once('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    })
  }

  /** 关 stdin 并等退出 */
  async close() {
    if (this.exitInfo) return this.exitInfo
    this.child.stdin.end()
    return this.waitExit()
  }

  async kill() {
    if (!this.exitInfo) this.child.kill()
    try {
      await this.waitExit(3000)
    } catch {
      /* ignore */
    }
    this.rl.close()
  }
}

/* ── 临时库夹具 ─────────────────────────────────────────────────────── */

export const FIXTURE = {
  readme: `# 夹具库\n\n本库是 MCP 测试夹具。\n`,
  overview: `# 概览\n\n引用构建节点：[[node="doc:01-build"]]\n`,
  build: [
    '# 构建',
    '',
    '引用定义：<tscl id="kvpath">data/kv</tscl>',
    '展开定义：[[tscl="kvpath"]]',
    '引用另一节点：[[node="doc:02-nested"]]',
    '',
    '<node name="fact:abi" tid="fact:abi" parent="doc:01-build">',
    'ABI 固定为 3。',
    '</node>',
    '',
    '## 第一节',
    '',
    '小节正文。',
    '',
    '## 第二节',
    '',
    '第二节正文。',
    '',
  ].join('\n'),
  nested: [
    '# 嵌套',
    '',
    '<node name="fact:kv" tid="fact:kv" parent="doc:01-build">',
    'kv 是静态的。',
    '</node>',
    '',
  ].join('\n'),
  crlf: '# CRLF 文件\r\n\r\n第一行\r\n第二行\r\n',
  chinese: '# 中文标题\n\n中文正文内容。\n',
  unnumbered: '# 没有编号的段\n\n## 甲\n\n甲正文。\n\n## 乙\n\n乙正文。\n',
  find: '# 找词\n\nFresnel reflection coefficient 为一。\n',
  todo: '# TODO\n\n- 待办\n\n参考定义：[[tscl="kvpath"]]\n',
}

/** 在 dir 下铺一个带 git 的 .nodekb（doc/lessons/todo/index、tscl、嵌套 node、CRLF、中文路径） */
export function buildFixture(dir) {
  const kb = path.join(dir, '.nodekb')
  fs.mkdirSync(kb, { recursive: true })
  writeText(path.join(kb, 'README.md'), FIXTURE.readme)
  writeText(path.join(kb, 'doc/00-overview.md'), FIXTURE.overview)
  writeText(path.join(kb, 'doc/01-build.md'), FIXTURE.build)
  writeText(path.join(kb, 'doc/02-nested.md'), FIXTURE.nested)
  writeText(path.join(kb, 'doc/04-find.md'), FIXTURE.find)
  writeText(path.join(kb, 'doc/中文 目录/中文文件.md'), FIXTURE.chinese)
  writeText(path.join(kb, 'lessons/001-crlf.md'), FIXTURE.crlf)
  writeText(path.join(kb, 'lessons/002-unnumbered.md'), FIXTURE.unnumbered)
  writeText(path.join(kb, 'todo/README.md'), FIXTURE.todo)
  return kb
}

/** 无 git 的裸库（测 kb_vcs_status 的「未初始化」分支） */
export function buildBareLibrary(dir) {
  const kb = path.join(dir, '.nodekb')
  writeText(path.join(kb, 'README.md'), '# 裸库\n')
  writeText(path.join(kb, 'doc/00-a.md'), '# A\n\n正文。\n')
  return kb
}
