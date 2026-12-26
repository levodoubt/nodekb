/**
 * cli —— nodekb 命令行（`node bin/nodekb.mjs`）。
 *
 * 外部契约与 Python 版 `kb/__main__.py` 逐项对齐：子命令、参数名/别名/默认值、
 * 文本与 JSON 形状、stdout/stderr 分工、退出码（成功 0 / 用户与库错误 2 / 内部错误 1）。
 *
 * 这一层只做参数解析与回执包装：读写语义在 lib/engine/* 与 lib/ops.js 里，
 * 库定位与注册表在 lib/library.js 里。不要在这里实现第二套引擎行为。
 *
 * 与 Python 的已知差异（均已在上游冻结决策允许范围内）：
 * - 读路径不 autosnap（冻结决策 ⑨）：Python 的 load_library 每次解析后都试着快照。
 * - 解析错误文案沿用 argparse 的英文格式，程序名由 `kb` 改为 `nodekb`。
 */

import { writeDelta, deltaText } from './engine/reading-delta.js'
import { readingAudit, readingText } from './engine/reading-audit.js'
import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_MAXLEN, cmdRead, cmdSearch } from './engine/commands.js'
import { collectDefs } from './engine/defs.js'
import { parse_library } from './engine/mdlib.js'
import { resolve_path } from './engine/render.js'
import { formatPlan, planStructure } from './engine/plan.js'
import { formatRename, renameFileNode } from './engine/rename.js'
import { scaffold } from './engine/scaffold.js'
import {
  commit as vcsCommit,
  history as vcsHistory,
  init as vcsInit,
  maybeAutosnap,
  status as vcsStatus,
} from './engine/vcs.js'
import { writeInto } from './engine/write.js'
import {
  KbError,
  PROJECT_REGISTRY,
  libDirOf,
  loadRegistry,
  openLibrary,
  registerExisting,
} from './library.js'
import {
  backlinks as opsBacklinks,
  diagLibrary,
  dumpLibrary,
  looksLikeExistingProject,
  postWriteCheck,
} from './ops.js'

/** 程序名（argparse 的 prog；Python 版叫 kb，Node 版对齐入口文件名） */
export const PROG = 'nodekb'

const camel = (s) => String(s).replace(/[-_]([a-z])/g, (_, c) => c.toUpperCase())

// ------------------------------------------------------------------ 命令表

/**
 * 子命令规格。`kind`：bool / str / int；`def` 是 argparse 的默认值；
 * `choices` 同时决定 usage 里的 metavar（`{a,b}`）。
 */
const SPECS = {
  read: {
    help: '读取：默认整支 / --node 单节点 / --toc 目录 / --raw 元信息',
    positionals: [{ name: 'target' }],
    groups: [['node', 'toc'], ['auto', 'raw']],
    options: {
      node: { kind: 'bool', help: '仅该节点内容' },
      toc: { kind: 'bool', help: '目录视图（tid·标题·字符数）' },
      auto: { kind: 'bool', help: '按需读正文或一级目录' },
      cursor: { kind: 'str', help: '自动阅读续读坐标' },
      raw: { kind: 'bool', help: '节点元信息（含 source 行号）' },
      json: { kind: 'bool' },
      maxlen: {
        kind: 'int',
        def: undefined,
        help: '整支渲染字符上限（0=不限；超限截断并给续读 offset）',
      },
      offset: {
        kind: 'int',
        def: 0,
        help: '从第几行开始（1 起；node=本节点正文行，整支=渲染行）',
      },
      limit: { kind: 'int', def: 0, help: '最多返回多少行' },
      find: { kind: 'str', def: '', help: '只回命中行（文件行号），整串没中按词退让' },
      depth: { kind: 'int', def: null, help: '--toc 展开层数（默认 2）' },
      hidden: { kind: 'bool', help: '把归档（隐藏）节点也列出来（行尾标「· 隐藏」）' },
      kb: { kind: 'str', def: null, help: '库注册名或 .nodekb 路径（kb list 查看）' },
      lib: { kind: 'str', def: null, help: '技能目录或 .nodekb 路径' },
    },
  },
  search: {
    help: '全文 / TID / 标题检索（中文自然语言可用）',
    positionals: [{ name: 'query' }],
    options: {
      type: { kind: 'str', def: null },
      scope: { kind: 'str' },
      profile: { kind: 'str', choices: ['legacy','compact','ranked'] },
      limit: { kind: 'int' },
      offset: { kind: 'int', def: 0, help: '跳过前 N 条命中（配合 limit 分页续读）' },
      snippet: { kind: 'int', def: undefined, help: '片段窗口字符数（保留换行/缩进）' },
      lines: { kind: 'bool', help: '每个命中节点再给最多 3 条行级命中' },
      hidden: { kind: 'bool', help: '把归档（隐藏）节点也纳入检索（命中行尾标「（隐藏）」）' },
      json: { kind: 'bool' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  diag: {
    help: '自检：errors（真损坏）/ warnings（疑似漂移）/ advice（建议）三档',
    options: {
      profile: {kind:'str',choices:['reading']}, scope:{kind:'str'}, limit:{kind:'int'},
      cursor:{kind:'str'}, hidden:{kind:'bool'}, json:{kind:'bool'},
      strict: { kind: 'bool', help: '严格模式：warnings 也视为失败' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  plan: {
    help: '结构手术 dry-run 规划（split/move；只算不写真实库）',
    positionals: [{ name: 'plan_file', help: '计划 JSON 文件（- 表示 stdin）' }],
    options: {
      reading: { kind:'bool', help:'比较拆分前后的阅读成本，仅预演' },
      json: { kind: 'bool' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  backlinks: {
    help: '反查：谁引用了这个 TID / <tscl> 定义',
    positionals: [{ name: 'target' }],
    options: {
      json: { kind: 'bool' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  write: {
    help: '写库（带校验）：append / replace / create / node / def 五种模式（def 改 <tscl> 定义体）',
    positionals: [{ name: 'target', help: '库内相对路径（不带 .md 时自动补）或节点 TID' }],
    options: {
      content: { kind: 'str', def: null, help: '要写入的内容（或用 --content-file）' },
      'content-file': { kind: 'str', def: null, metavar: 'CONTENT_FILE', help: '从文件读 content（- 表示 stdin）' },
      mode: { kind: 'str', def: '', choices: ['', 'append', 'replace', 'create', 'node', 'def'] },
      'allow-hidden': {
        kind: 'bool',
        help: '目标节点是归档（隐藏）节点时默认拒绝写入；确认要改归档内容才加这个开关',
      },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  rename: {
    help: '重命名文件节点或定义并改写全库引用（tscl:定义ID 改定义；--batch 批量改名）',
    positionals: [
      { name: 'target', optional: true, help: '文件节点 TID、相对路径或 tscl:定义ID' },
      { name: 'new_name', optional: true, help: '新文件名（.md 可省略，只能同目录）或新定义 ID' },
    ],
    options: {
      batch: {
        kind: 'str',
        def: null,
        help:
          '批量改名计划文件：[{"target":…,"new_name":…}]、{"renames":[…]} 或 [["a","b"],…]；' +
          '逐条重读库执行、中途失败即停并列出已完成',
      },
      'dry-run': { kind: 'bool', help: '只报会改哪些引用，不动文件' },
      json: { kind: 'bool' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  init: {
    help: '建 .nodekb 骨架（幂等）：doc/ lessons/ todo/ index/entry.md + 落位约定',
    positionals: [{ name: 'dir', optional: true, def: '.nodekb', help: '库目录本身（默认 .nodekb）' }],
    options: {
      parts: { kind: 'str', def: null, help: '逗号分隔的目录组（如 doc,index）' },
    },
  },
  register: {
    help: '把已存在的库登记进项目 kb_registry.json（不建库；建库用 init）',
    positionals: [
      { name: 'lib_dir', help: '技能目录（其下需已有 .nodekb）' },
      { name: 'name', optional: true, help: '库名，缺省取目录名' },
    ],
    options: {},
  },
  list: {
    help: '列出已注册的库',
    options: { json: { kind: 'bool' } },
  },
  dump: {
    help: '导出整库为渲染 md 树',
    options: {
      out: { kind: 'str', def: null, required: true },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
  webui: {
    help: '启动只读本地 WebUI（人类可读界面，浏览器打开）',
    options: {
      host: { kind: 'str', def: '127.0.0.1' },
      port: { kind: 'int', def: 8666 },
    },
  },
  vcs: {
    help: '版本控制（.nodekb 内嵌 git）：init / status / log / commit',
    positionals: [{ name: 'action', choices: ['init', 'status', 'log', 'commit'] }],
    options: {
      msg: { kind: 'str', def: null, help: 'commit 的提交信息（缺省 kb commit）' },
      count: { kind: 'int', def: 5, help: 'log 条数' },
      kb: { kind: 'str', def: null },
      lib: { kind: 'str', def: null },
    },
  },
}

const COMMAND_ORDER = Object.keys(SPECS)

// ------------------------------------------------------------------ 解析

/** argparse 风格的用法错误：打印 usage + `nodekb: error: …`，退出码 2 */
class UsageError extends Error {
  constructor(message, usage = '') {
    super(message)
    this.name = 'UsageError'
    this.usage = usage
    this.exitCode = 2
  }
}

function chooseFrom(list) {
  return list.map((c) => `'${c}'`).join(', ')
}

function optUsage(name, opt) {
  if (opt.kind === 'bool') return `[--${name}]`
  const metavar = opt.metavar || (opt.choices ? `{${opt.choices.join(',')}}` : name.toUpperCase().replace(/-/g, '_'))
  return `[--${name} ${metavar}]`
}

function mainUsage() {
  return `usage: ${PROG} [-h] {${COMMAND_ORDER.join(',')}} ...`
}

function usageFor(command) {
  const spec = SPECS[command]
  const parts = [`usage: ${PROG} ${command}`, '[-h]']
  const seenGroups = new Set()
  for (const [name, opt] of Object.entries(spec.options)) {
    const group = (spec.groups || []).find((g) => g.includes(name))
    if (group) {
      const gid = group.join('|')
      if (seenGroups.has(gid)) continue
      seenGroups.add(gid)
      parts.push(`[${group.map((n) => `--${n}`).join(' | ')}]`)
      continue
    }
    parts.push(optUsage(name, opt))
  }
  for (const p of spec.positionals || []) {
    const metavar = p.choices ? `{${p.choices.join(',')}}` : p.name
    parts.push(p.optional ? `[${metavar}]` : metavar)
  }
  return parts.join(' ')
}

function pad(text, width) {
  const s = String(text)
  return s + ' '.repeat(Math.max(1, width - s.length))
}

function mainHelp() {
  const lines = [mainUsage(), '', '节点化项目知识库（md 即库）', '', '子命令:']
  for (const name of COMMAND_ORDER) {
    lines.push(`  ${pad(name, 12)}${SPECS[name].help || ''}`)
  }
  lines.push('', 'options:', `  ${pad('-h, --help', 22)}show this help message and exit`)
  return lines.join('\n')
}

function commandHelp(command) {
  const spec = SPECS[command]
  const lines = [usageFor(command), '', spec.help || '', '']
  if ((spec.positionals || []).length) {
    lines.push('positional arguments:')
    for (const p of spec.positionals) {
      const label = p.choices ? `{${p.choices.join(',')}}` : p.name
      lines.push(`  ${pad(label, 22)}${p.help || ''}`)
    }
    lines.push('')
  }
  lines.push('options:')
  lines.push(`  ${pad('-h, --help', 22)}show this help message and exit`)
  for (const [name, opt] of Object.entries(spec.options)) {
    const label = opt.kind === 'bool' ? `--${name}` : `${optUsage(name, opt).replace(/^\[|\]$/g, '')}`
    lines.push(`  ${pad(label, 22)}${opt.help || ''}`)
  }
  return lines.join('\n')
}

/**
 * 解析 argv。返回 `{command, args}` 或 `{help, helpText}`。
 * 出错抛 UsageError（调用方统一打印 usage + error 并返回 2）。
 */
function parseArgv(argv) {
  const usage = mainUsage()
  if (!argv.length) {
    throw new UsageError(`the following arguments are required: command`, usage)
  }
  if (argv[0] === '-h' || argv[0] === '--help' || argv[0] === 'help') {
    return { help: true, helpText: mainHelp() }
  }
  const command = argv[0]
  const spec = SPECS[command]
  if (!spec) {
    throw new UsageError(`argument command: invalid choice: '${command}' (choose from ${chooseFrom(COMMAND_ORDER)})`, usage)
  }

  const cmdUsage = usageFor(command)
  const args = {}
  const keys = {}
  for (const [name, opt] of Object.entries(spec.options)) {
    const key = opt.key || camel(name)
    keys[name] = key
    args[key] = opt.kind === 'bool' ? false : opt.def
  }

  const positionals = []
  const rest = argv.slice(1)
  let i = 0
  let literal = false
  while (i < rest.length) {
    const tok = rest[i]
    if (literal) {
      positionals.push(tok)
      i += 1
      continue
    }
    if (tok === '--') {
      literal = true
      i += 1
      continue
    }
    if (tok === '-h' || tok === '--help') return { help: true, helpText: commandHelp(command) }
    if (tok.startsWith('--')) {
      let name = tok.slice(2)
      let value = null
      let hasValue = false
      const eq = name.indexOf('=')
      if (eq >= 0) {
        value = name.slice(eq + 1)
        name = name.slice(0, eq)
        hasValue = true
      }
      const opt = spec.options[name]
      if (!opt) throw new UsageError(`unrecognized arguments: ${tok}`, cmdUsage)
      const key = keys[name]
      if (opt.kind === 'bool') {
        if (hasValue) throw new UsageError(`argument --${name}: ignored explicit argument '${value}'`, cmdUsage)
        args[key] = true
        i += 1
        continue
      }
      if (!hasValue) {
        if (i + 1 >= rest.length) throw new UsageError(`argument --${name}: expected one argument`, cmdUsage)
        const next = rest[i + 1]
        // argparse 只为负数（与单独的 `-`，如 `--content-file -`）放行；
        // `--find --foo` 会当成缺值
        if (next.startsWith('-') && next !== '-' && !/^-\d/.test(next)) {
          throw new UsageError(`argument --${name}: expected one argument`, cmdUsage)
        }
        value = next
        i += 2
      } else {
        i += 1
      }
      if (opt.choices && !opt.choices.includes(value)) {
        throw new UsageError(`argument --${name}: invalid choice: '${value}' (choose from ${chooseFrom(opt.choices)})`, cmdUsage)
      }
      if (opt.kind === 'int') {
        if (!/^[+-]?\d+$/.test(value)) {
          throw new UsageError(`argument --${name}: invalid int value: '${value}'`, cmdUsage)
        }
        args[key] = Number.parseInt(value, 10)
      } else {
        args[key] = value
      }
      continue
    }
    if (tok.startsWith('-') && tok !== '-') {
      throw new UsageError(`unrecognized arguments: ${tok}`, cmdUsage)
    }
    positionals.push(tok)
    i += 1
  }

  const declared = spec.positionals || []
  const requiredCount = declared.filter((p) => !p.optional).length
  if (positionals.length < requiredCount) {
    const missing = declared.slice(positionals.length).filter((p) => !p.optional).map((p) => p.name)
    throw new UsageError(`the following arguments are required: ${missing.join(', ')}`, cmdUsage)
  }
  if (positionals.length > declared.length) {
    throw new UsageError(`unrecognized arguments: ${positionals.slice(declared.length).join(' ')}`, cmdUsage)
  }
  for (let k = 0; k < declared.length; k += 1) {
    const p = declared[k]
    const value = positionals[k]
    if (value === undefined) {
      args[camel(p.name)] = p.def === undefined ? null : p.def
      continue
    }
    if (p.choices && !p.choices.includes(value)) {
      throw new UsageError(`argument ${p.name}: invalid choice: '${value}' (choose from ${chooseFrom(p.choices)})`, cmdUsage)
    }
    args[camel(p.name)] = value
  }

  for (const group of spec.groups || []) {
    const given = group.filter((name) => args[keys[name]])
    if (given.length > 1) {
      throw new UsageError(`argument --${given[1]}: not allowed with argument --${given[0]}`, cmdUsage)
    }
  }

  for (const [name, opt] of Object.entries(spec.options)) {
    if (opt.required && (args[keys[name]] === null || args[keys[name]] === undefined)) {
      throw new UsageError(`the following arguments are required: --${name}`, cmdUsage)
    }
  }

  return { command, args }
}

// ------------------------------------------------------------------ 输出

const out = (text, code = 0) => ({ text, code })

/**
 * 退出码判定：显式 exitCode 优先；KbError = 2；引擎校验错误（plain Error）= 2；
 * 类型/引用错误与文件系统错误属于内部错误 = 1（与 Python 未捕获异常一致）。
 */
function exitCodeOf(e) {
  if (e && Number.isInteger(e.exitCode)) return e.exitCode
  if (e instanceof KbError) return 2
  if (e instanceof Error && e.name && e.name !== 'Error') return 1
  if (e && typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) return 1
  return 2
}

function errorLine(e) {
  const code = exitCodeOf(e)
  const msg = e && e.message !== undefined ? e.message : String(e)
  if (code === 1) return `${PROG}: ${(e && e.name) || 'Error'}: ${msg}`
  // Python `print(str(e))`：KeyError（如「未注册的库」）的 str 外层带单引号
  if (e instanceof KbError && e.keyError) return quotedKeyError(msg)
  return String(msg)
}

// ------------------------------------------------------------------ 命令实现

function loadNodes(args) {
  const problems = []
  const { nodekb, nodes } = openLibrary({ kb: args.kb || '', lib: args.lib || '', problems })
  return { nodekb, nodes, problems }
}

function readContent(args) {
  if (args.contentFile) {
    if (args.contentFile === '-') return fs.readFileSync(0, 'utf8')
    return fs.readFileSync(args.contentFile, 'utf8')
  }
  return args.content
}

/** `doc/a` 与 `doc/a.md` 等价；TID 原样 */
function asRel(target) {
  const t = String(target || '')
  if (!t || t.includes(':')) return t
  if ((t.includes('/') || t.includes('\\')) && !/\.md$/i.test(t)) return `${t}.md`
  return t
}

/**
 * 读批量改名计划：`[{target,new_name}]`、`{"renames":[…]}`、`[["a","b"],…]`。
 * 读不了 / 结构不对 / 缺字段都是用户错误（退出码 2），文案对齐 Python。
 */
function readRenamePlan(file) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw new KbError(`读不了计划文件 ${file}：${e.message}`)
  }
  let list
  if (Array.isArray(raw)) list = raw
  else if (raw && typeof raw === 'object' && Array.isArray(raw.renames)) list = raw.renames
  else throw new KbError('计划文件必须是数组，或 {"renames":[…]}')
  return list.map((item, index) => {
    let target = null
    let newName = null
    if (Array.isArray(item)) {
      target = item.length > 0 ? item[0] : null
      newName = item.length > 1 ? item[1] : null
    } else if (item && typeof item === 'object') {
      target = item.target || item.from
      newName = item.new_name || item.to
    }
    if (!target || !newName) throw new KbError(`计划第 ${index + 1} 项缺 target / new_name`)
    return { target: String(target), new_name: String(newName) }
  })
}

/** 批量中途失败：带出已完成条目（与 Python `_batch_error` 同构） */
function batchError(e, reports, dry, total) {
  const done = reports.length
  const head = `${dry ? '演练' : '执行'}到第 ${done + 1} / ${total} 条失败：${e && e.message !== undefined ? e.message : e}`
  let note = ''
  if (done) {
    const pairs = reports.map((r) => `${r.from}→${r.to}`).join('、')
    note = `（前 ${done} 条${dry ? '演练' : '已落盘'}：${pairs}）`
  }
  return new KbError(head + note)
}

/** `init` 的护栏：目录里已经有一份 md 结构时，多半是把上级目录当成库目录传了。
 *  实现在 lib/ops.js（与 MCP 共用），这里只负责按 Python 口径给出文案与退出码。 */

function cmdRegister(args) {
  const entry = registerExisting(args.libDir, args.name || '')
  const name = args.name || path.basename(path.resolve(args.libDir))
  return out(
    `已登记: ${name} -> ${entry.path}\n写入: ${path.join(process.cwd(), PROJECT_REGISTRY)}`,
    0,
  )
}

function cmdInit(args) {
  const target = path.resolve(args.dir || '.nodekb')
  if (looksLikeExistingProject(target)) {
    throw new KbError(
      'kb_init 的 dir 是**库目录本身**（通常就是 `.nodekb`），不是它的上级目录。\n' +
        `你传的 ${target} 里已经有 README.md 或 doc/ 之类的目录了。`,
    )
  }
  if (path.basename(target) !== '.nodekb') {
    throw new KbError(`kb_init 的 dir 目录名应叫 .nodekb（你传的: ${target}）`)
  }
  const parts = args.parts ? String(args.parts).split(',').filter(Boolean) : null
  const res = scaffold(target, { parts })
  const gitMsg = vcsInit(res.nodekb)
  const lines = [
    `库目录: ${res.nodekb}`,
    `版本控制: ${gitMsg}`,
    `新建 ${res.created.length} 个文件` + (res.created.length ? ':' : '（骨架已存在）'),
  ]
  for (const f of res.created) lines.push(`  + ${f}`)
  for (const f of res.skipped) lines.push(`  跳过（已存在）: ${f}`)
  return out(lines.join('\n'), 0)
}

function cmdList(args) {
  const reg = loadRegistry()
  if (args.json) return out(JSON.stringify(reg, null, 2), 0)
  if (!Object.keys(reg).length) return out('（无已注册的库）', 0)
  const lines = Object.keys(reg)
    .sort()
    .map((name) => {
      const info = reg[name] || {}
      return `${name}\t${info.path}\t库根=${info.path}\\.nodekb`
    })
  return out(lines.join('\n'), 0)
}

function cmdVcs(args) {
  const nodekb = libDirOf({ kb: args.kb || '', lib: args.lib || '' })
  if (args.action === 'init') return out(vcsInit(nodekb), 0)
  if (args.action === 'status') return out(JSON.stringify(vcsStatus(nodekb), null, 2), 0)
  if (args.action === 'log') return out(JSON.stringify(vcsHistory(nodekb, args.count), null, 2), 0)
  if (args.action === 'commit') return out(vcsCommit(nodekb, args.msg || 'kb commit'), 0)
  return out(`未知 vcs 动作: ${args.action}`, 2)
}

async function cmdWebui(args) {
  let mod
  try {
    // 动态 import：其余子命令不因 WebUI 模块是否存在而受影响
    mod = await import(new URL('../lib/webui.js', import.meta.url).href)
  } catch (e) {
    const err = new Error(
      `WebUI 模块不可用：lib/webui.js 加载失败（该模块由 WebUI 工作流交付）。原始错误: ${e && e.message ? e.message : e}`,
    )
    err.exitCode = 1
    throw err
  }
  const start = mod.startWebui || mod.startWebUI || (mod.default && mod.default.startWebui)
  if (typeof start !== 'function') {
    const err = new Error('lib/webui.js 没有导出 startWebui({host, port})')
    err.exitCode = 1
    throw err
  }
  const ret = await start({ host: args.host, port: args.port })
  // startWebui 自己不打横幅（它可能被测试直接调用），命令行这里补一行与 Python 同构的开场白：
  // 端口传 0 时打印实际端口，比 Python 打印 `:0` 更可用
  if (ret && typeof ret.url === 'string') {
    return out(`NodeKB WebUI（只读星图，md 即库无编辑）→ ${ret.url}  Ctrl+C 退出`, 0)
  }
  return { code: typeof ret === 'number' ? ret : 0 }
}

function cmdReadCli(args) {
  const { nodekb, nodes } = loadNodes(args)
  if (args.auto && (args.node || args.toc)) throw new Error('--auto 与 --node / --toc 互斥')
  const res = cmdRead(nodes, args.target, {
    node: !!args.node,
    raw: !!args.raw,
    toc: !!args.toc,
    auto: args.auto, cursor: args.cursor, maxlen: args.maxlen ?? (args.auto ? 1200 : DEFAULT_MAXLEN),
    offset: args.offset,
    limit: args.limit,
    find: args.find,
    depth: args.depth,
    includeHidden: !!args.hidden,
    libRoot: nodekb,
  })
  // 与 Python cmd_read 一致：只有「单节点/整支正文 + 命中」才套 {"tid","text"} 外壳
  if (args.json && !args.raw && !args.toc && res.code === 0) {
    let tid = null
    try {
      tid = resolve_path(nodes, args.target)
    } catch {
      tid = null
    }
    return out(JSON.stringify({ tid, text: res.text }, null, 2), res.code)
  }
  return out(res.text, res.code)
}

function cmdSearchCli(args) {
  const { nodekb, nodes } = loadNodes(args)
  // Python cmd_search 传 defs=collect_defs(nodes)[0]：片段里的 [[tscl]] 会渲染成值
  const { defs } = collectDefs(nodes)
  const res = cmdSearch(nodes, args.query, {
    scope: args.scope, profile: args.profile, type: args.type,
    limit: args.limit,
    offset: args.offset,
    snippet: args.snippet,
    lines: !!args.lines,
    includeHidden: !!args.hidden,
    libRoot: nodekb,
    defs,
  })
  if (args.json) return out(JSON.stringify(res.result, null, 2), 0)
  return out(res.text, res.code)
}

function cmdDiagCli(args) {
  if (args.json && !args.profile) throw new KbError('unrecognized arguments: --json')
  const { nodekb, nodes, problems } = loadNodes(args)
  const { report, code } = diagLibrary(nodes, { problems, strict: !!args.strict, nodekb })
  if (args.profile) {
    try { report.reading = readingAudit(nodes,nodekb,args) } catch(e) { throw new KbError(e.message) }
    if (!args.json) return out(readingText(report),code)
  }
  return out(JSON.stringify(report, null, 2), code)
}

function readPlanFile(file) {
  try {
    const raw = file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(file, 'utf8')
    return raw
  } catch (e) {
    throw new KbError(`读不了计划文件 ${file}：${e.message}`)
  }
}

function cmdPlanCli(args) {
  const { nodekb } = loadNodes(args)
  const raw = readPlanFile(args.planFile)
  let plan
  try {
    plan = JSON.parse(raw)
  } catch (e) {
    throw new KbError(`计划文件不是合法 JSON: ${args.planFile}（${e.message}）`)
  }
  const report = planStructure(nodekb, plan, {reading:args.reading})
  const code = report.status === 'rejected' ? 2 : 0
  if (args.json) return out(JSON.stringify(report, null, 2), code)
  return out(formatPlan(report), code)
}

function cmdBacklinksCli(args) {
  const { nodes } = loadNodes(args)
  let res
  try {
    res = opsBacklinks(nodes, args.target)
  } catch (e) {
    // Python 那边抛的是 KeyError，`print(str(e))` 会带一层单引号；这里逐字对齐
    if (e instanceof KbError) return out(quotedKeyError(e.message), 2)
    throw e
  }
  if (args.json) {
    const { text, ...rest } = res
    return out(JSON.stringify(rest, null, 2), 0)
  }
  return out(res.text, 0)
}

/** `str(KeyError(msg))` 的效果：外层补引号（msg 里已有单引号时改用双引号） */
function quotedKeyError(msg) {
  const s = String(msg)
  if (!s.includes("'")) return `'${s}'`
  if (!s.includes('"')) return `"${s}"`
  return `'${s.replace(/'/g, "\\'")}'`
}

function cmdWriteCli(args) {
  const { nodekb, nodes } = loadNodes(args)
  const res = writeInto(
    { nodekb, nodes },
    {
      target: args.target,
      content: readContent(args),
      mode: args.mode,
      allowHidden: !!args.allowHidden,
    },
  )
  const lines = [
    `已写入 ${res.rel}（${res.bytes} 字节，mode=${res.mode}` + (res.created ? '，新建文件）' : '）'),
  ]
  if (res.tid) lines.push(res.kind === 'def' ? `定义: <tscl id="${res.tid}">` : `节点: ${res.tid}`)

  // 写后自检 + 快照：直接解析，避免读路径的额外行为；error 时不提交坏状态
  const freshProblems = []
  const fresh = parse_library(nodekb, freshProblems)
  const { report } = diagLibrary(fresh, { problems: freshProblems, nodekb })
  const errs = report.errors || []
  const warns = report.warnings || []
  // 冻结决策⑨：写后自检有 error 不提交坏状态（与 lib/ops.js postWriteCheck、MCP 层一致）
  if (!errs.length) {
    const snap = maybeAutosnap(nodekb) || ''
    if (snap) lines.push(`快照: ${snap}`)
  } else {
    lines.push('未快照：写后自检有 error，修好后的下一次写入会一并快照')
  }
  lines.push(`库状态: ${fresh.size} 节点，${errs.length} error / ${warns.length} warning`)
  for (const e of errs.slice(0, 6)) lines.push(`  ✗ ${e}`)
  for (const w of warns.slice(0, 4)) lines.push(`  ! ${w}`)
  const delta = !errs.length && writeDelta(nodekb,nodes,fresh,res)
  if (delta) lines.push(deltaText(delta))
  return out(lines.join('\n'), 0)
}

function cmdRenameCli(args) {
  const { nodekb, nodes } = loadNodes(args)
  if (args.batch) {
    const plan = readRenamePlan(args.batch)
    if (!plan.length) throw new KbError('计划是空的')
    const dry = !!args.dryRun
    const reports = []
    try {
      for (const item of plan) {
        // 逐条重新读库：前一条改过的引用就是后一条的输入
        const freshProblems = []
        const fresh = parse_library(nodekb, freshProblems)
        const rep = renameFileNode({ nodekb, nodes: fresh }, asRel(item.target), item.new_name, { dryRun: dry })
        reports.push(rep)
        // 部分落盘不是「这条做完了」：停下并让人先看清现状，别继续批量写
        if (!dry && rep.status === 'partial') throw new Error(formatRename(rep).split('\n')[0])
      }
    } catch (e) {
      // 部分落盘停下时同样要做写后诊断（不写盘、不快照），否则人看不到「现在库里坏在哪」
      let err = e
      if (!dry && reports.some((r) => r.status === 'partial')) {
        const freshProblems = []
        const fresh = parse_library(nodekb, freshProblems)
        const { report: rep } = diagLibrary(fresh, { problems: freshProblems, nodekb })
        const errs = rep.errors || []
        const diagNote =
          `\n库状态: ${fresh.size} 节点，${errs.length} error / ${(rep.warnings || []).length} warning` +
          errs.slice(0, 6).map((x) => `\n  ✗ ${x}`).join('') +
          '\n部分写入不回滚、也不自动快照：先跑 kb_diag 看现状，再决定是否重跑这次改名'
        err = new KbError((e && e.message !== undefined ? e.message : String(e)) + diagNote)
      }
      throw batchError(err, reports, dry, plan.length)
    }
    if (args.json) {
      const payload = { kb: nodekb, dry_run: dry, count: reports.length, reports }
      return out(JSON.stringify(payload, null, 2), 0)
    }
    const lines = [`${dry ? '将批量重命名' : '已批量重命名'} ${reports.length} 个文件：`]
    for (const r of reports) {
      const extra = r.case_only ? '（只改大小写）' : ''
      const refs = (r.rewritten || []).reduce((s, x) => s + Number(x.count || 0), 0)
      lines.push(`  ${r.from} → ${r.to}${extra}` + (refs ? `  改引用 ${refs} 处` : ''))
    }
    return out(lines.join('\n'), 0)
  }

  if (!args.target || !args.newName) {
    throw new KbError('rename 需要 <目标TID|相对路径> <新文件名>（或 --batch 计划.json）')
  }
  const report = renameFileNode({ nodekb, nodes }, asRel(args.target), args.newName, { dryRun: !!args.dryRun })
  const partial = !args.dryRun && report.status === 'partial'
  if (args.json) {
    if (!partial) return out(JSON.stringify(report, null, 2), 0)
    // 部分落盘：与其它入口同口径重解析 + diag，机读方要能直接看到缺陷（不计快照）
    const check = postWriteCheck(nodekb, { noSnapshot: true })
    const diagnosis = {
      errors: check.errors,
      warnings: check.warnings,
      error_count: check.errs,
      warning_count: check.warns,
    }
    return out(JSON.stringify({ ...report, diagnosis }, null, 2), 1)
  }
  let text = formatRename(report)
  if (!args.dryRun && (report.renamed || partial)) {
    const freshProblems = []
    const fresh = parse_library(nodekb, freshProblems)
    const { report: rep } = diagLibrary(fresh, { problems: freshProblems, nodekb })
    const errs = rep.errors || []
    text += `\n库状态: ${fresh.size} 节点，${errs.length} error / ${(rep.warnings || []).length} warning`
    for (const e of errs.slice(0, 6)) text += `\n  ✗ ${e}`
    // 部分落盘只诊断、不快照：半成品不能冻成历史
    if (!errs.length && !partial) {
      const snap = maybeAutosnap(nodekb) || ''
      if (snap) text += `\n快照: ${snap}`
    }
  }
  return out(text, partial ? 1 : 0)
}

function cmdDumpCli(args) {
  const { nodes } = loadNodes(args)
  const res = dumpLibrary(nodes, args.out)
  // Python 回执里是 `Path(out)/<tid>.md` 的原样字符串（给相对目录就回相对路径），
  // ops.dumpLibrary 返回绝对路径，这里按 Python 口径折回。
  const outArg = String(args.out || '')
  const written = res.written.map((p) => (path.isAbsolute(outArg) ? p : path.relative(process.cwd(), p)))
  return out(JSON.stringify({ written }, null, 2), 0)
}

// ------------------------------------------------------------------ 入口

async function runCommand(command, args) {
  switch (command) {
    case 'register':
      return cmdRegister(args)
    case 'init':
      return cmdInit(args)
    case 'list':
      return cmdList(args)
    case 'webui':
      return cmdWebui(args)
    case 'vcs':
      return cmdVcs(args)
    case 'read':
      return cmdReadCli(args)
    case 'search':
      return cmdSearchCli(args)
    case 'diag':
      return cmdDiagCli(args)
    case 'plan':
      return cmdPlanCli(args)
    case 'backlinks':
      return cmdBacklinksCli(args)
    case 'write':
      return cmdWriteCli(args)
    case 'rename':
      return cmdRenameCli(args)
    case 'dump':
      return cmdDumpCli(args)
    default:
      return out(`未知命令: ${command}`, 2)
  }
}

/**
 * CLI 主入口：解析 → 执行 → 打印。
 * @param {string[]} argv 不含 node 与脚本名的参数
 * @returns {Promise<number>} 退出码（0 成功 / 2 用户与库错误 / 1 内部错误）
 */
export async function runCli(argv = process.argv.slice(2)) {
  let parsed
  try {
    parsed = parseArgv(argv)
  } catch (e) {
    if (!(e instanceof UsageError)) throw e
    const usage = e.usage ? `${e.usage}\n` : ''
    process.stderr.write(`${usage}${PROG}: error: ${e.message}\n`)
    return 2
  }
  if (parsed.help) {
    process.stdout.write(`${parsed.helpText}\n`)
    return 0
  }

  let result
  try {
    result = await runCommand(parsed.command, parsed.args)
  } catch (e) {
    process.stderr.write(`${errorLine(e)}\n`)
    return exitCodeOf(e)
  }

  if (result.err) process.stderr.write(result.err.endsWith('\n') ? result.err : `${result.err}\n`)
  if (result.text !== undefined && result.text !== null) {
    process.stdout.write(`${result.text}\n`)
  }
  return Number.isInteger(result.code) ? result.code : 0
}
