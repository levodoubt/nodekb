/**
 * library —— nodekb 自己的「库」定位适配层。
 *
 * 引擎（lib/engine/*）只认 `{nodekb, nodes}`，不知道注册表、kb 名字、工作区默认库；
 * 这一层负责把「kb=名字或路径 / --lib 路径」翻成 `.nodekb/` 目录，再交给引擎解析。
 * 语义与 Python 版 kb/commands.py 的注册表与错误口径逐条对齐：
 *
 *   loadRegistry 合并顺序（先到先得，只读）：
 *     包内 kb_registry.json → <cwd>/kb_registry.json →
 *     <cwd>/.nodekb/kb_registry.json → ~/.dsh/nodekb/registry.json
 *   saveRegistry 写 <cwd>/kb_registry.json，写不进去才回退包内那份。
 *
 * 读路径**不**触发自动快照：快照只在写入/改名/归档/初始化成功后由调用方做。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parse_library } from './engine/mdlib.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** 包根（nodekb 仓库根） */
export const PACKAGE_ROOT = path.resolve(HERE, '..')

/** 包内注册表（历史落点；含本机绝对路径时进 .gitignore，不进 git） */
export const REGISTRY_PATH = path.join(PACKAGE_ROOT, 'kb_registry.json')

/** 项目级注册表文件名：kb register 的写入落点，随项目走 */
export const PROJECT_REGISTRY = 'kb_registry.json'

/** DSH 插件的用户级注册表：只读兼容，让 nodekb 用得懂 DSH 侧登记过的库 */
export const DSH_REGISTRY = path.join(os.homedir(), '.dsh', 'nodekb', 'registry.json')

/** 版本号唯一来源：package.json（MCP serverInfo.version 也从这里读） */
export const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    return String(pkg.version || '1.6.1')
  } catch {
    return '1.6.1'
  }
})()

/** 可预期的用户级错误（CLI 退出码 2、MCP isError:true），不打印堆栈 */
export class KbError extends Error {
  /**
   * @param {string} message
   * @param {{keyError?: boolean}} [opts] keyError：Python 侧抛的是 KeyError（如「未注册的库」），
   *   其 `str(e)` 外层带单引号；CLI/MCP 的文本输出要逐字复现这层引号。
   */
  constructor(message, { keyError = false } = {}) {
    super(message)
    this.name = 'KbError'
    this.exitCode = 2
    this.keyError = keyError
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** 读一份注册表文件；缺文件 / 坏 JSON / 结构不对一律当空表（与 Python 一致） */
export function readRegistryFile(p) {
  if (!isFile(p)) return {}
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF+/, ''))
    if (data && typeof data === 'object' && data.libraries && typeof data.libraries === 'object') {
      return data.libraries
    }
    return {}
  } catch {
    return {}
  }
}

/** 合并多源注册表（先到先得）：包内 → cwd 项目 → cwd/.nodekb 项目 → DSH 只读兼容 */
export function loadRegistry() {
  const merged = {}
  for (const p of [
    REGISTRY_PATH,
    path.join(process.cwd(), PROJECT_REGISTRY),
    path.join(process.cwd(), '.nodekb', PROJECT_REGISTRY),
    DSH_REGISTRY,
  ]) {
    for (const [name, info] of Object.entries(readRegistryFile(p))) {
      if (!(name in merged)) merged[name] = info
    }
  }
  return merged
}

/** 写项目级注册表；cwd 不可写时回退包内注册表（与 Python 一致） */
export function saveRegistry(reg) {
  const payload = JSON.stringify({ libraries: reg }, null, 2)
  try {
    fs.writeFileSync(path.join(process.cwd(), PROJECT_REGISTRY), payload, 'utf8')
  } catch {
    fs.writeFileSync(REGISTRY_PATH, payload, 'utf8')
  }
}

/**
 * 把**已存在**的库登记进项目注册表（只登记，不建库；建库走 kb_init）。
 * 返回写入的 entry `{path, hidden?}`。
 */
export function registerExisting(libDir, name = '', hidden = false) {
  const base = path.resolve(libDir || '.')
  const nodekb = path.join(base, '.nodekb')
  if (!isDir(nodekb)) {
    throw new KbError(`${base} 下没有 .nodekb/（先 kb_init 建库，或确认传的是技能目录）`)
  }
  const reg = loadRegistry()
  const key = name || path.basename(base)
  const entry = { path: base }
  if (hidden) entry.hidden = true
  reg[key] = entry
  saveRegistry(reg)
  return entry
}

/** 从项目注册表里摘掉一个名字（没登记过也静默成功） */
export function unregisterDb(name) {
  const reg = loadRegistry()
  delete reg[name]
  saveRegistry(reg)
}

/** 技能目录或 .nodekb 路径 → .nodekb 目录（登记表里直接写 .nodekb 路径也认） */
export function resolveLibPath(p) {
  const q = path.resolve(p || '.')
  return path.basename(q) === '.nodekb' ? q : path.join(q, '.nodekb')
}

/**
 * 定位库根：`lib`（技能目录或 .nodekb 路径）优先；`kb` 收**库名或路径**（单一定位参数）。
 *
 * kb 像路径（含分隔符 / 绝对路径 / 以 .nodekb 结尾）就当路径用，否则查合并注册表。
 * 找不到时报错同时给出原参数，避免被拼接路径误导。
 */
export function libDirOf({ kb = '', lib = '' } = {}) {
  if (lib) {
    const nodekb = resolveLibPath(lib)
    if (!isDir(nodekb)) throw new KbError(`库目录不存在: ${nodekb}（你传入: ${lib}）`)
    return nodekb
  }
  if (kb) {
    const key = String(kb)
    const looksLikePath = /[\\/]/.test(key) || key.endsWith('.nodekb') || path.isAbsolute(key)
    if (looksLikePath) {
      const nodekb = resolveLibPath(key)
      if (!isDir(nodekb)) throw new KbError(`库目录不存在: ${nodekb}（你传入: ${key}）`)
      return nodekb
    }
    const info = loadRegistry()[key] || {}
    if (!info || !info.path) {
      throw new KbError(`未注册的库: ${key}（用 kb register <名称> <技能目录> 或传 .nodekb 路径）`, { keyError: true })
    }
    const nodekb = resolveLibPath(info.path)
    if (!isDir(nodekb)) {
      throw new KbError(`库目录不存在: ${nodekb}（注册表 ${key} 指向 ${info.path}）`)
    }
    return nodekb
  }
  throw new KbError('未指定库：用 kb <注册名 / .nodekb 路径> 或 --lib <技能目录>')
}

/** 最近一次成功定位的库根：CLI / WebUI / 工具层需要「只给了 kb 名」时补默认值 */
let lastLibRoot = null

export function lastLibRoot_() {
  return lastLibRoot
}

/**
 * 解析库为节点映射（`{nodekb, nodes, problems}`）。
 *
 * 读路径不 autosnap —— 快照只在写入/改名/归档/初始化成功后做（DSH 规则）。
 * `problems` 传入数组时：重复 TID 降级跳过并记录；不传时重复 TID 直接抛错。
 */
export function openLibrary({ kb = '', lib = '', problems = null } = {}) {
  const nodekb = libDirOf({ kb, lib })
  const nodes = problems ? parse_library(nodekb, problems) : parse_library(nodekb)
  lastLibRoot = nodekb
  return { nodekb, nodes, problems }
}

/** 只要节点映射的版本（对应 Python commands.load_library 的返回值） */
export function loadLibrary({ kb = '', lib = '', problems = [] } = {}) {
  return openLibrary({ kb, lib, problems }).nodes
}

/** 库根字符串，定位失败返回 null（对应 Python _lib_root_str） */
export function libRootStr(kb) {
  try {
    return libDirOf({ kb })
  } catch {
    return null
  }
}
