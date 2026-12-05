/**
 * CLI 验收辅助（**不放 test/**，避免被 `node --test` 当测试收集）。
 *
 * - `makeFixture()`：临时目录里造一份 `.nodekb` 夹具（嵌套目录 / `##` 段 / 显式 `<node>` /
 *   `<tscl>` / 归档文件 / 中文路径与中文正文），外加一个空 `proj/` 当 cwd。
 *   基础夹具是**干净库**（0 error / 0 warning）；要 warning 用 `WARN_FILES`，要 error 用 `BROKEN_FILES`。
 * - `runCli()`：`spawn('node', ['bin/nodekb.mjs', ...])` 真实子进程，收 stdout / stderr / 退出码。
 * - `startCli()`：长驻子进程（webui），边跑边等某行输出。
 * - `gitHead()`：读某目录当前 HEAD，用来核对快照规则。
 *
 * 归一化统一用 `norm()`（CRLF → LF）：Windows 上 Python 的 print 会写 `\r\n`，
 * 比正文时只关心内容，不关心换行编码。
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根：`nodekb/`（bin、lib、kb、testutil 的父目录） */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** CLI 入口（与 package.json 的 bin 指向同一个文件） */
export const BIN = path.join(REPO_ROOT, 'bin', 'nodekb.mjs')

/** 夹具库内容：相对 `.nodekb/` 的路径 → 正文（UTF-8 / LF） */
export const FIXTURE_FILES = {
  'README.md': [
    '# 测试知识库',
    '',
    '入口说明，引用 [[node="doc:01-甲"]] 与 [[node="doc:02-乙"]]。',
    '',
  ].join('\n'),

  'doc/01-甲.md': [
    '# 甲文',
    '',
    '正文第一行',
    '正文第二行',
    '正文第三行',
    '',
    '回头引用 [[node="doc:02-乙"]]。',
    '',
  ].join('\n'),

  'doc/02-乙.md': [
    '# 乙文',
    '',
    '## 背景',
    '',
    '背景正文，值见 [[tscl="k1"]]。',
    '',
    '## 细节',
    '',
    '细节正文，引用 [[node="doc:01-甲"]]。',
    '',
  ].join('\n'),

  'doc/03-显式.md': [
    '# 显式节点文件',
    '',
    '<node name="fact:alpha" title="Alpha 事实">',
    'alpha 正文，引用 [[node="doc:01-甲"]]。',
    '</node>',
    '',
    '<node name="fact:beta" hidden="1">',
    'beta 隐藏正文。',
    '</node>',
    '',
  ].join('\n'),

  'facts/常量.md': [
    '# 常量',
    '',
    '<tscl id="k1">42</tscl>',
    '',
    '常量说明。',
    '',
  ].join('\n'),

  '.hidden/归档.md': [
    '# 归档文',
    '',
    '藏起来的独特句子，引用 [[node="doc:01-甲"]]。',
    '',
  ].join('\n'),

  'lessons/001-坑.md': [
    '# 教训',
    '',
    '- 踩坑记录：先读再写。',
    '',
  ].join('\n'),
}

/**
 * 造一条 warning（0 error）：多一个没被任何节点引用的 `<tscl>` 定义。
 * 基础夹具是「干净库」（0 error / 0 warning），写命令的快照规则依赖这一点。
 */
export const WARN_FILES = {
  ...FIXTURE_FILES,
  'facts/未引用.md': ['# 没被引用', '', '<tscl id="k2">7</tscl>', '', '这条定义没有任何引用。', ''].join('\n'),
}

/** 造一个库不合法（未闭合 `<node>`）的夹具变体，给 diag 的 error 路径用 */
export const BROKEN_FILES = {
  'README.md': '# 坏库\n\n入口。\n',
  'doc/99-坏.md': ['# 坏文', '', '<node name="bad:one">', '没有闭合的节点', ''].join('\n'),
}

/** CRLF → LF */
export const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n')

/**
 * 临时夹具：`root/lib/.nodekb`（库）+ `root/proj`（空 cwd，用来验「没指定库」与注册表落位）。
 * @param {{files?: Record<string,string>, prefix?: string}} [opts]
 */
export function makeFixture(opts = {}) {
  const files = opts.files || FIXTURE_FILES
  const root = fs.mkdtempSync(path.join(os.tmpdir(), opts.prefix || 'nodekb-cli-'))
  const lib = path.join(root, 'lib')
  const kbRoot = path.join(lib, '.nodekb')
  const proj = path.join(root, 'proj')
  fs.mkdirSync(kbRoot, { recursive: true })
  fs.mkdirSync(proj, { recursive: true })
  const abs = (rel) => path.join(kbRoot, ...String(rel).split('/'))
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
    fs.writeFileSync(abs(rel), body, 'utf8')
  }
  return {
    root,
    lib,
    kbRoot,
    proj,
    abs,
    exists: (rel) => fs.existsSync(abs(rel)),
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    write: (rel, body) => {
      fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
      fs.writeFileSync(abs(rel), body, 'utf8')
      return abs(rel)
    },
    cleanup: () => {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        /* 临时目录清不掉不该让测试失败 */
      }
    },
  }
}

/**
 * 跑一次 CLI 子进程。
 * @param {string[]} args 不含 node 与脚本名
 * @param {{cwd?: string, input?: string, env?: Record<string,string>, timeout?: number}} [opts]
 * @returns {{args: string[], stdout: string, stderr: string, code: number}}
 */
export function runCli(args, opts = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    input: opts.input === undefined ? undefined : opts.input,
    encoding: 'utf8',
    timeout: opts.timeout || 120_000,
    env: { ...process.env, ...(opts.env || {}) },
    windowsHide: true,
  })
  if (res.error) throw res.error
  return {
    args,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    code: res.status === null ? -1 : res.status,
  }
}

/**
 * 起一个长驻 CLI 子进程（webui），等到 stdout 命中 `pattern` 或超时。
 * @param {string[]} args
 * @param {{cwd?: string, pattern?: RegExp, timeout?: number}} [opts]
 * @returns {Promise<{chunks: string[], stderr: string, child: import('node:child_process').ChildProcess, kill: () => void, code: number|null}>}
 */
export function startCli(args, opts = {}) {
  const pattern = opts.pattern || /http:\/\/[^\s]+/
  const timeout = opts.timeout || 15_000
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: opts.cwd || REPO_ROOT,
    env: process.env,
    windowsHide: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const chunks = []
  let stderr = ''
  let code = null
  child.stdout.on('data', (d) => chunks.push(String(d)))
  child.stderr.on('data', (d) => {
    stderr += String(d)
  })
  child.on('exit', (c) => {
    code = c
  })
  const kill = () => {
    try {
      child.kill()
    } catch {
      /* 已经退出 */
    }
  }
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (pattern.test(chunks.join(''))) {
        clearInterval(timer)
        resolve({ chunks, get stderr() { return stderr }, child, kill, get code() { return code } })
      } else if (code !== null) {
        clearInterval(timer)
        reject(new Error(`子进程提前退出（code=${code}），输出: ${chunks.join('')} ${stderr}`))
      } else if (Date.now() - started > timeout) {
        clearInterval(timer)
        kill()
        reject(new Error(`等输出超时（${timeout}ms），拿到: ${chunks.join('')} ${stderr}`))
      }
    }, 50)
  })
}

/** 解析 JSON 输出（断言失败时把原文带进报错） */
export function json(res) {
  try {
    return JSON.parse(res.stdout)
  } catch (e) {
    throw new Error(`stdout 不是 JSON（${e.message}）：\n${res.stdout}\nstderr:\n${res.stderr}`)
  }
}

/** `git -C dir rev-parse HEAD`；拿不到返回 null */
export function gitHead(dir) {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true })
  if (res.status !== 0) return null
  return (res.stdout || '').trim() || null
}

/** 目录里所有 md 的相对路径（排序），用来验 init --parts 到底铺了什么 */
export function listFiles(dir) {
  const out = []
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(path.join(d, ent.name), r)
      else out.push(r)
    }
  }
  if (fs.existsSync(dir)) walk(dir, '')
  return out.sort()
}
