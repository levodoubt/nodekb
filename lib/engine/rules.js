/**
 * rules —— 库自己的规矩（`.nodekb/rules.json`）。
 *
 * 为什么需要它：每个项目对知识库都有一套「我们这儿这么写」的约定——ros2 库要求
 * 「只有 doc/ 与 lessons/ 允许展开引用，且目标必须是 fact:*，其余目录写反引号纯文本」，
 * 还定了「单文件 4KB、doc 12KB」。这些以前只能写在各自的 README 里靠人守，
 * 或者由项目自己写脚本 gate。写进库里的规则文件之后，`kb_diag` 就能照着查。
 *
 * 设计原则：
 * - 没有 rules.json 的库行为完全不变（默认零配置、零告警）；
 * - 只做「声明式检查」，不做自动改写：违规报 warning 附文件行号，改不改由人和模型决定；
 * - 关键词少而明确：`refStyle`（引用风格）、`limits.bytes`（文件体积）、
 *   `advice.excludeDirs`（按 advice code 排除目录）、`layout.sentenceLine`（一句一行）。
 *
 * ```json
 * {
 *   "refStyle": { "default": "plain", "doc": "expand", "lessons": "expand" },
 *   "limits": { "bytes": { "default": 12288, "lessons": 4096 } },
 *   "advice": { "excludeDirs": { "merge-fragments": ["git-history"] } },
 *   "layout": { "sentenceLine": { "default": false, "doc": true } }
 * }
 * ```
 *
 * refStyle 的取值：
 * - `expand`：允许 `[[node="…"]]`；`[[tscl="…"]]` 只允许指向 `fact:` 开头的定义
 *   （不许把随手写的常量散在各处展开）。
 * - `plain`：不许写 `[[…]]` 引用，要写就写反引号里的纯文本（TID 仍然可读，只是不建链接）。
 *
 * 目录键：文件相对库根的第一段目录名（`doc`、`lessons`、…）；库根下的散文件用 `.`。
 */

import fs from 'node:fs'
import path from 'node:path'
import { codeRegions, makeFenceTracker } from './parse.js'

export const RULES_FILE = 'rules.json'
export const REF_STYLES = ['plain', 'expand']
export const ADVICE_CODES = ['merge-fragments','long-body','long-file','long-subtree','long-entry']

/** 文件相对路径 → 规则里的目录键（第一段目录；库根文件是 `.`） */
export function rulesDirKey(rel) {
  const p = String(rel || '').split(path.sep).join('/')
  const i = p.indexOf('/')
  return i < 0 ? '.' : p.slice(0, i)
}

function bad(code, message) {
  return { code, message }
}

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** 校验一条库根相对 POSIX 目录：规范化（反斜杠→斜杠、去尾斜杠），拒绝绝对路径/../空段/. */
export function normalizeRuleDir(input) {
  if (typeof input !== 'string') return { ok: false, why: '必须是非空字符串' }
  let s = input.replace(/\\/g, '/')
  while (s.endsWith('/')) s = s.slice(0, -1)
  if (!s) return { ok: false, why: '必须是非空字符串' }
  if (s.startsWith('/') || /^[A-Za-z]:\//.test(s) || /^[A-Za-z]:$/.test(s)) {
    return { ok: false, why: '不能是绝对路径' }
  }
  const parts = s.split('/')
  for (const part of parts) {
    if (part === '..') return { ok: false, why: '不能含 .. 段' }
    if (part === '' || part === '.') return { ok: false, why: '不能含空段或 . 段' }
  }
  return { ok: true, dir: parts.join('/') }
}

/**
 * 读库的规则文件。不存在 → `{ rules: null }`（零配置）；写坏了 → problems 里带一条，
 * 不抛异常（规则文件本身坏掉不该让整个库读不了）。
 * @returns {{ file: string|null, rules: object|null, problems: object[] }}
 */
export function loadRules(libRoot) {
  const out = { file: null, rules: null, problems: [] }
  if (!libRoot) return out
  const file = path.join(libRoot, RULES_FILE)
  if (!fs.existsSync(file)) return out
  out.file = file

  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    out.problems.push(bad('rules-invalid', `${RULES_FILE} 不是合法 JSON，本库的规矩未生效：${e.message}`))
    return out
  }
  if (!isPlainObject(raw)) {
    out.problems.push(
      bad('rules-invalid', `${RULES_FILE} 顶层必须是对象（形如 {"refStyle":{…},"limits":{…},"advice":{…},"layout":{…}}）`),
    )
    return out
  }

  const rules = {}
  for (const key of Object.keys(raw)) {
    if (key !== 'refStyle' && key !== 'limits' && key !== 'advice' && key !== 'layout' && key !== 'search') {
      out.problems.push(
        bad('rules-unknown', `${RULES_FILE} 里的未知字段「${key}」被忽略（只认 refStyle / limits / advice / layout / search）`),
      )
    }
  }

  if (raw.refStyle !== undefined) {
    if (!isPlainObject(raw.refStyle)) {
      out.problems.push(bad('rules-invalid', `${RULES_FILE} 的 refStyle 必须是对象：{"default":"plain","doc":"expand"}`))
    } else {
      const style = {}
      for (const [dir, val] of Object.entries(raw.refStyle)) {
        if (!REF_STYLES.includes(val)) {
          out.problems.push(
            bad('rules-invalid', `${RULES_FILE} 的 refStyle.${dir} 只能是 ${REF_STYLES.join(' / ')}：「${val}」`),
          )
          continue
        }
        style[dir === '' ? '.' : dir] = val
      }
      rules.refStyle = style
    }
  }

  if (raw.limits !== undefined) {
    const bytes = raw.limits && typeof raw.limits === 'object' ? raw.limits.bytes : undefined
    if (isPlainObject(raw.limits) && Object.keys(raw.limits).some((k) => k !== 'bytes')) {
      out.problems.push(bad('rules-unknown', `${RULES_FILE} 的 limits 只认 bytes，其余字段被忽略`))
    }
    if (bytes !== undefined) {
      if (!isPlainObject(bytes)) {
        out.problems.push(bad('rules-invalid', `${RULES_FILE} 的 limits.bytes 必须是对象：{"default":12288,"doc":4096}`))
      } else {
        const limits = {}
        for (const [dir, val] of Object.entries(bytes)) {
          if (!Number.isFinite(val) || val <= 0) {
            out.problems.push(bad('rules-invalid', `${RULES_FILE} 的 limits.bytes.${dir} 必须是正数：「${val}」`))
            continue
          }
          limits[dir === '' ? '.' : dir] = val
        }
        rules.limits = { bytes: limits }
      }
    }
  }

  if (raw.advice !== undefined) {
    if (!isPlainObject(raw.advice)) {
      out.problems.push(
        bad('rules-invalid', `${RULES_FILE} 的 advice 必须是对象：{"excludeDirs":{"merge-fragments":["git-history"]}}`),
      )
    } else {
      for (const k of Object.keys(raw.advice)) {
        if (k !== 'excludeDirs' && k !== 'reading') {
          out.problems.push(bad('rules-unknown', `${RULES_FILE} 的 advice 只认 excludeDirs / reading，其余字段被忽略`))
        }
      }
      if (raw.advice.reading !== undefined) {
        const reading = {}
        if (!isPlainObject(raw.advice.reading)) out.problems.push(bad('rules-invalid','advice.reading 必须是对象'))
        else for (const [key,val] of Object.entries(raw.advice.reading)) {
          if (key === 'onWrite' && typeof val === 'boolean') reading.onWrite = val
          else if (key === 'onWrite') out.problems.push(bad('rules-invalid','advice.reading.onWrite 仅接受布尔值'))
          else if (['bodyChars','fileChars','subtreeChars','entryChars'].includes(key) && Number.isSafeInteger(val) && val > 0) reading[key] = val
          else out.problems.push(bad('rules-invalid','advice.reading.'+key+' 未知或不是正整数'))
        }
        rules.advice = {reading}
      }
      if (raw.advice.excludeDirs !== undefined) {
        if (!isPlainObject(raw.advice.excludeDirs)) {
          out.problems.push(
            bad('rules-invalid', `${RULES_FILE} 的 advice.excludeDirs 必须是对象：{"merge-fragments":["git-history"]}`),
          )
        } else {
          const exclude = {}
          for (const [code, dirs] of Object.entries(raw.advice.excludeDirs)) {
            if (!ADVICE_CODES.includes(code)) {
              out.problems.push(
                bad('rules-unknown', `${RULES_FILE} 的 advice.excludeDirs 只认 ${ADVICE_CODES.join(' / ')}，忽略「${code}」`),
              )
              continue
            }
            if (!Array.isArray(dirs)) {
              out.problems.push(
                bad(
                  'rules-invalid',
                  `${RULES_FILE} 的 advice.excludeDirs.${code} 必须是目录数组（POSIX 相对库根的路径，如 ["git-history"]）：「${JSON.stringify(dirs)}」`,
                ),
              )
              continue
            }
            const list = []
            for (const item of dirs) {
              const n = normalizeRuleDir(item)
              if (!n.ok) {
                out.problems.push(
                  bad(
                    'rules-invalid',
                    `${RULES_FILE} 的 advice.excludeDirs.${code} 的目录「${typeof item === 'string' ? item : JSON.stringify(item)}」不合法：要库根相对的 POSIX 目录，不能是绝对路径、..、空段或空字符串`,
                  ),
                )
                continue
              }
              if (!list.includes(n.dir)) list.push(n.dir)
            }
            exclude[code] = list
          }
          if (Object.keys(exclude).length) rules.advice = { ...rules.advice, excludeDirs: exclude }
        }
      }
    }
  }

  if (raw.layout !== undefined) {
    if (!isPlainObject(raw.layout)) {
      out.problems.push(
        bad('rules-invalid', `${RULES_FILE} 的 layout 必须是对象：{"sentenceLine":{"default":false,"doc":true}}`),
      )
    } else {
      for (const k of Object.keys(raw.layout)) {
        if (k !== 'sentenceLine') {
          out.problems.push(bad('rules-unknown', `${RULES_FILE} 的 layout 只认 sentenceLine，其余字段被忽略`))
        }
      }
      if (raw.layout.sentenceLine !== undefined) {
        if (!isPlainObject(raw.layout.sentenceLine)) {
          out.problems.push(
            bad('rules-invalid', `${RULES_FILE} 的 layout.sentenceLine 必须是对象：{"default":false,"doc":true}`),
          )
        } else {
          const sentenceLine = {}
          for (const [dir, val] of Object.entries(raw.layout.sentenceLine)) {
            if (dir === '' || dir === '.' || dir === '..' || dir.includes('/') || dir.includes('\\')) {
              out.problems.push(
                bad(
                  'rules-invalid',
                  `${RULES_FILE} 的 layout.sentenceLine 的目录键「${dir}」必须是顶层目录名（不能含路径分隔符、. 或 ..）`,
                ),
              )
              continue
            }
            if (typeof val !== 'boolean') {
              out.problems.push(
                bad(
                  'rules-invalid',
                  `${RULES_FILE} 的 layout.sentenceLine.${dir} 只能是 true / false（true 要求一句一行）：「${JSON.stringify(val)}」`,
                ),
              )
              continue
            }
            sentenceLine[dir] = val
          }
          if (Object.keys(sentenceLine).length) rules.layout = { sentenceLine }
        }
      }
    }
  }

  // 一条规则都没落下来时，把 problems 交回去就够了
  if (raw.search !== undefined) {
    const search = {}
    const invalid = key => out.problems.push(bad('rules-invalid', 'rules.json 检索配置无效：' + key))
    if (!isPlainObject(raw.search)) invalid('search')
    else for (const [key,entries] of Object.entries(raw.search)) {
      if (!['aliases','roles'].includes(key) || !isPlainObject(entries)) {
        invalid('search.' + key)
        continue
      }
      const map = Object.create(null)
      for (const [name,v] of Object.entries(entries)) {
        const valid = key === 'aliases'
          ? Array.isArray(v) && v.length > 0 && v.length <= 8 &&
            v.every(t => typeof t === 'string' && t.trim() && t.length <= 100)
          : ['history','navigation','doc','todo','lessons'].includes(v)
        if (!valid || !name.trim() || name.length > 256) invalid(key + '.' + name)
        else map[name] = v
      }
      search[key] = map
    }
    rules.search = search
  }

  out.rules = Object.keys(rules).length ? rules : null
  return out
}

/** 本文件适用的引用风格；没声明就是 null（不检查） */
function styleFor(rules, dirKey) {
  const style = rules && rules.refStyle
  if (!style) return null
  if (style[dirKey] !== undefined) return style[dirKey]
  return style.default ?? null
}

/** 本文件的体积上限；没声明就是 null */
export function bytesFor(rules, dirKey) {
  const bytes = rules && rules.limits && rules.limits.bytes
  if (!bytes) return null
  if (bytes[dirKey] !== undefined) return bytes[dirKey]
  if (bytes['.'] !== undefined) return bytes['.']
  return bytes.default ?? null
}

/** 本目录是否声明「一句一行」；没声明就是 false */
export function sentenceLineFor(rules, dirKey) {
  const sl = rules && rules.layout && rules.layout.sentenceLine
  if (!sl) return false
  if (sl[dirKey] !== undefined) return sl[dirKey] === true
  return sl.default === true
}

/** 按 advice code 取排除了的目录列表（库根相对 POSIX） */
export function excludedAdviceDirs(rules, code) {
  const ex = rules && rules.advice && rules.advice.excludeDirs
  if (!ex) return []
  const list = ex[code]
  return Array.isArray(list) ? list : []
}

/** 把一行的行内代码抹成等长空格（围栏由调用方跳过） */
function blankInline(line) {
  const regions = codeRegions(line)
  if (!regions.length) return line
  let out = ''
  let cursor = 0
  for (const [a, b] of regions) {
    if (a < cursor || a >= line.length) continue
    out += line.slice(cursor, a) + ' '.repeat(b - a)
    cursor = Math.min(b, line.length)
  }
  return out + line.slice(cursor)
}

const NODE_REF = /\[\[node\s*=\s*"([^"]+)"\]\]/g
const TSCL_REF = /\[\[tscl\s*=\s*"([^"]+)"\]\]/g

// ── 一句一行（sentenceLine）检查器 ──────────────────────────────────────────
// 判据：同一段里，上一行结尾不是句子边界（句末标点/冒号/硬换行/结构性边界），
// 下一行仍是该段的正文续行 → 警告上一行。只报 warning，不改文。
// 豁免（无法可靠判定的语法一律整块跳过，避免误报）：
//   围栏代码、行内代码、YAML front matter、$$ 数学块、`<tscl>` 定义块、
//   标题、表格（含分隔行相邻的行）、列表项及其缩进续行、缩进代码、
//   引用块的标签行（`> **标签**：`）、HTML 块、<node>/<tscl> 标签行、
//   跨行链接/括号（方括号或圆括号未闭合时整行豁免）、行尾两空格/反斜杠硬换行。

const SENTENCE_END = /[。！？!?…]$/
const TRAIL_CLOSERS = /["'”’」』）)\]】*_~`]/

// 把行内 Markdown 链接/图片替换为链接文字（支持目标含成对括号或尖括号）
function stripInlineLinks(s) {
  let out = ''
  let i = 0
  while (i < s.length) {
    const open = s.indexOf('](', i)
    if (open === -1) {
      out += s.slice(i)
      break
    }
    let b = open - 1
    while (b >= i && s[b] !== '[') b--
    if (b < i) {
      out += s.slice(i, open + 2)
      i = open + 2
      continue
    }
    let j = open + 2
    while (j < s.length && (s[j] === ' ' || s[j] === '\t')) j++
    let destEnd = -1
    if (s[j] === '<') {
      const k = s.indexOf('>', j + 1)
      if (k !== -1) {
        let m = k + 1
        const skipWs = () => {
          while (m < s.length && /\s/.test(s[m])) m++
        }
        skipWs()
        if (s[m] === '"' || s[m] === "'") {
          const quote = s[m]
          m++
          while (m < s.length && s[m] !== quote) {
            if (s[m] === '\\') m++
            m++
          }
          if (s[m] === quote) m++
          skipWs()
        } else if (s[m] === '(') {
          let depth = 1
          m++
          while (m < s.length && depth > 0) {
            if (s[m] === '\\') {
              m += 2
              continue
            }
            if (s[m] === '(') depth++
            else if (s[m] === ')') depth--
            m++
          }
          skipWs()
        }
        if (s[m] === ')') destEnd = m
      }
    } else {
      let depth = 1
      for (let k = j; k < s.length; k++) {
        const ch = s[k]
        if (ch === '\\') {
          k++
          continue
        }
        if (ch === '(') depth++
        else if (ch === ')') {
          depth--
          if (depth === 0) {
            destEnd = k
            break
          }
        }
      }
    }
    if (destEnd === -1) {
      out += s.slice(i, open + 2)
      i = open + 2
      continue
    }
    const altStart = b > i && s[b - 1] === '!' ? b - 1 : b
    out += s.slice(i, altStart) + s.slice(b + 1, open)
    i = destEnd + 1
  }
  return out
}

function endsSentence(line) {
  const raw = String(line || '')
  if (/\\$/.test(raw) || / {2,}$/.test(raw)) return true
  let s = blankInline(raw)
  // 行内 Markdown 链接按「链接文字」判定句末，目的地地址不参与
  s = stripInlineLinks(s)
  s = s.replace(/(?:<[^>]*>\s*)+$/, '').trimEnd()
  if (!s) return true
  // 去掉结尾的闭合引号/括号/强调符号再判句末
  let changed = true
  while (changed) {
    changed = false
    const t = s.replace(/\s+$/, '')
    if (t && TRAIL_CLOSERS.test(t[t.length - 1])) {
      s = t.slice(0, -1).replace(/\s+$/, '')
      changed = true
    }
  }
  if (!s) return true
  if (SENTENCE_END.test(s)) return true
  if (/\.\.\.$/.test(s)) return true
  if (/:$/.test(s) || /：$/.test(s)) return true
  if (/\.$/.test(s)) return true
  return false
}

function stripQuote(line) {
  let m = /^\s{0,3}(?:>\s?)+/.exec(line)
  const quoted = !!m
  const inner = m ? line.slice(m[0].length) : line
  return { quoted, inner }
}

const HEADING_RE = /^\s{0,3}#{1,6}(?:\s+|$)/
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/
const LIST_RE = /^\s{0,3}(?:[-*+]|\d+[.)])\s+/
const LABEL_RE = /^(\*\*|__)[^*_]+(\*\*|__)\s*[:：]?\s*$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/
const HTML_BLOCK_RE = /^<(pre|script|style|table|details|div|section|article|aside|header|footer|nav|main|figure|figcaption|ul|ol|p|form|fieldset|iframe|svg|canvas|textarea|select|video|audio)\b/i
const HTML_TAG_LINE_RE = /^<\/?[A-Za-z][^>]*>\s*$/
const NODE_TAG_RE = /^<\/?node\b/
const TSCL_TAG_RE = /^<\/?tscl\b/

function isExemptLine(line) {
  const t = line.trim()
  if (!t) return true
  if (HEADING_RE.test(line) || HR_RE.test(line)) return true
  if (LIST_RE.test(line) || LABEL_RE.test(t)) return true
  if (/^\s{4,}/.test(line) || /^\t/.test(line)) return true
  if (HTML_TAG_LINE_RE.test(t) || NODE_TAG_RE.test(t) || TSCL_TAG_RE.test(t)) return true
  if (t.startsWith('$$')) return true
  return false
}

/**
 * 扫描一个文件的“句内换行”。返回 [{code,message}]（warning）。
 */
export function checkSentenceLines(text, relPosix, dirKey) {
  const lines = String(text || '').split('\n')
  const warnings = []
  // 预标表格行：分隔行 + 上下相邻含 | 的连续行
  const tableLines = new Set()
  const fenceMark = makeFenceTracker()
  let preTsclOpen = false
  for (let i = 0; i < lines.length; i++) {
    const innerLine = stripQuote(lines[i]).inner
    if (preTsclOpen) {
      if (/^\s*<\/tscl>\s*$/.test(innerLine)) preTsclOpen = false
      continue
    }
    const st = fenceMark(innerLine)
    if (st !== 'outside') continue
    if (/^\s*<tscl\b/.test(innerLine)) {
      const rest = innerLine.slice(innerLine.indexOf('<tscl') + 5)
      if (!/<\/tscl>/.test(rest)) preTsclOpen = true
      continue
    }
    if (/^\s*<\/tscl>\s*$/.test(innerLine)) continue
    if (!TABLE_SEP_RE.test(lines[i])) continue
    tableLines.add(i)
    for (let j = i - 1; j >= 0 && lines[j].includes('|') && lines[j].trim() !== ''; j--) {
      tableLines.add(j)
    }
    for (let j = i + 1; j < lines.length && lines[j].includes('|') && lines[j].trim() !== ''; j++) {
      tableLines.add(j)
    }
  }

  const fenceOf = makeFenceTracker()
  // YAML front matter：首行 --- 到下一个 --- 整块豁免
  const hasFrontMatter = lines.length > 0 && /^\uFEFF?---\s*$/.test(lines[0])
  let frontMatterOpen = hasFrontMatter
  let frontMatterFirst = hasFrontMatter
  let tsclOpen = false
  let htmlBlock = null // { endRe }
  let mathOpen = false
  let listBlock = false
  let linkDepth = 0
  let prev = null // {lineNo, text, quoted}

  const emit = (lineNo, nextNo) => {
    warnings.push({
      code: 'rules-sentence-line',
      message: `${relPosix} 第 ${lineNo} 行：本行结尾不是句子边界，下一行仍在同一段内（rules.json 的 layout.sentenceLine 要求一句一行）`,
    })
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const lineNo = i + 1
    const trimmed = raw.replace(/^\uFEFF/, '').trim()
    const q = stripQuote(raw)

    if (frontMatterOpen && frontMatterFirst) {
      frontMatterFirst = false
      prev = null
      continue
    }
    if (frontMatterOpen) {
      if (/^---\s*$/.test(raw.trim())) frontMatterOpen = false
      prev = null
      continue
    }

    if (tsclOpen) {
      if (/^\s*<\/tscl>\s*$/.test(q.inner)) tsclOpen = false
      prev = null
      continue
    }

    const fstate = fenceOf(q.inner)
    if (fstate !== 'outside') {
      prev = null
      listBlock = false
      continue
    }

    if (htmlBlock) {
      if (htmlBlock.endRe.test(raw)) htmlBlock = null
      prev = null
      continue
    }

    if (mathOpen) {
      if (trimmed.endsWith('$$')) mathOpen = false
      prev = null
      continue
    }

    if (tableLines.has(i)) {
      prev = null
      listBlock = false
      continue
    }

    if (!trimmed) {
      prev = null
      listBlock = false
      linkDepth = 0
      continue
    }

    // <tscl> 定义块整块豁免
    if (/^\s*<tscl\b/.test(q.inner)) {
      const rest = q.inner.slice(q.inner.indexOf('<tscl') + 5)
      if (!/<\/tscl>/.test(rest)) tsclOpen = true
      prev = null
      continue
    }
    if (/^\s*<\/tscl>\s*$/.test(q.inner)) {
      prev = null
      continue
    }

    // HTML 块 / 注释
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) htmlBlock = { endRe: /-->/ }
      prev = null
      continue
    }
    const hm = HTML_BLOCK_RE.exec(trimmed)
    if (hm && !NODE_TAG_RE.test(trimmed) && !TSCL_TAG_RE.test(trimmed)) {
      const tag = hm[1].toLowerCase()
      if (!new RegExp(`</${tag}\\s*>`, 'i').test(trimmed) && !trimmed.endsWith('/>')) {
        htmlBlock = { endRe: new RegExp(`</${tag}\\s*>`, 'i') }
      }
      prev = null
      continue
    }

    // 数学块
    if (trimmed === '$$') {
      mathOpen = true
      prev = null
      continue
    }
    if (trimmed.startsWith('$$') && !trimmed.endsWith('$$')) {
      mathOpen = true
      prev = null
      continue
    }
    if (trimmed.startsWith('$$') && trimmed.endsWith('$$')) {
      prev = null
      continue
    }

    const inner = q.inner
    const innerTrim = inner.trim()

    // 引用块空行（>）视为段落边界
    if (!innerTrim) {
      prev = null
      continue
    }

    // 块内结构行：标题 / 列表 / 标签 / 分隔线 / 表格
    if (
      HEADING_RE.test(inner) ||
      HR_RE.test(inner) ||
      LIST_RE.test(inner) ||
      LABEL_RE.test(innerTrim) ||
      HTML_TAG_LINE_RE.test(innerTrim) ||
      NODE_TAG_RE.test(innerTrim) ||
      TSCL_TAG_RE.test(innerTrim) ||
      isExemptLine(inner)
    ) {
      listBlock = LIST_RE.test(inner) || listBlock ? LIST_RE.test(inner) : false
      prev = null
      continue
    }

    // 列表续行 / 缩进内容块：整块豁免
    if (listBlock) {
      prev = null
      continue
    }

    // 跨行链接/括号：方括号或圆括号不闭合时整行豁免，直到闭合
    const masked = blankInline(inner)
    const sqOpen = (masked.match(/\[/g) || []).length
    const sqClose = (masked.match(/\]/g) || []).length
    const pOpen = (masked.match(/\(/g) || []).length
    const pClose = (masked.match(/\)/g) || []).length
    const net = sqOpen - sqClose + pOpen - pClose
    if (linkDepth > 0 || net > 0) {
      linkDepth = Math.max(0, linkDepth + net)
      prev = null
      continue
    }
    linkDepth = 0

    // 正文行
    if (prev && prev.quoted === q.quoted) {
      if (!endsSentence(prev.text)) emit(prev.lineNo, lineNo)
    }
    if (endsSentence(inner)) prev = null
    else prev = { lineNo, text: inner, quoted: q.quoted }
  }

  return warnings
}

/**
 * @param {Map<string, object>} nodes openLibrary 的结果
 * @param {{refStyle?:object, limits?:object, advice?:object, layout?:object}|null} rules loadRules().rules
 * @param {string} libRoot 库根（`.nodekb`）
 * @returns {{warnings: object[], rewritten: []}} —— 只有 warnings，名字对齐 diag 其它检查
 */
export function checkRules(nodes, rules, libRoot) {
  const warnings = []
  if (!rules || !libRoot) return warnings

  for (const node of nodes.values()) {
    if (node.kind !== 'file') continue
    const abs = String(node.source || '').split('#')[0]
    if (!abs) continue
    const rel = path.relative(libRoot, abs)
    if (!rel || rel.startsWith('..')) continue
    const dirKey = rulesDirKey(rel)
    const relPosix = rel.split(path.sep).join('/')

    const style = styleFor(rules, dirKey)
    const sentenceLine = sentenceLineFor(rules, dirKey)
    let text = null
    const readText = () => {
      if (text !== null) return text
      try {
        text = fs.readFileSync(abs, 'utf8')
      } catch {
        text = ''
      }
      return text
    }

    if (style) {
      const t = readText()
      if (t) {
        const fenceOf = makeFenceTracker()
        const lines = t.split('\n')
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]
          if (fenceOf(line) !== 'outside') continue
          const masked = blankInline(line)
          if (!masked.includes('[[')) continue

          for (const m of masked.matchAll(NODE_REF)) {
            if (style === 'plain') {
              warnings.push({
                code: 'rules-ref-style',
                message: `${relPosix} 第 ${i + 1} 行：本目录（${dirKey}）按 rules.json 要求写纯文本引用，不能用 [[node="…"]]（${m[1]}）`,
              })
            }
          }
          for (const m of masked.matchAll(TSCL_REF)) {
            if (style === 'plain') {
              warnings.push({
                code: 'rules-ref-style',
                message: `${relPosix} 第 ${i + 1} 行：本目录（${dirKey}）按 rules.json 要求写纯文本引用，不能用 [[tscl="…"]]（${m[1]}）`,
              })
            } else if (style === 'expand' && !m[1].startsWith('fact:')) {
              warnings.push({
                code: 'rules-ref-style',
                message: `${relPosix} 第 ${i + 1} 行：rules.json 规定本目录只能展开 fact:* 定义，[[tscl="${m[1]}"]] 不是`,
              })
            }
          }
        }
      }
    }

    if (sentenceLine) {
      const t = readText()
      if (t) {
        for (const w of checkSentenceLines(t, relPosix, dirKey)) warnings.push(w)
      }
    }

    const limit = bytesFor(rules, dirKey)
    if (limit) {
      let size = 0
      try {
        size = fs.statSync(abs).size
      } catch {
        size = 0
      }
      if (size > limit) {
        warnings.push({
          code: 'rules-file-size',
          message: `${relPosix} ${(size / 1024).toFixed(1)} KB，超过 rules.json 给本目录（${dirKey}）定的 ${(limit / 1024).toFixed(1)} KB——拆成几个文件，或把这条规则改掉`,
        })
      }
    }
  }

  return warnings
}
