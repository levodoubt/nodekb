/**
 * 核心测试辅助（对应 tests/test_core.py 顶部的 make_lib / parse / ctx_of）。
 *
 * 为什么不放在 test/ 下：`node --test` 默认把 test 目录里所有 .mjs 当测试文件执行，
 * 辅助模块放进去会被当成「零测试的文件」跑一遍。放在 testutil/ 只被 import。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { parse_library } from '../lib/engine/mdlib.js'
import { collectDefs } from '../lib/engine/defs.js'
import { setHidden } from '../lib/engine/hide.js'
import { writeInto } from '../lib/engine/write.js'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 本进程建过的临时目录（测试结束后统一清） */
const TEMP_DIRS = []

export function mkTemp(prefix = 'nodekb-core-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TEMP_DIRS.push(dir)
  return dir
}

/**
 * 建临时技能目录（`.nodekb/<sub>/…`），返回技能目录路径。
 * @param {Record<string,string>} files 相对 `<sub>/` 的文件 → 内容
 * @param {string} sub 默认 doc
 */
export function makeLib(files = {}, sub = 'doc') {
  const tmp = mkTemp()
  const base = path.join(tmp, '.nodekb', sub)
  fs.mkdirSync(base, { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    const abs = path.join(base, name)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text, 'utf8')
  }
  return tmp
}

/** 技能目录 → `.nodekb` 目录 */
export function nodekbOf(tmp) {
  return path.join(tmp, '.nodekb')
}

/** 解析整库（fail-fast：重复 TID 直接抛，与 Python parse() 同） */
export function parse(tmp) {
  return parse_library(nodekbOf(tmp))
}

/** 解析整库并收集问题（Python mdlib.parse_library(dir, probs)） */
export function parseSoft(tmp, problems) {
  return parse_library(nodekbOf(tmp), problems)
}

/** 渲染上下文：Python 的 {"defs", "lib_root"} → JS 的 {defs, libRoot} */
export function ctxOf(tmp, nodes) {
  return { defs: collectDefs(nodes).defs, libRoot: nodekbOf(tmp) }
}

/** 归档/写入用的 lib 句柄 `{nodekb, nodes}` */
export function libOf(tmp, nodes) {
  return { nodekb: nodekbOf(tmp), nodes: nodes || parse(tmp) }
}

/** 每次调用都重新解析，等价 Python `set_hidden(nodekb, parse(tmp), target, hidden)` */
export function hideAt(tmp, target, hidden) {
  return setHidden({ nodekb: nodekbOf(tmp), nodes: parse(tmp) }, target, hidden)
}

/** 等价 Python `write_into(nodekb, nodes, target, content, mode, allow_hidden=…)` */
export function writeAt(tmp, { target, content, mode, allowHidden = false, nodes = null }) {
  return writeInto({ nodekb: nodekbOf(tmp), nodes: nodes || parse(tmp) }, { target, content, mode, allowHidden })
}

export function readText(abs) {
  return fs.readFileSync(abs, 'utf8')
}

export function writeText(abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text, 'utf8')
}

export function writeBytes(abs, buf) {
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, buf)
}

export function exists(abs) {
  return fs.existsSync(abs)
}

export function readJson(abs) {
  return JSON.parse(readText(abs))
}

/** 目录下某后缀的文件（Python Path.glob 的替身），返回绝对路径数组 */
export function globFiles(dir, ext = '.md') {
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(ext))
    .map((d) => path.join(dir, d.name))
    .sort()
}

/** git HEAD（失败返回 ''），用于断言「读路径不快照」 */
export function gitHead(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

/** 统一清理所有临时目录 */
export function cleanupAll() {
  while (TEMP_DIRS.length) {
    const dir = TEMP_DIRS.pop()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}
