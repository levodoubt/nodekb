/**
 * WebUI 测试辅助（**不放 test/**，避免被 `node --test` 当测试收集）。
 *
 * - makeFixture(): 临时夹具库（嵌套文件夹 / 显式 <node> / `##` 段 / <tscl> / 悬空引用 /
 *   归档文件（`.hidden/x.md`）/ 整目录归档（`.hidden/x/`）/ 中文路径与 UTF-8 正文）。
 * - httpGet(): 真实 HTTP 请求，返回状态、头、原文与解析后的 JSON。
 */
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根：`nodekb/`（lib、test、testutil 的父目录） */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 夹具库内容：相对 `.nodekb/` 的路径 → 正文（UTF-8，LF） */
export const FIXTURE_FILES = {
  'README.md': [
    '# 测试知识库',
    '',
    '入口说明，引用 [[node="doc:01-a"]] 与 [[node="doc:02-b"]]。',
    '',
  ].join('\n'),

  'doc/01-a.md': [
    '# 甲文',
    '',
    '正文见 [[node="doc:02-b"]]，重复 [[node="doc:02-b"]]，值见 [[tscl="k1"]]，悬空 [[node="ghost:x"]] 不算边。',
    '',
  ].join('\n'),

  'doc/02-b.md': [
    '# 乙文',
    '',
    '## 背景',
    '',
    '背景正文，引用 [[node="doc:01-a"]]。',
    '',
    '## 细节',
    '',
    '细节正文，引 [[node="fact:alpha"]]。',
    '',
  ].join('\n'),

  'doc/03-explicit.md': [
    '# 显式节点文件',
    '',
    '<node name="fact:alpha" title="Alpha 事实">',
    'alpha 正文，引用 [[node="doc:01-a"]]。',
    '</node>',
    '',
    '<node name="fact:beta" hidden="1">',
    'beta 隐藏正文。',
    '</node>',
    '',
  ].join('\n'),

  'facts/consts.md': [
    '# 常量',
    '',
    '<tscl id="k1">42</tscl>',
    '',
    '常量说明。',
    '',
  ].join('\n'),

  '.hidden/archived.md': [
    '# 归档文',
    '',
    '归档正文 [[node="doc:01-a"]]。',
    '',
  ].join('\n'),

  '.hidden/oldfolder/inner.md': [
    '# 内页',
    '',
    '旧文件夹正文。',
    '',
  ].join('\n'),

  '文档/说明.md': [
    '# 中文标题',
    '',
    '中文正文：甲乙丙丁。引用 [[node="doc:01-a"]]。',
    '',
  ].join('\n'),
}

/** 建临时夹具库，返回 `{root, nodekb, cleanup}`（root 可直接当 `kb` 参数传）。 */
export function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nodekb-webui-'))
  const nodekb = path.join(root, '.nodekb')
  for (const [rel, text] of Object.entries(FIXTURE_FILES)) {
    const p = path.join(nodekb, rel)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, text, 'utf8')
  }
  return {
    root,
    nodekb,
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

/** 跑 git 并回 stdout（读路径验证用）。 */
export function gitRun(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** 把夹具库初始化成「有提交、无改动」的内嵌 git 仓库（读路径不得产生新快照）。 */
export function initFixtureGit(root) {
  gitRun(root, ['init', '-q'])
  gitRun(root, ['config', 'user.email', 'test@example.com'])
  gitRun(root, ['config', 'user.name', 'nodekb-test'])
  gitRun(root, ['config', 'commit.gpgsign', 'false'])
  gitRun(root, ['add', '-A'])
  gitRun(root, ['commit', '-q', '-m', 'fixture'])
}

/** 真实 HTTP GET：`{status, headers, text, buffer, json}`（非 JSON 时 json 为 undefined）。
 *
 * 用 node:http + `agent: false`（每次新连接）而不是全局 fetch：服务沿用 HTTP/1.0
 * 语义（回完就关），复用 keep-alive 连接会和 server
 * 的关闭竞争，出现 `UND_ERR_SOCKET: other side closed`。
 */
export function httpGet(url, { method = 'GET', path } = {}) {
  const u = new URL(String(url))
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        method,
        agent: false,
        headers: { Connection: 'close' },
        host: u.hostname,
        port: u.port,
        // path 可覆盖成非常规请求目标（如 `//api/list`），用于对拍 urlsplit 语义
        path: path !== undefined ? path : u.pathname + u.search,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const buffer = Buffer.concat(chunks)
          const text = buffer.toString('utf8')
          let json
          try {
            json = JSON.parse(text)
          } catch {
            json = undefined
          }
          resolve({ status: res.statusCode, headers: res.headers, text, buffer, json })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

/** 条带化查询串里的绝对路径（Windows 反斜杠与空格都要转义）。 */
export function qs(params) {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) sp.set(k, String(v))
  }
  return sp.toString()
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 挑一个空闲端口（服务不回报 port=0 的实际端口，这里先占一个再释放）。 */
export async function freePort() {
  const srv = net.createServer()
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', resolve)
  })
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

/** 轮询直到服务可用（启动后端口可能稍后才 ready）。 */
export async function waitHttp(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    try {
      await httpGet(url)
      return true
    } catch (err) {
      last = err && err.message ? err.message : String(err)
    }
    await sleep(150)
  }
  throw new Error(`等待 ${url} 超时（最后一次: ${last}）`)
}
