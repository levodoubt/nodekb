"""rename —— 改文件节点名并把引用一起搬走。

nodekb 的 TID 由「文件夹 TID + 文件名 slug」派生，所以重命名一个 md 会让它的 TID
变掉，散落各处的 `[[doc:03-x]]` 立刻变成悬空引用。把「改名 + 重写引用」做成一个原子动作。

三条纪律：
1. 写前重读：算好新内容后再 stat 一次，mtime/size 变了就跳过并报出来，绝不覆盖别人刚改的东西。
2. 围栏内的 `[[...]]` 不重写（parser 也不把它当引用，改了反而破坏示例代码）。
3. 只改 TID 这一层：`[[old]]` 与 `[[old:1.2]]` 都搬，`[[oldx]]` 这种前缀相同的别动。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Optional

from .mdlib import ROOT_TID
from .parse import make_fence_tracker, slugify
from .render import resolve_path


def _fail(msg: str) -> None:
    raise ValueError(msg)


def _rewrite_inner(inner: str, old_tid: str, new_tid: str) -> Optional[str]:
    """把引用体（`[[…]]` 中间那段）换成新 TID；不是这个 TID 的返回 None。"""
    quoted = re.match(r"^(node|tscl)\s*=\s*([\"'])([^\"']*)\2$", inner)
    if quoted:
        kind, quote, tid = quoted.group(1), quoted.group(2), quoted.group(3)
        if tid == old_tid:
            return f"[[{kind}={quote}{new_tid}{quote}]]"
        if tid.startswith(old_tid + ":"):
            return f"[[{kind}={quote}{new_tid}{tid[len(old_tid):]}{quote}]]"
        return None
    # 旧语法：[[TID]] / [[TID:子节点]]
    if inner == old_tid:
        return f"[[{new_tid}]]"
    if inner.startswith(old_tid + ":"):
        return f"[[{new_tid}{inner[len(old_tid):]}]]"
    return None


def _rewrite_attr(value: str, old_tid: str, new_tid: str) -> Optional[str]:
    """`<node tid="oldTid…">`（及 name= 别名）里的旧 TID 前缀换掉；不是它返回 None。"""
    if value == old_tid:
        return new_tid
    if value.startswith(old_tid + ":"):
        return new_tid + value[len(old_tid):]
    return None


def rewrite_refs_in_text(text: str, old_tid: str, new_tid: str) -> tuple[str, int]:
    """把一段文本里的 oldTid 引用改写成 newTid（三种写法 + tid=/name=/parent= 属性）。"""
    out = []
    count = 0
    fence = make_fence_tracker()  # 围栏里的示例引用不算数
    _REF = re.compile(r"\[\[([^[\]]+)\]\]")
    _ATTR = re.compile(r"(\b(?:tid|name|parent)\s*=\s*)([\"'])([^\"']*)\2")

    for line in text.split("\n"):
        if fence(line) != "outside":
            out.append(line)
            continue

        def ref_repl(m: re.Match) -> str:
            nonlocal count
            swapped = _rewrite_inner(m.group(1), old_tid, new_tid)
            if swapped is None:
                return m.group(0)
            count += 1
            return swapped

        nxt = _REF.sub(ref_repl, line)

        def attr_repl(m: re.Match) -> str:
            nonlocal count
            swapped = _rewrite_attr(m.group(3), old_tid, new_tid)
            if swapped is None:
                return m.group(0)
            count += 1
            return m.group(1) + m.group(2) + swapped + m.group(2)

        # 节点属性里的 TID 也是引用：漏了 tid=/name= 留旧 TID 嵌套节点；漏了 parent= 直接孤儿
        nxt = _ATTR.sub(attr_repl, nxt)
        out.append(nxt)
    return "\n".join(out), count


def _abs_of(nodekb: str, node: dict) -> str:
    raw = str(node.get("source") or "").split("#")[0]
    if not raw:
        return ""
    return os.path.normpath(raw) if os.path.isabs(raw) else os.path.join(nodekb, raw)


def _rel_of(nodekb: str, abs_path: str) -> str:
    return os.path.relpath(abs_path, nodekb).replace(os.sep, "/")


def _all_markdown(nodekb: str) -> list[str]:
    """收集库里所有 md（跳过点目录，与 parse_library 一致）。"""
    out = []
    for dirpath, dirnames, filenames in os.walk(nodekb):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for name in filenames:
            if name.endswith(".md"):
                out.append(os.path.join(dirpath, name))
    return out


def rename_file_node(nodekb: str, nodes: dict, target: str, new_name: str,
                     dry_run: bool = False) -> dict:
    """重命名一个文件节点，并把指向它的引用搬过去。"""
    wanted = str(target or "").strip()
    if not wanted:
        _fail("target 不能为空")

    node = nodes.get(wanted)
    if not node:
        # 允许直接给相对路径：走与 kb_read 相同的三级路径解析
        try:
            tid = resolve_path(nodes, wanted)
        except Exception:
            tid = None
        if tid:
            node = nodes.get(tid)
    if not node:
        # source 存的是绝对路径，按「库根 + 相对路径」比较（大小写与分隔符都归一）
        rel = wanted.replace(os.sep, "/").lstrip("./")
        want = os.path.normpath(os.path.join(nodekb, rel))
        node = next((n for n in nodes.values()
                     if n.get("kind") == "file"
                     and os.path.normcase(_abs_of(nodekb, n)) == os.path.normcase(want)), None)
    if not node:
        _fail(f"未找到节点: {wanted}（可先 kb_read toc 模式看 TID 清单；也可以给相对路径 doc/03-x.md）")
    if node.get("kind") != "file":
        _fail(f"只能重命名文件节点；{node['tid']} 是 {node['kind']} 节点（目录改名请直接改文件夹）")

    from_ = _abs_of(nodekb, node)
    if not os.path.exists(from_):
        _fail(f"源文件不存在: {_rel_of(nodekb, from_)}")

    raw_name = str(new_name or "").strip()
    if not raw_name:
        _fail("new_name 不能为空")
    # 改名只能在原目录内：带目录 / 带 .. 的名字会把文件搬出库
    if os.path.basename(raw_name) != raw_name or re.search(r"[\\/]", raw_name):
        _fail(f"new_name 只能是文件名，不能带目录：「{raw_name}」")
    if raw_name in (".", "..") or raw_name.startswith("."):
        _fail(f"new_name 不能是 . / .. 或以 . 开头（点开头的文件会被解析器跳过）：「{raw_name}」")
    if re.search(r'[<>:"|?*\x00-\x1f]', raw_name):
        _fail(f"new_name 里有文件名非法字符（< > : \" | ? * 或控制字符）：「{raw_name}」")
    if re.search(r"[. ]$", raw_name):
        _fail(f"new_name 不能以点或空格结尾（Windows 会悄悄去掉）：「{raw_name}」")
    name = raw_name if raw_name.endswith(".md") else raw_name + ".md"
    to = os.path.join(os.path.dirname(from_), name)
    # 最后一道保险：连含 `..` 或异常分隔符的名字都不允许落到库外
    lib_root = os.path.abspath(nodekb)
    to_abs = os.path.abspath(to)
    if not to_abs.lower().startswith(lib_root.lower() + os.sep):
        _fail(f"新文件名会把文件搬到库外，已拒绝：「{raw_name}」")
    if os.path.abspath(to) == os.path.abspath(from_):
        _fail("新旧文件名相同，没有要改的")

    # 只改大小写：大小写不敏感文件系统上 existsSync(to) 命中的就是它自己；
    # TID 也是小写的（slugify 抹平大小写），引用不需要动，只做一次文件系统改名
    case_only = to_abs.lower() == os.path.abspath(from_).lower()
    if case_only:
        report = {
            "from": _rel_of(nodekb, from_), "to": _rel_of(nodekb, to),
            "tid": node["tid"], "new_tid": node["tid"], "case_only": True,
            "dry_run": bool(dry_run), "renamed": False, "rewritten": [], "skipped": [],
        }
        if dry_run:
            return report
        # 直接 rename 在大小写不敏感的平台上可能被当成「同名」而不落盘，先中转一个临时名
        tmp = f"{from_}.nkb-case-tmp"
        try:
            os.rename(from_, tmp)
            os.rename(tmp, to)
        except OSError as err:
            try:
                if os.path.exists(tmp):
                    os.rename(tmp, from_)
            except OSError:
                pass  # 回滚失败就让下面的报错带原始原因
            _fail(f"只改大小写的改名失败：{err}")
        report["renamed"] = True
        return report
    if os.path.exists(to):
        _fail(f"目标已存在: {_rel_of(nodekb, to)}")

    stem = re.sub(r"\.md$", "", name)
    parent = node["parent_tid"] or ROOT_TID
    new_tid = slugify(stem) if parent == ROOT_TID else f"{parent}:{slugify(stem)}"
    if new_tid == node["tid"]:
        _fail(f"新文件名 slug 化后与旧 TID 相同（{new_tid}），引用无需改动；只改大小写等请直接改文件")
    # 撞名检查必须查 TID：Windows 上「03 a」与「03-a」slug 后是同一个 TID，
    # 改名成功后两文件映射同一 TID，解析器把后一个当「已跳过」，整份内容静默消失
    occupant = nodes.get(new_tid)
    if occupant and occupant["tid"] != node["tid"]:
        occ_abs = str(occupant.get("source") or "").split("#")[0]
        occ_rel = _rel_of(nodekb, os.path.abspath(occ_abs)) if occ_abs else "(未知)"
        _fail(
            f"新 TID「{new_tid}」已被 {occ_rel} 占用（文件名 slug 化后撞名）。"
            f"改名会让两个文件映射到同一个 TID，其中一个会静默消失——换一个文件名。"
        )

    report = {
        "from": _rel_of(nodekb, from_), "to": _rel_of(nodekb, to),
        "tid": node["tid"], "new_tid": new_tid,
        "dry_run": bool(dry_run), "renamed": False, "rewritten": [], "skipped": [],
    }

    # 先算出要改哪些文件（读 → 重写），最后才动文件系统
    edits = []
    for file in _all_markdown(nodekb):
        try:
            st1 = os.stat(file)
            # 读原文（保留 CRLF：text 模式翻译换行会让 CRLF 文件在重写后变 LF）
            text = Path(file).read_bytes().decode("utf-8")
        except OSError as e:
            report["skipped"].append({"path": _rel_of(nodekb, file), "why": f"读失败: {e}"})
            continue
        if node["tid"] not in text:
            continue
        nxt, count = rewrite_refs_in_text(text, node["tid"], new_tid)
        if not count:
            continue
        edits.append({"file": file, "st1": st1, "next": nxt, "count": count})

    if dry_run:
        for e in edits:
            report["rewritten"].append({"path": _rel_of(nodekb, e["file"]), "count": e["count"]})
        return report

    os.rename(from_, to)
    report["renamed"] = True

    for e in edits:
        target2 = to if e["file"] == from_ else e["file"]
        try:
            st2 = os.stat(target2)
            if st2.st_mtime != e["st1"].st_mtime or st2.st_size != e["st1"].st_size:
                report["skipped"].append({"path": _rel_of(nodekb, target2), "why": "读后被改动，未覆盖"})
                continue
            Path(target2).write_text(e["next"], encoding="utf-8", newline="")
            report["rewritten"].append({"path": _rel_of(nodekb, target2), "count": e["count"]})
        except OSError as err:
            report["skipped"].append({"path": _rel_of(nodekb, target2), "why": str(err)})

    return report


def format_rename(report: dict) -> str:
    """人读的回执。"""
    lines = []
    head = "（演练，未落盘）" if report.get("dry_run") else ""
    lines.append(f"{head}已重命名「{report['from']}」→「{report['to']}」")
    if report.get("case_only"):
        lines.append(f"只改了大小写，TID 仍是 {report['tid']}（解析器一律小写），引用无需改动")
        return "\n".join(lines)
    lines.append(f"TID: {report['tid']} → {report['new_tid']}")
    rewritten = report.get("rewritten") or []
    if rewritten:
        total = sum(r["count"] for r in rewritten)
        lines.append(f"更新了 {total} 处引用（{len(rewritten)} 个文件）")
        for r in rewritten[:10]:
            lines.append(f"  - {r['path']}: {r['count']}")
        if len(rewritten) > 10:
            lines.append(f"  …另有 {len(rewritten) - 10} 个文件")
    else:
        lines.append("没有需要改写的引用")
    skipped = report.get("skipped") or []
    if skipped:
        lines.append(f"跳过 {len(skipped)} 个文件（未覆盖）：")
        for s in skipped[:10]:
            lines.append(f"  - {s['path']}: {s['why']}")
    return "\n".join(lines)
