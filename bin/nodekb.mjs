#!/usr/bin/env node
/**
 * nodekb CLI 入口：`node bin/nodekb.mjs <命令>`（等价 `python -m kb <命令>`）。
 *
 * 具体解析与语义在 lib/cli.js；这里只负责把退出码交给进程。
 */

import { runCli } from '../lib/cli.js'

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = Number.isInteger(code) ? code : 0
  },
  (err) => {
    // runCli 已经把可预期错误翻成退出码；能走到这里说明兜底逻辑自己崩了
    process.stderr.write(`nodekb: ${err && err.stack ? err.stack : err}\n`)
    process.exitCode = 1
  },
)
