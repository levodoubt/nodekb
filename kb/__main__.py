"""NodeKB CLI 入口：python -m kb <命令>。

命令：read / search / diag / backlinks / write / rename / init / register / list / dump / vcs。
库 = 技能目录下 `.nodekb/`，实时解析，无持久化状态。
与 Node 版 bin/nodekb.mjs 同一套引擎语义，可用于对拍。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Optional

from . import commands, defs as defs_mod, mdlib, write as write_mod, rename as rename_mod, scaffold as scaffold_mod


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="kb", description="节点化项目知识库（md 即库）")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("read", help="读取：默认整支 / --node 单节点 / --toc 目录 / --raw 元信息")
    p.add_argument("target")
    g = p.add_mutually_exclusive_group()
    g.add_argument("--node", action="store_true", help="仅该节点内容")
    g.add_argument("--toc", action="store_true", help="目录视图（tid·标题·字符数）")
    p.add_argument("--raw", action="store_true", help="节点元信息（含 source 行号）")
    p.add_argument("--json", action="store_true")
    p.add_argument("--maxlen", type=int, default=commands.DEFAULT_MAXLEN,
                   help="整支渲染字符上限（0=不限；超限截断并给续读 offset）")
    p.add_argument("--offset", type=int, default=0, help="从第几行开始（1 起；node=本节点正文行，整支=渲染行）")
    p.add_argument("--limit", type=int, default=0, help="最多返回多少行")
    p.add_argument("--find", default="", help="只回命中行（文件行号），整串没中按词退让")
    p.add_argument("--depth", type=int, default=None, help="--toc 展开层数（默认 2）")
    p.add_argument("--hidden", action="store_true", help="把归档（隐藏）节点也列出来（行尾标「· 隐藏」）")
    p.add_argument("--kb", default=None, help="库注册名或 .nodekb 路径（kb list 查看）")
    p.add_argument("--lib", default=None, help="技能目录或 .nodekb 路径")

    p = sub.add_parser("search", help="全文 / TID / 标题检索（中文自然语言可用）")
    p.add_argument("query")
    p.add_argument("--type")
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--offset", type=int, default=0, help="跳过前 N 条命中（配合 limit 分页续读）")
    p.add_argument("--snippet", type=int, default=240, help="片段窗口字符数（保留换行/缩进）")
    p.add_argument("--lines", action="store_true", help="每个命中节点再给最多 3 条行级命中")
    p.add_argument("--hidden", action="store_true", help="把归档（隐藏）节点也纳入检索（命中行尾标「（隐藏）」）")
    p.add_argument("--json", action="store_true")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("diag", help="自检：errors（真损坏）/ warnings（疑似漂移）/ advice（建议）三档")
    p.add_argument("--strict", action="store_true", help="严格模式：warnings 也视为失败")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("backlinks", help="反查：谁引用了这个 TID / <tscl> 定义")
    p.add_argument("target")
    p.add_argument("--json", action="store_true")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("write", help="写库（带校验）：append / replace / create / node 四种模式")
    p.add_argument("target", help="库内相对路径（不带 .md 时自动补）或节点 TID")
    p.add_argument("--content", default=None, help="要写入的内容（或用 --content-file）")
    p.add_argument("--content-file", default=None, help="从文件读 content（- 表示 stdin）")
    p.add_argument("--mode", default="", choices=["", "append", "replace", "create", "node"])
    p.add_argument("--allow-hidden", action="store_true",
                   help="目标节点是归档（隐藏）节点时默认拒绝写入；确认要改归档内容才加这个开关")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("rename", help="重命名文件节点并改写全库引用（--batch 批量改名）")
    p.add_argument("target", nargs="?", default=None, help="文件节点 TID 或相对路径")
    p.add_argument("new_name", nargs="?", default=None, help="新文件名（.md 可省略，只能同目录）")
    p.add_argument("--batch", default=None,
                   help="批量改名计划文件：[{\"target\":…,\"new_name\":…}]、{\"renames\":[…]} 或 [[\"a\",\"b\"],…]；"
                        "逐条重读库执行、中途失败即停并列出已完成")
    p.add_argument("--dry-run", action="store_true", help="只报会改哪些引用，不动文件")
    p.add_argument("--json", action="store_true")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("init", help="建 .nodekb 骨架（幂等）：doc/ lessons/ todo/ index/entry.md + 落位约定")
    p.add_argument("dir", nargs="?", default=".nodekb", help="库目录本身（默认 .nodekb）")
    p.add_argument("--parts", default=None, help="逗号分隔的目录组（如 doc,index）")

    p = sub.add_parser("register", help="把已存在的库登记进项目 kb_registry.json（不建库；建库用 init）")
    p.add_argument("lib_dir", help="技能目录（其下需已有 .nodekb）")
    p.add_argument("name", nargs="?", default=None, help="库名，缺省取目录名")

    p = sub.add_parser("list", help="列出已注册的库")
    p.add_argument("--json", action="store_true")

    p = sub.add_parser("dump", help="导出整库为渲染 md 树")
    p.add_argument("--out", required=True)
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    p = sub.add_parser("webui", help="启动只读本地 WebUI（人类可读界面，浏览器打开）")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8666)

    p = sub.add_parser("vcs", help="版本控制（.nodekb 内嵌 git）：init / status / log / commit")
    p.add_argument("action", choices=["init", "status", "log", "commit"])
    p.add_argument("--msg", default=None, help="commit 的提交信息（缺省 kb commit）")
    p.add_argument("--count", type=int, default=5, help="log 条数")
    p.add_argument("--kb", default=None)
    p.add_argument("--lib", default=None)

    return parser


def _load(args, problems: Optional[list] = None) -> dict:
    return commands.load_library(getattr(args, "kb", None), getattr(args, "lib", None), problems)


def _read_content(args) -> str:
    if args.content_file:
        if args.content_file == "-":
            return sys.stdin.read()
        return Path(args.content_file).read_text(encoding="utf-8")
    return args.content


def _as_rel(target) -> str:
    """`doc/a` 与 `doc/a.md` 等价（对齐 Node 版 cli.js 的 asRel：TID 原样，路径补 .md）。"""
    t = str(target or "")
    if not t or ":" in t:
        return t
    if ("/" in t or "\\" in t) and not t.lower().endswith(".md"):
        return t + ".md"
    return t


def _read_rename_plan(file: str) -> list:
    """批量改名的计划：`[{target,new_name}]` 或 `{"renames":[…]}`；也接受 `[["doc/a.md","b"]]`。"""
    try:
        raw = json.loads(Path(file).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise ValueError(f"读不了计划文件 {file}：{e}")
    if isinstance(raw, list):
        lst = raw
    elif isinstance(raw, dict) and isinstance(raw.get("renames"), list):
        lst = raw["renames"]
    else:
        raise ValueError('计划文件必须是数组，或 {"renames":[…]}')
    out = []
    for i, it in enumerate(lst):
        if isinstance(it, (list, tuple)):
            target = it[0] if len(it) > 0 else None
            new_name = it[1] if len(it) > 1 else None
        elif isinstance(it, dict):
            target = it.get("target") or it.get("from")
            new_name = it.get("new_name") or it.get("to")
        else:
            target = new_name = None
        if not target or not new_name:
            raise ValueError(f"计划第 {i + 1} 项缺 target / new_name")
        out.append({"target": str(target), "new_name": str(new_name)})
    return out


def _batch_error(e: Exception, reports: list, dry: bool, total: int) -> ValueError:
    """批量中途失败：列出已完成条目，方便人工判断从哪继续（与 Node 版 cli.js batchError 同构）。"""
    done = len(reports)
    head = f"{'演练' if dry else '执行'}到第 {done + 1} / {total} 条失败：{e}"
    note = ""
    if done:
        pairs = "、".join(f"{r.get('from')}→{r.get('to')}" for r in reports)
        note = f"（前 {done} 条{'演练' if dry else '已落盘'}：{pairs}）"
    return ValueError(head + note)


def main(argv: list[str] | None = None) -> int:
    # Windows 控制台默认 CP936，中文会乱码：强制 UTF-8 输出
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args(argv)
    try:
        if args.command == "register":
            entry = commands.register_existing(args.lib_dir, args.name)
            name = args.name or Path(args.lib_dir).resolve().name
            print(f"已登记: {name} -> {entry['path']}")
            print(f"写入: {Path.cwd() / 'kb_registry.json'}")
            return 0
        if args.command == "init":
            target = Path(args.dir).resolve()
            if scaffold_mod.looks_like_existing_project(str(target)):
                print("kb_init 的 dir 是**库目录本身**（通常就是 `.nodekb`），不是它的上级目录。\n"
                      f"你传的 {target} 里已经有 README.md 或 doc/ 之类的目录了。", file=sys.stderr)
                return 2
            if target.name != ".nodekb":
                print(f"kb_init 的 dir 目录名应叫 .nodekb（你传的: {target}）", file=sys.stderr)
                return 2
            parts = [p for p in (args.parts or "").split(",") if p] or None
            res = scaffold_mod.scaffold(str(target), parts)
            from . import vcs
            git_msg = vcs.init(res["nodekb"])
            print(f"库目录: {res['nodekb']}")
            print(f"版本控制: {git_msg}")
            print(f"新建 {len(res['created'])} 个文件" + (":" if res["created"] else "（骨架已存在）"))
            for f in res["created"]:
                print(f"  + {f}")
            for f in res["skipped"]:
                print(f"  跳过（已存在）: {f}")
            return 0
        if args.command == "list":
            reg = commands.load_registry()
            if args.json:
                print(json_dumps(reg))
                return 0
            if not reg:
                print("（无已注册的库）")
                return 0
            for name, info in sorted(reg.items()):
                print(f"{name}\t{info.get('path')}\t库根={info.get('path')}\\.nodekb")
            return 0
        if args.command == "webui":
            from . import webui

            return webui.main(host=args.host, port=args.port)
        if args.command == "vcs":
            text, code = commands.cmd_vcs(args.kb, args.lib, args.action, args.msg, args.count)
            print(text)
            return code
        problems: list = []
        nodes = _load(args, problems)
        if args.command == "read":
            text, code = commands.cmd_read(nodes, args.target, node=args.node,
                                           raw=args.raw, as_json=args.json, toc=args.toc,
                                           maxlen=args.maxlen, offset=args.offset,
                                           limit=args.limit, find=args.find, depth=args.depth,
                                           include_hidden=args.hidden)
        elif args.command == "search":
            text, code = commands.cmd_search(nodes, args.query, type_=args.type,
                                             limit=args.limit, as_json=args.json,
                                             offset=args.offset, snippet=args.snippet,
                                             lines=args.lines, include_hidden=args.hidden)
        elif args.command == "diag":
            text, code = commands.cmd_diag(nodes, problems, strict=args.strict)
        elif args.command == "backlinks":
            text, code = commands.cmd_backlinks(nodes, args.target, as_json=args.json)
        elif args.command == "write":
            nodekb = commands.lib_dir_of(args.kb, args.lib)
            res = write_mod.write_into(nodekb, nodes, args.target,
                                       _read_content(args), args.mode,
                                       allow_hidden=args.allow_hidden)
            lines = [f"已写入 {res['rel']}（{res['bytes']} 字节，mode={res['mode']}"
                     + ("，新建文件）" if res.get("created") else "）")]
            if res.get("tid"):
                lines.append(f"节点: {res['tid']}")
            # 写后自检 + 快照（与 MCP kb_write 同构；直接解析避免 load_library 提前 autosnap）
            from . import diag as diag_mod, advice as advice_mod, vcs

            fresh_problems: list = []
            fresh = mdlib.parse_library(nodekb, fresh_problems)
            defs = defs_mod.collect_defs(fresh)[0]
            report, _c = diag_mod.diag(fresh, problems=fresh_problems, lib_root=Path(nodekb), defs=defs)
            errs, warns = report["errors"], report["warnings"]
            snap = vcs.maybe_autosnap(nodekb) or ""
            if snap:
                lines.append(f"快照: {snap}")
            elif errs:
                lines.append("未快照：写后自检有 error，修好后的下一次写入会一并快照")
            lines.append(f"库状态: {len(fresh)} 节点，{len(errs)} error / {len(warns)} warning")
            for e in errs[:6]:
                lines.append(f"  ✗ {e}")
            for w in warns[:4]:
                lines.append(f"  ! {w}")
            text, code = "\n".join(lines), 0
        elif args.command == "rename":
            nodekb = commands.lib_dir_of(args.kb, args.lib)
            if args.batch:
                plan = _read_rename_plan(args.batch)
                if not plan:
                    raise ValueError("计划是空的")
                dry = args.dry_run
                reports: list = []
                try:
                    for item in plan:
                        # 逐条重新读库：前一条改过的引用就是后一条的输入
                        fresh = mdlib.parse_library(nodekb, [])
                        reports.append(rename_mod.rename_file_node(
                            nodekb, fresh, _as_rel(item["target"]), item["new_name"], dry_run=dry))
                except Exception as e:
                    raise _batch_error(e, reports, dry, len(plan))
                if args.json:
                    print(json.dumps({"kb": nodekb, "dry_run": dry, "count": len(reports),
                                      "reports": reports}, ensure_ascii=False, indent=2))
                    return 0
                lines = [f"{'将批量重命名' if dry else '已批量重命名'} {len(reports)} 个文件："]
                for r in reports:
                    extra = "（只改大小写）" if r.get("case_only") else ""
                    refs = sum(int(x.get("count") or 0) for x in (r.get("rewritten") or []))
                    lines.append(f"  {r['from']} → {r['to']}{extra}" + (f"  改引用 {refs} 处" if refs else ""))
                text, code = "\n".join(lines), 0
            else:
                if not args.target or not args.new_name:
                    raise ValueError("rename 需要 <目标TID|相对路径> <新文件名>（或 --batch 计划.json）")
                report = rename_mod.rename_file_node(nodekb, nodes, _as_rel(args.target), args.new_name,
                                                     dry_run=args.dry_run)
                if args.json:
                    print(json.dumps(report, ensure_ascii=False, indent=2))
                    return 0
                text, code = rename_mod.format_rename(report), 0
                if not args.dry_run and report.get("renamed"):
                    fresh_problems: list = []
                    fresh = mdlib.parse_library(nodekb, fresh_problems)
                    defs = defs_mod.collect_defs(fresh)[0]
                    from . import diag as diag_mod, vcs

                    rep, _c = diag_mod.diag(fresh, problems=fresh_problems, lib_root=Path(nodekb), defs=defs)
                    errs = rep["errors"]
                    text += f"\n库状态: {len(fresh)} 节点，{len(errs)} error / {len(rep['warnings'])} warning"
                    for e in errs[:6]:
                        text += f"\n  ✗ {e}"
                    if not errs:
                        snap = vcs.maybe_autosnap(nodekb) or ""
                        if snap:
                            text += f"\n快照: {snap}"
        elif args.command == "dump":
            text, code = commands.cmd_dump(nodes, args.out)
        else:
            text, code = f"未知命令: {args.command}", 2
    except (KeyError, ValueError) as e:
        print(str(e), file=sys.stderr)
        return 2
    print(text)
    return code


def json_dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    sys.exit(main())
