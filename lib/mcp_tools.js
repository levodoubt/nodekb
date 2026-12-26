/**
 * mcp_tools —— MCP tools/list 的清单与 inputSchema（11 个工具）。
 *
 * 工具 name 与 inputSchema 保留迁移契约；当前 description 以此文件为准。
 * 与旧 Python 清单的刻意差异由 test/mcp.test.mjs 的 DIFF_PATHS 显式记录。
 */

const KB_PARAM = {"type":"string","description":"库名或目录路径（含 .nodekb 或其本身），默认工作区库。"}
const FORMAT_PARAM = {"type":"string","enum":["text","json"],"description":"默认 text。需结构化字段时用 json。"}

export const TOOLS = [
  {
    "name": "kb_list",
    "description": "列出可用库和工作区默认库。库名不明时先查。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": FORMAT_PARAM
      }
    }
  },
  {
    "name": "kb_read",
    "description": "按标识读取正文、浏览目录或查找命中行。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": FORMAT_PARAM,
        "target": {
          "type": "string",
          "description": "搜索结果的 ref、TID、唯一前缀或定义 ID。库根用 . 或空串。"
        },
        "kb": KB_PARAM,
        "mode": {
          "type": "string",
          "enum": [
            "subtree",
            "node",
            "toc",
            "raw",
            "auto"
          ],
          "description": "推荐 auto 按需返回正文或目录。默认 subtree 展开整支，node 仅本节点，toc 目录，raw 原文和元信息。"
        },
        "cursor": {
          "type": "string",
          "description": "仅 auto 续读，其他参数不变。"
        },
        "maxlen": {
          "type": "integer",
          "description": "字符上限，auto 默认 1200，其他默认 50000，0 不限。"
        },
        "offset": {
          "type": "integer",
          "description": "起始行从 1 计，subtree 按渲染行，node/auto 按正文行。"
        },
        "limit": {
          "type": "integer",
          "description": "最多返回行数。"
        },
        "find": {
          "type": "string",
          "description": "仅返回命中行。"
        },
        "depth": {
          "type": "integer",
          "description": "toc 展开层数，默认 2，0 仅自身。"
        },
        "include_hidden": {
          "type": "boolean",
          "description": "含归档。按 TID 直读归档无需开启。"
        }
      },
      "required": [
        "target"
      ]
    }
  },
  {
    "name": "kb_search",
    "description": "搜索知识库。片段不足时将 ref 传给 kb_read，持久引用用 JSON 中的 tid。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": FORMAT_PARAM,
        "scope": {
          "type": "string",
          "description": "仅 ranked，限定子树 TID。"
        },
        "profile": {
          "type": "string",
          "enum": [
            "legacy",
            "compact",
            "ranked"
          ],
          "description": "推荐 ranked 按相关性排序，compact 保留原序。省略为 legacy。"
        },
        "query": {
          "type": "string",
          "description": "关键词或问题。"
        },
        "kb": KB_PARAM,
        "type": {
          "type": "string",
          "description": "按节点类型过滤，如 doc。"
        },
        "limit": {
          "type": "integer",
          "description": "条数，默认 3（legacy 10）。"
        },
        "offset": {
          "type": "integer",
          "description": "跳过命中条数。"
        },
        "snippet": {
          "type": "integer",
          "description": "片段字符数，默认 100（legacy 240）。"
        },
        "lines": {
          "type": "boolean",
          "description": "每项最多显示 3 条命中行。"
        },
        "include_hidden": {
          "type": "boolean",
          "description": "含归档，默认否。"
        }
      },
      "required": [
        "query"
      ]
    }
  },
  {
    "name": "kb_diag",
    "description": "全库结构自检。直接编辑文件后或需要完整报告时用。errors 必修，程序判断用 JSON 的 exit_code。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "profile": {
          "type": "string",
          "enum": [
            "reading"
          ],
          "description": "reading 附加按文件统计的阅读成本。"
        },
        "scope": {
          "type": "string",
          "description": "仅限定阅读统计，传完整 TID。结构检查仍覆盖全库。"
        },
        "limit": {
          "type": "integer",
          "minimum": 1,
          "maximum": 20,
          "description": "每页文件数，默认 5。"
        },
        "cursor": {
          "type": "string",
          "description": "阅读统计续页，其他参数不变。"
        },
        "include_hidden": {
          "type": "boolean",
          "description": "阅读统计含归档。"
        },
        "format": FORMAT_PARAM,
        "kb": KB_PARAM,
        "strict": {
          "type": "boolean",
          "description": "警告也算失败。"
        }
      }
    }
  },
  {
    "name": "kb_backlinks",
    "description": "查谁引用了指定节点或定义。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": FORMAT_PARAM,
        "target": {
          "type": "string",
          "description": "TID、唯一前缀或定义 ID。"
        },
        "kb": KB_PARAM
      },
      "required": [
        "target"
      ]
    }
  },
  {
    "name": "kb_rename",
    "description": "改文件名或定义 ID，联动改写库内引用。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "文件 TID、相对路径或 tscl:定义ID（如 tscl:fact:old）。"
        },
        "new_name": {
          "type": "string",
          "description": "同目录文件名（不含路径或 ..），或完整新定义 ID。"
        },
        "dry_run": {
          "type": "boolean",
          "description": "仅预览，不落盘。"
        },
        "kb": KB_PARAM
      },
      "required": [
        "target",
        "new_name"
      ]
    }
  },
  {
    "name": "kb_write",
    "description": "写入 Markdown 并自检。先看回执。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "库内相对路径（如 doc/api.md）、## 段或 <node> 的 TID，def 用完整定义 ID（如 fact:version）。文件 TID 不可写。"
        },
        "content": {
          "type": "string",
          "description": "Markdown。node 只改正文时省略标题，含子标题或嵌套标签的段不能局部改写。def 仅传定义体，不带标签。"
        },
        "mode": {
          "type": "string",
          "enum": [
            "append",
            "replace",
            "create",
            "node",
            "def"
          ],
          "description": "路径默认 append，节点默认 node。create 已存在则拒绝，replace 按路径整篇覆盖，def 替换定义体。"
        },
        "allow_hidden": {
          "type": "boolean",
          "description": "显式允许改归档，默认拒绝。"
        },
        "kb": KB_PARAM
      },
      "required": [
        "target",
        "content"
      ]
    }
  },
  {
    "name": "kb_hide",
    "description": "归档或恢复节点，target 和 unhide 必须二选一。目录会整棵移动。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "归档，传 TID 或库内路径。"
        },
        "unhide": {
          "type": "string",
          "description": "恢复，传 TID 或库内路径。"
        },
        "kb": KB_PARAM
      }
    }
  },
  {
    "name": "kb_init",
    "description": "创建知识库骨架，已有文件不覆盖。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dir": {
          "type": "string",
          "description": "库目录本身，默认 .nodekb，相对cwd。不要传父目录。"
        },
        "parts": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "要创建的目录组，默认全部。"
        }
      }
    }
  },
  {
    "name": "kb_register",
    "description": "把已有库登记到项目，同名覆盖，项目不可写时回退包内。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dir": {
          "type": "string",
          "description": "含 .nodekb 的父目录，相对 cwd 或绝对路径。"
        },
        "name": {
          "type": "string",
          "description": "默认取目录名。"
        },
        "hidden": {
          "type": "boolean",
          "description": "标记为隐藏别名，当前 MCP 列表仍显示。"
        }
      },
      "required": [
        "dir"
      ]
    }
  },
  {
    "name": "kb_vcs_status",
    "description": "查看库内 Git 快照和未提交改动。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "count": {
          "type": "integer",
          "description": "默认 5，最多 50。"
        },
        "kb": KB_PARAM
      }
    }
  }
]
