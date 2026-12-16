/**
 * mcp_tools —— MCP tools/list 的清单与 inputSchema（11 个工具）。
 *
 * 工具 name 与 inputSchema 保留迁移契约；当前 description 以此文件为准。
 * 与旧 Python 清单的刻意差异由 test/mcp.test.mjs 的 DIFF_PATHS 显式记录。
 */

export const TOOLS = [
  {
    "name": "kb_list",
    "description": "列出当前可用的 nodekb 知识库（注册表 + 工作区默认库）。建库前/不确定该传什么 kb 时先用它。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "text",
            "json"
          ],
          "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。"
        }
      }
    }
  },
  {
    "name": "kb_read",
    "description": "读知识库的一个节点。长节点用 offset/limit 分窗读；find= 只回命中行。format=\"json\" 可提供结构化字段（tid/source/lines/chars）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "text",
            "json"
          ],
          "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。"
        },
        "target": {
          "type": "string",
          "description": "节点 TID 或其唯一前缀；也可以是 <tscl id> 定义的名字（回定义体、定义处、被谁引用）。空字符串或 \".\" 表示库根。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        },
        "mode": {
          "type": "string",
          "enum": [
            "subtree",
            "node",
            "toc",
            "raw"
          ],
          "description": "subtree（默认，整支投影）| node（仅本节点）| toc（目录视图）| raw（元信息+原文）"
        },
        "maxlen": {
          "type": "integer",
          "description": "整支渲染的字符上限，默认 50000；传 0 表示不限。超限不再报错，而是截断并在结尾给出续读用的 offset。"
        },
        "offset": {
          "type": "integer",
          "description": "从第几行开始（1 起）。mode=node 时按「本节点正文行」；mode=subtree 时按「渲染结果的第几行」。返回头会写明两种坐标。"
        },
        "limit": {
          "type": "integer",
          "description": "最多返回多少行（1 起算窗口长度）。不传 = 到末尾（仍受 maxlen 约束）。"
        },
        "find": {
          "type": "string",
          "description": "只找这个词，返回命中行（文件行号 + 行文本，最多 20 处），不返回正文。整串没中时按词退让（每个词都要出现、不限顺序）。"
        },
        "depth": {
          "type": "integer",
          "description": "mode=toc 时往下展开几层，默认 2；0 = 只列本节点。有子节的节点会报「整支 N 字符」。"
        },
        "include_hidden": {
          "type": "boolean",
          "description": "是否读取归档节点：默认 false。始终可以按 TID 直接读归档节点。"
        }
      },
      "required": [
        "target"
      ]
    }
  },
  {
    "name": "kb_search",
    "description": "检索知识库（中文 2-gram + 多词加权 + 子串兜底）。建议先 kb_search 拿 tid 再 kb_read。命中行里 tid 是稳定句柄、ref 才是真正命中的节点（可能更具体）。片段经过渲染：[[tscl=\"x\"]] 已嵌成它的值。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "text",
            "json"
          ],
          "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。"
        },
        "query": {
          "type": "string",
          "description": "检索词或自然语言问句。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        },
        "type": {
          "type": "string",
          "description": "只保留该类型的节点（如 doc / todo / lessons）。"
        },
        "limit": {
          "type": "integer",
          "description": "返回条数上限，默认 10。"
        },
        "offset": {
          "type": "integer",
          "description": "跳过前 N 条，用于翻页。"
        },
        "snippet": {
          "type": "integer",
          "description": "命中片段窗口字符数，默认 240。"
        },
        "lines": {
          "type": "boolean",
          "description": "每个命中节点再给最多 3 条行级命中（文件行号 + 该行文本）。默认关闭。"
        },
        "include_hidden": {
          "type": "boolean",
          "description": "是否搜索归档节点：默认 false。"
        }
      },
      "required": [
        "query"
      ]
    }
  },
  {
    "name": "kb_diag",
    "description": "结构自检，errors = 真损坏（必修，exit_code 2）；warnings = 疑似漂移，默认不算失败；advice = 改进建议，不影响退出码。建议写完 md 就跑一次。format=\"json\" 时不抛异常，成败看 exit_code。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "text",
            "json"
          ],
          "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        },
        "strict": {
          "type": "boolean",
          "description": "严格模式：把 warnings 也算失败。"
        }
      }
    }
  },
  {
    "name": "kb_backlinks",
    "description": "反查：谁引用了这个 id（节点 TID 或 <tscl> 定义 id）。建议改 TID 或删节点前先跑。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "format": {
          "type": "string",
          "enum": [
            "text",
            "json"
          ],
          "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。"
        },
        "target": {
          "type": "string",
          "description": "节点 TID 或其唯一前缀；也可以是 <tscl id> 定义的名字。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        }
      },
      "required": [
        "target"
      ]
    }
  },
  {
    "name": "kb_rename",
    "description": "重命名 md 文件或 tscl 定义，并改写全库真实引用；围栏与行内代码里的示例不动。文件改名重写 [[…]] 与 <node> 的 tid=/name=/parent= 属性，写前重读，并发改动的文件跳过不覆盖。定义改名用 target=tscl:定义ID，只改定义 id 与精确的 [[tscl]]/旧语法引用；写盘前统一预检，并发变化时零写入，部分落盘会标 partial 且不自动快照。改名后运行自检并返回 error。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "文件节点的 TID（如 kb_read toc 里的 doc:03-x），或相对路径 doc/03-x.md；定义改名写 tscl:定义ID（如 tscl:fact:old）。"
        },
        "new_name": {
          "type": "string",
          "description": "新文件名（.md 可省略）。只能是库内同目录的文件名，不能带目录分隔符或 `..`。定义改名时是完整新定义 ID（不 slugify、不换目录、不迁移前缀）。"
        },
        "dry_run": {
          "type": "boolean",
          "description": "true = 只报「会改哪些引用」，不动文件。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        }
      },
      "required": [
        "target",
        "new_name"
      ]
    }
  },
  {
    "name": "kb_write",
    "description": "写库并立刻自检。写前会校验 TID 与 <node> 规范（四道静默损坏拦截：CRLF 归一、标签成对、小写 .md 路径、段写入幂等）。mode=append（追加，不存在则建）| replace（整篇）| create（只新建）| node（就地改一个 <node> 块；target 也可以是 `##` 段节点的 TID）| def（就地改一个 <tscl> 定义体；target 是定义 ID）。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "库内相对路径（如 lessons/xxx.md；不带扩展名时按 .md 补）或节点 TID。mode=node 时收 <node> 的 TID 或 `##` 段节点 TID。文件节点的 TID 会拒绝——整篇正文改用相对路径 + mode=replace。段内已有 <node>/<tscl> 或更深标题时会拒绝。mode=def 时是定义 ID（如 fact:version）。"
        },
        "content": {
          "type": "string",
          "description": "要写入的 Markdown。node 模式下是节点正文；def 模式下是定义体本身（不含 <tscl> 开闭标签）。CRLF 会归一成 LF、落盘按原文件的换行写回。"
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
          "description": "默认：路径→append，TID→node。create 遇到已存在会报错，避免覆盖。def 收定义 ID：只替换 <tscl> 开闭标签之间的正文，标签外的前后文字与文件换行原样保留。"
        },
        "allow_hidden": {
          "type": "boolean",
          "description": "要改归档（隐藏）内容才传 true：按 TID 写归档节点、或按路径写进 .hidden/ 目录，都默认拒绝。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        }
      },
      "required": [
        "target",
        "content"
      ]
    }
  },
  {
    "name": "kb_hide",
    "description": "把节点归档（隐藏）或取消归档：传 target 归档，传 unhide 恢复。文件/文件夹整份搬进同目录 .hidden/（文件夹是整棵搬，TID 与引用都不变）；段/<node> 正文搬进 .hidden/ 的归档文档。用来处理「做完但还有留档价值」的东西；彻底不要就用删除，别归档。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "target": {
          "type": "string",
          "description": "要归档的节点：TID（文件、文件夹、`##` 段节点、`<node>` 显式节点都可以）或库内相对路径（.md 或目录）。"
        },
        "unhide": {
          "type": "string",
          "description": "反向操作：要取消归档的节点（TID 或路径），把隐藏节点恢复可见。文件夹可以传原路径，也可以传归档后的 `.hidden/` 位置。与 target 二选一。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        }
      }
    }
  },
  {
    "name": "kb_init",
    "description": "建 .nodekb 骨架（幂等，已有的不覆盖）：默认铺 doc/ lessons/ todo/ index/entry.md + 落位约定。dir 是**库目录本身**（通常 .nodekb）；传上级目录会被拒（目录里已有 README.md/doc/ 时），不会把骨架散进项目根。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dir": {
          "type": "string",
          "description": "库目录本身（相对 cwd，默认 .nodekb）。别传上级目录。"
        },
        "parts": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "要铺的目录组，缺省则按默认全铺。README.md 与 diag_ignore.json 总是铺。"
        }
      }
    }
  },
  {
    "name": "kb_register",
    "description": "把一个已存在的 .nodekb 库登记进当前项目的 kb_registry.json，之后就能用库名访问它。只写项目内文件。建库请用 kb_init。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "dir": {
          "type": "string",
          "description": "库所在目录（含 .nodekb 的那一层）；绝对路径或相对 cwd。也可以直接传 .nodekb 目录。"
        },
        "name": {
          "type": "string",
          "description": "库名，缺省取目录名。"
        },
        "hidden": {
          "type": "boolean",
          "description": "登记但不在 kb_list 里突出显示（给别名用）。"
        }
      },
      "required": [
        "dir"
      ]
    }
  },
  {
    "name": "kb_vcs_status",
    "description": "库内嵌 git 的最近几条快照与未提交改动（写入/改名成功后自动快照）。要看更早历史用 `git -C <库目录> log`；git 不可用时只说明不报错。",
    "inputSchema": {
      "type": "object",
      "properties": {
        "count": {
          "type": "integer",
          "description": "要看几条快照，默认 5，最多 50。"
        },
        "kb": {
          "type": "string",
          "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。"
        }
      }
    }
  }
]
