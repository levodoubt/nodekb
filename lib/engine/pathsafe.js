/**
 * pathsafe —— 路径真实边界工具。
 *
 * write.js 的落盘校验与 DSH notice.js 的 `.git/info/exclude` 写入共用这一份实现：
 * 先在词法层判断位置，再对库根与目标（或目标最深的已存在祖先）分别取 realpath，
 * 比较真实落点是否仍在库根真实边界内。符号链接、目录 junction 都以真实路径为准；
 * 无法解析（悬空链接、循环、权限错误）一律拒绝。
 */

import fs from 'node:fs'
import path from 'node:path'

function norm(p) {
  const abs = path.resolve(p)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

/** child 是否位于 parent 之内（含相等）。用 path.relative 判别，不依赖易撞前缀的 startsWith。 */
export function isInside(child, parent) {
  const rel = path.relative(norm(parent), norm(child))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}

/**
 * 沿符号链接解析 abs 的真实落点：已存在的部分用 realpath；
 * 不存在的尾部按词法拼回（新建文件不会因目标尚不存在而被误拒）。
 * 返回真实路径字符串；悬空链接、循环、权限错误等无法解析时返回 null。
 */
export function realPath(abs) {
  let cur = path.resolve(abs)
  const tail = []
  while (true) {
    try {
      fs.lstatSync(cur)
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        const parent = path.dirname(cur)
        if (parent === cur) return null
        tail.unshift(path.basename(cur))
        cur = parent
        continue
      }
      return null
    }
    let real
    try {
      real = fs.realpathSync.native(cur)
    } catch {
      return null
    }
    return tail.length ? path.join(real, ...tail) : real
  }
}

/**
 * 检查 abs 的真实落点是否位于 nodekb 的真实边界内。
 * @returns {{ok:true, real:string} | {ok:false, reason:'outside'|'unresolved', real?:string}}
 */
export function resolveInside(nodekb, abs) {
  const rootReal = realPath(nodekb)
  if (!rootReal) return { ok: false, reason: 'unresolved' }
  const real = realPath(abs)
  if (!real) return { ok: false, reason: 'unresolved' }
  if (!isInside(real, rootReal)) return { ok: false, reason: 'outside', real }
  return { ok: true, real }
}
