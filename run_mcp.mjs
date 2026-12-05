#!/usr/bin/env node
/**
 * NodeKB MCP Server 入口：`node run_mcp.mjs`。
 *
 * - 只走 stdio（JSON-RPC 2.0，一行一条），stdout 只写协议消息，日志走 stderr；
 * - 不依赖 cwd / PYTHONPATH / npm install：模块路径全是相对 import，Node 18+ 直接跑；
 * - 客户端断开（EOF）后进程正常退出，退出码 0。
 *
 * 客户端配置示例（DSH / Claude Desktop 的 mcpServers）：
 *   { "command": "node", "args": ["D:/path/to/nodekb/run_mcp.mjs"] }
 */

import { serve } from './lib/mcp_server.js'

const log = (msg) => process.stderr.write(`[nodekb-mcp] ${msg}\n`)

serve({ log })
  .then((code) => {
    process.exitCode = code
  })
  .catch((e) => {
    log(`启动失败: ${e && e.stack ? e.stack : e}`)
    process.exitCode = 1
  })
