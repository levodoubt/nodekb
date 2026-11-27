"""NodeKB MCP Server（stdio，JSON-RPC 2.0，零依赖手写）。

md 即库：无持久化状态，每次调用实时解析技能目录。11 个工具（与 DSH 插件对齐）：
  kb_list / kb_read / kb_search / kb_diag / kb_backlinks /
  kb_rename / kb_write / kb_hide / kb_init / kb_register / kb_vcs_status

写路径有四道静默损坏拦截 + 写后自检；快照全自动（成功写入/改名/读取后），
git 护栏保证只有目录本身叫 .nodekb 才自动提交。

运行：python -m kb.mcp_server（或 run_mcp.py，无依赖）。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Optional

from . import commands, defs as defs_mod, diag as diag_mod, hide as hide_mod, mdlib, advice as advice_mod, vcs, write as write_mod, rename as rename_mod, scaffold as scaffold_mod


def _locate(kb: Optional[str]) -> tuple[str, dict, list]:
    """kb（库名或路径）→ (nodekb 目录, nodes, problems)。"""
    nodekb = commands.lib_dir_of(kb, None)
    problems: list = []
    nodes = mdlib.parse_library(nodekb, problems)
    return nodekb, nodes, problems


def _lib_root_str(kb: Optional[str]) -> Optional[str]:
    try:
        return commands.lib_dir_of(kb, None)
    except (KeyError, ValueError):
        return None


def _tools() -> list[dict]:
    kb_param = {
        "type": "string",
        "description": "库：名字（注册表里的名字）或目录路径（技能目录或其 .nodekb）。省略则用工作区默认库。",
    }
    format_param = {
        "type": "string", "enum": ["text", "json"],
        "description": "text（默认）给散文；json 给结构化字段（可用于条件判断，省去解析）。",
    }
    return [
        {
            "name": "kb_list",
            "description": "列出当前可用的 nodekb 知识库（注册表 + 工作区默认库）。建库前/不确定该传什么 kb 时先用它。",
            "inputSchema": {"type": "object", "properties": {"format": format_param}},
        },
        {
            "name": "kb_read",
            "description": "读知识库的一个节点。长节点用 offset/limit 分窗读；find= 只回命中行。format=\"json\" 可提供结构化字段（tid/source/lines/chars）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "format": format_param,
                    "target": {"type": "string", "description": "节点 TID 或其唯一前缀；也可以是 <tscl id> 定义的名字（回定义体、定义处、被谁引用）。空字符串或 \".\" 表示库根。"},
                    "kb": kb_param,
                    "mode": {"type": "string", "enum": ["subtree", "node", "toc", "raw"],
                             "description": "subtree（默认，整支投影）| node（仅本节点）| toc（目录视图）| raw（元信息+原文）"},
                    "maxlen": {"type": "integer", "description": "整支渲染的字符上限，默认 50000；传 0 表示不限。超限不再报错，而是截断并在结尾给出续读用的 offset。"},
                    "offset": {"type": "integer", "description": "从第几行开始（1 起）。mode=node 时按「本节点正文行」；mode=subtree 时按「渲染结果的第几行」。返回头会写明两种坐标。"},
                    "limit": {"type": "integer", "description": "最多返回多少行（1 起算窗口长度）。不传 = 到末尾（仍受 maxlen 约束）。"},
                    "find": {"type": "string", "description": "只找这个词，返回命中行（文件行号 + 行文本，最多 20 处），不返回正文。整串没中时按词退让（每个词都要出现、不限顺序）。"},
                    "depth": {"type": "integer", "description": "mode=toc 时往下展开几层，默认 2；0 = 只列本节点。有子节的节点会报「整支 N 字符」。"},
                    "include_hidden": {"type": "boolean", "description": "是否读取归档节点：默认 false。始终可以按 TID 直接读归档节点。"},
                },
                "required": ["target"],
            },
        },
        {
            "name": "kb_search",
            "description": "检索知识库（中文 2-gram + 多词加权 + 子串兜底）。建议先 kb_search 拿 tid 再 kb_read。命中行里 tid 是稳定句柄、ref 才是真正命中的节点（可能更具体）。片段经过渲染：[[tscl=\"x\"]] 已嵌成它的值。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "format": format_param,
                    "query": {"type": "string", "description": "检索词或自然语言问句。"},
                    "kb": kb_param,
                    "type": {"type": "string", "description": "只保留该类型的节点（如 doc / todo / lessons）。"},
                    "limit": {"type": "integer", "description": "返回条数上限，默认 10。"},
                    "offset": {"type": "integer", "description": "跳过前 N 条，用于翻页。"},
                    "snippet": {"type": "integer", "description": "命中片段窗口字符数，默认 240。"},
                    "lines": {"type": "boolean", "description": "每个命中节点再给最多 3 条行级命中（文件行号 + 该行文本）。默认关闭。"},
                    "include_hidden": {"type": "boolean", "description": "是否搜索归档节点：默认 false。"},
                },
                "required": ["query"],
            },
        },
        {
            "name": "kb_diag",
            "description": "结构自检，errors = 真损坏（必修，exit_code 2）；warnings = 疑似漂移，默认不算失败；advice = 改进建议，不影响退出码。建议写完 md 就跑一次。format=\"json\" 时不抛异常，成败看 exit_code。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "format": format_param,
                    "kb": kb_param,
                    "strict": {"type": "boolean", "description": "严格模式：把 warnings 也算失败。"},
                },
            },
        },
        {
            "name": "kb_backlinks",
            "description": "反查：谁引用了这个 id（节点 TID 或 <tscl> 定义 id）。建议改 TID 或删节点前先跑。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "format": format_param,
                    "target": {"type": "string", "description": "节点 TID 或其唯一前缀；也可以是 <tscl id> 定义的名字。"},
                    "kb": kb_param,
                },
                "required": ["target"],
            },
        },
        {
            "name": "kb_rename",
            "description": "重命名 md 文件并改写全库指向它的引用（[[…]] 与 <node> 的 tid=/name=/parent= 属性）。写前重读校验，别人刚改过的文件跳过不覆盖。改名后会跑一次自检并把 error 带回执。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": {"type": "string", "description": "文件节点的 TID（如 kb_read toc 里的 doc:03-x），或相对路径 doc/03-x.md。"},
                    "new_name": {"type": "string", "description": "新文件名（.md 可省略）。只能是库内同目录的文件名，不能带目录分隔符或 `..`。"},
                    "dry_run": {"type": "boolean", "description": "true = 只报「会改哪些引用」，不动文件。"},
                    "kb": kb_param,
                },
                "required": ["target", "new_name"],
            },
        },
        {
            "name": "kb_write",
            "description": "写库并立刻自检。写前会校验 TID 与 <node> 规范（四道静默损坏拦截：CRLF 归一、标签成对、小写 .md 路径、段写入幂等）。mode=append（追加，不存在则建）| replace（整篇）| create（只新建）| node（就地改一个 <node> 块；target 也可以是 `##` 段节点的 TID）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": {"type": "string", "description": "库内相对路径（如 lessons/xxx.md；不带扩展名时按 .md 补）或节点 TID。mode=node 时收 <node> 的 TID 或 `##` 段节点 TID。文件节点的 TID 会拒绝——整篇正文改用相对路径 + mode=replace。段内已有 <node>/<tscl> 或更深标题时会拒绝。"},
                    "content": {"type": "string", "description": "要写入的 Markdown。node 模式下是节点正文。CRLF 会归一成 LF、落盘按原文件的换行写回。"},
                    "mode": {"type": "string", "enum": ["append", "replace", "create", "node"],
                             "description": "默认：路径→append，TID→node。create 遇到已存在会报错，避免覆盖。"},
                    "allow_hidden": {"type": "boolean", "description": "要改归档（隐藏）内容才传 true：按 TID 写归档节点、或按路径写进 .hidden/ 目录，都默认拒绝。"},
                    "kb": kb_param,
                },
                "required": ["target", "content"],
            },
        },
        {
            "name": "kb_hide",
            "description": "把节点归档（隐藏）或取消归档：传 target 归档，传 unhide 恢复。文件/文件夹整份搬进同目录 .hidden/（文件夹是整棵搬，TID 与引用都不变）；段/<node> 正文搬进 .hidden/ 的归档文档。用来处理「做完但还有留档价值」的东西；彻底不要就用删除，别归档。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "target": {"type": "string", "description": "要归档的节点：TID（文件、文件夹、`##` 段节点、`<node>` 显式节点都可以）或库内相对路径（.md 或目录）。"},
                    "unhide": {"type": "string", "description": "反向操作：要取消归档的节点（TID 或路径），把隐藏节点恢复可见。文件夹可以传原路径，也可以传归档后的 `.hidden/` 位置。与 target 二选一。"},
                    "kb": kb_param,
                },
            },
        },
        {
            "name": "kb_init",
            "description": "建 .nodekb 骨架（幂等，已有的不覆盖）：默认铺 doc/ lessons/ todo/ index/entry.md + 落位约定。dir 是**库目录本身**（通常 .nodekb）；传上级目录会被拒（目录里已有 README.md/doc/ 时），不会把骨架散进项目根。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "dir": {"type": "string", "description": "库目录本身（相对 cwd，默认 .nodekb）。别传上级目录。"},
                    "parts": {"type": "array", "items": {"type": "string"},
                              "description": "要铺的目录组，缺省则按默认全铺。README.md 与 diag_ignore.json 总是铺。"},
                },
            },
        },
        {
            "name": "kb_register",
            "description": "把一个已存在的 .nodekb 库登记进当前项目的 kb_registry.json，之后就能用库名访问它。只写项目内文件。建库请用 kb_init。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "dir": {"type": "string", "description": "库所在目录（含 .nodekb 的那一层）；绝对路径或相对 cwd。也可以直接传 .nodekb 目录。"},
                    "name": {"type": "string", "description": "库名，缺省取目录名。"},
                    "hidden": {"type": "boolean", "description": "登记但不在 kb_list 里突出显示（给别名用）。"},
                },
                "required": ["dir"],
            },
        },
        {
            "name": "kb_vcs_status",
            "description": "库内嵌 git 的最近几条快照与未提交改动（写入/改名/读取成功后自动快照）。要看更早历史用 `git -C <库目录> log`；git 不可用时只说明不报错。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "count": {"type": "integer", "description": "要看几条快照，默认 5，最多 50。"},
                    "kb": kb_param,
                },
            },
        },
    ]


def _structured(args: dict, value: dict) -> dict:
    """format='json' 时把结构化返回值原样给出（只去掉人读的 text 字段）。"""
    if args.get("format") != "json" or not value:
        return {"content": [{"type": "text", "text": value.get("text", "")}], "isError": False}
    rest = {k: v for k, v in value.items() if k != "text"}
    return {"content": [{"type": "text", "text": json.dumps(rest, ensure_ascii=False, indent=2)}], "isError": False}


def _call_kb_list(args: dict) -> dict:
    reg = commands.load_registry()
    lines = ["可用于 kb_* 工具的 nodekb 库："]
    rows = []
    for name, info in reg.items():
        path = info.get("path", "")
        exists = os.path.isdir(os.path.join(path, ".nodekb"))
        rows.append({"name": name, "path": path, "exists": exists})
        if not exists:
            continue
        origin = "  （项目注册表）"
        lines.append(f"- {name}  {path}{origin}")
    # 工作区默认库（cwd/.nodekb）
    ws_default = os.path.join(os.getcwd(), ".nodekb")
    if os.path.isdir(ws_default):
        lines.append(f"- （工作区默认）  {os.getcwd()}")
        rows.append({"name": "（工作区默认）", "path": os.getcwd(), "exists": True})
    dead = [r for r in rows if not r["exists"]]
    if dead:
        lines.append(f"（另有 {len(dead)} 条登记指向不存在的路径，已隐藏：{', '.join(r['name'] for r in dead)}）")
    if len(lines) == 1:
        lines.append("  （无）在工作区建 .nodekb/ 并放 md 文件，或先调 kb_init。")
    text = "\n".join(lines)
    return _structured(args, {"text": text, "libs": rows})


def _call_kb_read(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    target = str(args.get("target") or "").strip() or "root"
    mode = args.get("mode") or ("toc" if args.get("toc") else "raw" if args.get("raw") else "node" if args.get("node") else "subtree")
    maxlen = commands.DEFAULT_MAXLEN if args.get("maxlen") is None else (int(args["maxlen"]) or 0)
    defs = defs_mod.collect_defs(nodes)[0]
    ctx = {"defs": defs, "lib_root": nodekb}
    opts = {
        "node": mode == "node", "raw": mode == "raw", "toc": mode == "toc",
        "maxlen": maxlen,
        "offset": int(args.get("offset") or 0),
        "limit": int(args.get("limit") or 0),
        "find": args.get("find") or "",
        "depth": args.get("depth"),
        "include_hidden": bool(args.get("include_hidden")),
        "defs": defs, "lib_root": nodekb,
    }
    res = commands.read(nodes, target, opts)
    prefix = _warn_prefix(problems)
    value = {
        "kb": args.get("kb") or "（工作区默认）", "mode": mode, "target": target,
        "chars": len(res["text"]), "text": prefix + res["text"], "code": res["code"],
    }
    for k in ("tid", "find", "hits", "loose", "def"):
        if k in res:
            value[k] = res[k]
    if mode == "subtree" and res["code"] == 0 and "tid" not in res:
        value["tid"] = target
    if res["code"] != 0:
        return {"content": [{"type": "text", "text": res["text"]}], "isError": True}
    return _structured(args, value)


def _warn_prefix(problems: list) -> str:
    if not problems:
        return ""
    return (f"⚠ 库有 {len(problems)} 处 TID 冲突，已跳过冲突项：\n  - "
            + "\n  - ".join(problems[:5]) + "\n\n")


def _call_kb_search(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    defs = defs_mod.collect_defs(nodes)[0]
    result = commands.search(
        nodes, str(args.get("query") or ""),
        type_=args.get("type"),
        limit=int(args.get("limit", 10)),
        offset=int(args.get("offset") or 0),
        snippet=int(args.get("snippet", 240)),
        defs=defs, lib_root=nodekb,
        lines=bool(args.get("lines")),
        include_hidden=bool(args.get("include_hidden")),
    )
    body = commands.format_search(args.get("query", ""), result)
    if result["total"] > result["count"]:
        body += (f"\n\n（共 {result['total']} 条，已返回 {result['count']} 条；"
                 f"还有 {result['total'] - result['count']} 条，用 offset={result['offset'] + result['count']} 继续翻）")
    return _structured(args, {**result, "text": _warn_prefix(problems) + body})


def _call_kb_diag(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    defs, def_problems = defs_mod.collect_defs(nodes)
    adv = advice_mod.compute_advice(nodes, defs, nodekb)
    report, code = diag_mod.diag(nodes, problems=problems, strict=bool(args.get("strict")),
                                 lib_root=Path(nodekb), defs=defs, advice=adv,
                                 def_problems=def_problems)
    value = {**report, "kb": args.get("kb") or "（工作区默认）", "text": json.dumps(report, ensure_ascii=False, indent=2)}
    if code != 0 and args.get("format") != "json":
        return {"content": [{"type": "text", "text": value["text"]}], "isError": True}
    return _structured(args, value)


def _call_kb_backlinks(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    defs = defs_mod.collect_defs(nodes)[0]
    result = commands.backlinks(nodes, str(args.get("target") or "").strip(), defs)
    return _structured(args, {**result, "kb": args.get("kb") or "（工作区默认）"})


def _post_write_check(nodekb: str, kb_name: Optional[str]) -> tuple[int, int, list, list, str]:
    """写/改名后的统一编排：重解析 → diag → errors>0 不快照。返回 (errs, warns, errors, warnings, snap)。"""
    errors: list = []
    warnings: list = []
    errs = warns = 1
    try:
        problems: list = []
        nodes = mdlib.parse_library(nodekb, problems)
        defs, def_problems = defs_mod.collect_defs(nodes)
        report, _code = diag_mod.diag(nodes, problems=problems, lib_root=Path(nodekb), defs=defs,
                                      def_problems=def_problems)
        errors = report["errors"]
        warnings = report["warnings"]
        errs, warns = len(errors), len(warnings)
        snap = vcs.maybe_autosnap(nodekb) or ""
        if errs and not snap:
            return errs, warns, errors, warnings, ""
        return errs, warns, errors, warnings, snap
    except Exception as e:  # 写后解析失败也算 error
        return errs, warns, [f"写后解析失败: {e}"], [], ""


def _call_kb_write(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    res = write_mod.write_into(nodekb, nodes, str(args.get("target") or ""),
                               str(args.get("content") or ""), str(args.get("mode") or ""),
                               allow_hidden=bool(args.get("allow_hidden")))
    errs, warns, errors, warnings, snap = _post_write_check(nodekb, args.get("kb"))
    lines = [f"已写入 {res['rel']}（{res['bytes']} 字节，mode={res['mode']}" + ("，新建文件）" if res.get("created") else "）")]
    if res.get("tid"):
        lines.append(f"节点: {res['tid']}")
    if snap:
        lines.append(f"快照: {snap}")
    elif errs:
        lines.append("未快照：写后自检有 error，修好后的下一次写入会一并快照")
    lines.append(f"库状态: {_node_count(nodekb)} 节点，{errs} error / {warns} warning")
    if errors:
        lines.append("需要修:\n" + "\n".join("  ✗ " + e for e in errors[:6]))
    if warnings:
        lines.append("提示:\n" + "\n".join("  ! " + w for w in warnings[:4]))
    return _structured(args, {"text": "\n".join(lines), "path": res["rel"], "mode": res["mode"],
                              "snapshot": snap, "errors": errs, "warnings": warns})


def _node_count(nodekb: str) -> int:
    try:
        return len(mdlib.parse_library(nodekb, []))
    except Exception:
        return 0


def _hide_check(nodekb: str) -> tuple:
    """归档/恢复后的统一编排：重解析 → diag → errors>0 不快照（与 kb_hide 工具契约一致）。"""
    errors: list = []
    warnings: list = []
    try:
        problems: list = []
        nodes = mdlib.parse_library(nodekb, problems)
        defs, def_problems = defs_mod.collect_defs(nodes)
        report, _code = diag_mod.diag(nodes, problems=problems, lib_root=Path(nodekb), defs=defs,
                                      def_problems=def_problems)
        errors = report["errors"]
        warnings = report["warnings"]
        errs, warns = len(errors), len(warnings)
        snap = "" if errs else (vcs.maybe_autosnap(nodekb) or "")
        return errs, warns, errors, warnings, snap, report
    except Exception as e:  # 归档后解析失败也算 error
        return 1, 0, [f"归档后解析失败: {e}"], [], "", {"node_count": 0}


def _call_kb_hide(args: dict) -> dict:
    unhide = str(args.get("unhide") or "").strip()
    target = str(args.get("target") or "").strip()
    if not unhide and not target:
        raise ValueError("没有参数：要归档传 target，要恢复传 unhide。")
    if unhide and target:
        raise ValueError("target 与 unhide 只能给一个：target 归档，unhide 恢复。")
    hidden = not unhide
    nodekb, nodes, _problems = _locate(args.get("kb"))
    res = hide_mod.set_hidden(nodekb, nodes, unhide or target, hidden)
    # 改标记后立刻重开解析，把「归档之后库还健康吗」当场答回来
    errs, warns, errors, warnings, snap, report = _hide_check(nodekb)
    lines = [f"{'已归档' if hidden else '已恢复'}: {res['tid']}（{res['rel']}，{res['kind']}）"]
    if res.get("archived_to"):
        lines.append(f"归档文档: {res['archived_to']}{'（新建）' if res.get('created') else ''}")
    if res.get("moved"):
        lines.append(f"移动: {res['moved']}")
    if res.get("renamed"):
        rn = res["renamed"]
        lines.append(f"TID 已改: {rn['from']} → {rn['to']}（段标题没有编号，位置序号会与后移的段冲突；想固定 TID 就给标题加个编号）")
    if res.get("oversize"):
        ov = res["oversize"]
        lines.append(f"超出上限: 这条正文本身 {ov['bytes']} 字节 > 该目录上限 {ov['limit']} 字节，已单独成文；单条不能拆（拆开就不是同一个节点），kb_diag 会对这份归档文档报体积 warning")
    if snap:
        lines.append(f"快照: {snap}")
    elif errs:
        lines.append("未快照：归档后自检有 error，修好后的下一次改动会一并快照")
    lines.append(f"库状态: {report.get('node_count', '?')} 节点，hidden {report.get('hidden_count', '?')}，{errs} error / {warns} warning")
    if errors:
        lines.append("需要修:\n" + "\n".join("  ✗ " + e for e in errors[:6]))
    if warnings:
        lines.append("提示:\n" + "\n".join("  ! " + w for w in warnings[:4]))
    return _structured(args, {"text": "\n".join(lines), "tid": res["tid"], "path": res["rel"],
                              "hidden": hidden, "snapshot": snap, "errors": errs})


def _call_kb_rename(args: dict) -> dict:
    nodekb, nodes, problems = _locate(args.get("kb"))
    dry_run = bool(args.get("dry_run"))
    report = rename_mod.rename_file_node(nodekb, nodes, str(args.get("target") or ""),
                                         str(args.get("new_name") or ""), dry_run=dry_run)
    head = _warn_prefix(problems) + rename_mod.format_rename(report)
    errs = warns = 0
    snap = ""
    rest: list = []
    if not dry_run and report.get("renamed"):
        errs, warns, errors, warnings, snap = _post_write_check(nodekb, args.get("kb"))
        rest.append(f"库状态: {_node_count(nodekb)} 节点，{errs} error / {warns} warning")
        if errors:
            rest.append("需要修:\n" + "\n".join("  ✗ " + e for e in errors[:6]))
        if warnings:
            rest.append("提示:\n" + "\n".join("  ! " + w for w in warnings[:4]))
        if errs and not snap:
            rest.append("未快照：自检有 error，修好后的下一次写入会一并快照")
    if snap:
        report["snapshot"] = snap
    lines = ([f"快照: {snap}"] if snap else []) + [head, *rest]
    return _structured(args, {**report, "kb": args.get("kb") or "（工作区默认）",
                              "errors": errs, "warnings": warns, "text": "\n".join(lines)})


def _call_kb_init(args: dict) -> dict:
    rel = str(args.get("dir") or "").strip() or ".nodekb"
    target = os.path.abspath(os.path.join(os.getcwd(), rel))
    if scaffold_mod.looks_like_existing_project(target):
        return {"content": [{"type": "text", "text": (
            "kb_init 的 dir 是**库目录本身**（通常就是 `.nodekb`），不是它的上级目录。\n"
            f"你传的 {target} 里已经有 README.md 或 doc/ 之类的目录了——在这里铺骨架会把文件散在项目根。\n"
            f"正确写法：dir={os.path.join(rel, '.nodekb')}（或直接用默认的 .nodekb）。"
        )}], "isError": True}
    if os.path.basename(target) != ".nodekb":
        return {"content": [{"type": "text", "text": (
            f"kb_init 的 dir 是**库目录本身**，目录名应叫 .nodekb（你传的: {target}）。\n"
            "正确写法：dir=.nodekb 或 dir=<技能目录>/.nodekb。"
        )}], "isError": True}
    res = scaffold_mod.scaffold(target, args.get("parts"))
    git_msg = vcs.init(res["nodekb"])
    lines = [f"库目录: {res['nodekb']}", f"版本控制: {git_msg}"]
    lines.append(
        (f"新建 {len(res['created'])} 个文件:\n" + "\n".join("  + " + f for f in res["created"]))
        if res["created"] else "没有新建文件（骨架已存在）"
    )
    if res["skipped"]:
        lines.append(f"跳过 {len(res['skipped'])} 个已存在文件: {'、'.join(res['skipped'])}")
    lines.append("")
    lines.append("下一步：把这次要记的东西用 kb_write 写进对应目录（先读 .nodekb/README.md 的落位表），写完 kb_diag 一遍。")
    lines.append("提示：文件名建议用 ASCII（中文标题写进 # 一级标题里），Windows 控制台显示中文路径会乱码。")
    return _structured(args, {"text": "\n".join(lines), "nodekb": res["nodekb"],
                              "created": res["created"], "skipped": res["skipped"]})


def _call_kb_register(args: dict) -> dict:
    raw = str(args.get("dir") or "").strip()
    if not raw:
        return {"content": [{"type": "text", "text": "dir 不能为空：传库所在目录（含 .nodekb 的那一层）"}], "isError": True}
    p = Path(os.path.abspath(raw))
    dir_ = p if p.name == ".nodekb" else p
    entry = commands.register_existing(str(dir_), args.get("name"), bool(args.get("hidden")))
    name = args.get("name") or dir_.name
    reg_file = os.path.join(os.getcwd(), "kb_registry.json")
    lines = [
        f"已登记: {name} → {entry['path']}",
        f"写入: {reg_file}",
        "之后可直接用 kb=\"" + name + "\"；这个文件建议随仓库一起提交，换台机器就能用。",
    ]
    return _structured(args, {"text": "\n".join(lines), "name": name, "dir": entry["path"], "file": reg_file})


def _call_kb_vcs_status(args: dict) -> dict:
    nodekb, _nodes, _problems = _locate(args.get("kb"))
    st = vcs.status(nodekb)
    n = int(args.get("count") or 5) or 5
    out = {"kb": args.get("kb") or "（工作区默认）", "nodekb": nodekb, **st, "history": []}
    if not st.get("repo"):
        out["text"] = (f"库未初始化 git（或系统没有 git）：{st.get('error')}。"
                       f"读取与检索不受影响；要历史快照请 kb_init 重建骨架，或手动 git init {nodekb}。")
        return _structured(args, out)
    out["history"] = vcs.history(nodekb, n)
    lines = [f"库（{nodekb}）"]
    if out["history"]:
        lines.append(f"最近 {len(out['history'])} 条快照:")
        lines += ["  " + l for l in out["history"]]
    else:
        lines.append(f"HEAD: {st.get('last_commit')}")
    if st.get("dirty"):
        lines.append(f"未提交改动: {st['changed']} 个文件")
        lines += ["  " + l for l in (st.get("pending") or [])]
    else:
        lines.append("未提交改动: 无")
    if not vcs.git_available():
        lines.append("（系统没有 git：快照已停用）")
    out["text"] = "\n".join(lines)
    return _structured(args, out)


def _call_tool(params: dict) -> dict:
    name = params.get("name")
    args = params.get("arguments") or {}
    try:
        if name == "kb_list":
            return _call_kb_list(args)
        if name == "kb_read":
            return _call_kb_read(args)
        if name == "kb_search":
            return _call_kb_search(args)
        if name == "kb_diag":
            return _call_kb_diag(args)
        if name == "kb_backlinks":
            return _call_kb_backlinks(args)
        if name == "kb_write":
            return _call_kb_write(args)
        if name == "kb_hide":
            return _call_kb_hide(args)
        if name == "kb_rename":
            return _call_kb_rename(args)
        if name == "kb_init":
            return _call_kb_init(args)
        if name == "kb_register":
            return _call_kb_register(args)
        if name == "kb_vcs_status":
            return _call_kb_vcs_status(args)
        return {"content": [{"type": "text", "text": f"未知工具: {name}"}], "isError": True}
    except Exception as e:  # 兜底：不让 server 崩溃
        return {"content": [{"type": "text", "text": f"错误: {e}"}], "isError": True}


def _handle_request(msg: dict) -> Optional[dict]:
    method = msg.get("method")
    if method == "initialize":
        return {
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "nodekb", "version": "0.3.0"},
            }
        }
    if method in ("notifications/initialized", "notifications/cancelled"):
        return None
    if method == "tools/list":
        return {"result": {"tools": _tools()}}
    if method == "tools/call":
        return {"result": _call_tool(msg.get("params") or {})}
    return {"error": {"code": -32601, "message": f"未知方法: {method}"}, "id": msg.get("id")}


def serve() -> int:
    # Windows 下强制 UTF-8：客户端以 UTF-8 收发，Python 默认 locale 编码会乱码
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        resp = _handle_request(msg)
        if resp is not None:
            resp.setdefault("jsonrpc", "2.0")
            resp.setdefault("id", msg.get("id"))
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


def main(argv: list[str] | None = None) -> int:
    return serve()


if __name__ == "__main__":
    sys.exit(main())
