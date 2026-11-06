"""defs —— 全库 `<tscl id="x">…</tscl>` 定义表。

定义可以写在任何节点正文里（通常写在 facts/ 的自然语言段落里，也可以就近写在
引用它的文档旁）。这里把全书扫一遍，产出 id → {id, body, ownerTid, source, …}。

不做的事：不判断「该不该只有一处」以外的语义——重复、与节点 TID 撞名、嵌套开标签、
无人引用，全部以 problems 形式交回给 diag 定级。
"""

from __future__ import annotations

import re

from . import parse

NESTED_OPEN_RE = re.compile(r"<tscl\b[^>]*>(?:(?!</tscl>)[\s\S])*?<tscl\b")


def mask_code(text: str) -> str:
    """把代码区段（围栏块与行内代码）抹成等长空格：那里的标签是示例，不参与结构判断。"""
    regions = parse.code_regions(text)
    if not regions:
        return text
    out = []
    cursor = 0
    for a, b in regions:
        if a < cursor:
            continue
        out.append(text[cursor:a])
        out.append(" " * (b - a))
        cursor = b
    out.append(text[cursor:])
    return "".join(out)


def collect_defs(nodes: dict) -> tuple[dict, list[dict]]:
    """扫全库收集 tscl 定义。返回 (defs, problems)。

    defs: {id: {id, body, ownerTid, ownerTitle, source, count, owners}}
    problems: [{code: 'dup-def'|'nested-tscl', …}]，由 diag 定级（都是 error）。
    """
    defs: dict[str, dict] = {}
    problems: list[dict] = []

    for node in nodes.values():
        content = node.get("content") or ""
        if "<tscl" not in content:
            continue
        # 行内代码里提到 `<tscl>` / `<node>` 是「在讲语法」，不是嵌套的开标签
        if NESTED_OPEN_RE.search(mask_code(content)):
            problems.append({"code": "nested-tscl", "tid": node["tid"], "where": node.get("source", "")})
        for tid, body in parse.extract_defs(content):
            prev = defs.get(tid)
            if prev:
                prev["count"] += 1
                prev["owners"].append(node["tid"])
                problems.append({
                    "code": "dup-def",
                    "id": tid,
                    "owners": list(prev["owners"]),
                    "where": node.get("source", ""),
                })
                continue
            defs[tid] = {
                "id": tid,
                "body": body,
                "ownerTid": node["tid"],
                "ownerTitle": node.get("title") or "",
                "source": node.get("source") or "",
                "count": 1,
                "owners": [node["tid"]],
            }
    return defs, problems


def is_multiline(body: str) -> bool:
    """定义体是否有跨行内容（跨行定义不能内联进表格单元格）。"""
    return "\n" in (body or "").rstrip()


def refs_to_def(nodes: dict, tid: str, owner_tid: str = "") -> list[dict]:
    """谁在正文里引用了这个定义（[[tscl="id"]]，或指向它的旧语法裸引用）。

    → [{tid, title, source, line, legacy, self}]
    owner_tid 只用来标记「定义所在节点自己也引用了一次」（self:true）；计数时排除，
    但列表里保留。line 是文件内的绝对行号。
    """
    out: list[dict] = []
    for node in nodes.values():
        content = node.get("content") or ""
        if tid not in content:
            continue
        base = int(node.get("content_line") or 1)
        for ref in parse.extract_refs_struct(content):
            if ref["id"] != tid:
                continue
            if ref["kind"] not in ("tscl", "legacy"):
                continue
            out.append({
                "tid": node["tid"],
                "title": node.get("title") or "",
                "source": node.get("source") or "",
                "line": base + content[:ref["index"]].count("\n"),
                "legacy": ref["kind"] == "legacy",
                "self": bool(owner_tid) and node["tid"] == owner_tid,
            })
    return out


def _file_of(source: str) -> str:
    parts = [p for p in re.split(r"[\\/]", (source or "").split("#")[0]) if p]
    return "/".join(parts[-2:]) if len(parts) >= 2 else ("/".join(parts) if parts else "")


def format_def_read(defn: dict, refs: list[dict] | None = None) -> str:
    """定义 → 人读文本（kb_read 按 tscl id 读、面板点宏时跳转用）。"""
    refs = refs or []
    src = _file_of(defn.get("source", ""))
    lines = [
        f"定义体 <tscl id=\"{defn['id']}\"> · 定义在 {defn['ownerTid']}" + (f"（{src}）" if src else ""),
        "",
        (defn.get("body") or "").rstrip(),
    ]
    if defn.get("count", 1) > 1:
        lines += ["", f"重复定义 {defn['count']} 处（必须只剩一处）: {'、'.join(defn['owners'])}"]
    outside = [r for r in refs if not r["self"]]
    self_refs = [r for r in refs if r["self"]]
    if outside:
        lines += ["", f"被引用 {len(outside)} 处："]
        for r in outside:
            at = _file_of(r.get("source", ""))
            lines.append(
                f"- {r['tid']}" + (f" · {r['title']}" if r.get("title") else "")
                + (f"（{at}#L{r['line']}）" if at else "")
                + (f"  ← 旧语法，建议 [[tscl=\"{defn['id']}\"]]" if r.get("legacy") else "")
            )
    else:
        lines += ["", "尚未被任何 [[tscl=\"…\"]] 引用。"]
    if self_refs:
        where = "、".join(f"{_file_of(r.get('source', '')) or r['tid']}#L{r['line']}" for r in self_refs)
        lines += ["", f"定义所在节点自己也引用了 {len(self_refs)} 次（不计入上面的引用数）: {where}"]
    return "\n".join(lines)
