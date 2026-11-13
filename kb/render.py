"""render —— 基于内存节点模型的渲染层（md 即库，无持久化状态）。

1.1 起引用分两种，写法与结果都不同：
- `[[node="x"]]` → 链接，**不展开**。结构由节点承担，引用只留一行指针。
- `[[tscl="x"]]` → 值嵌入：替换成 `<tscl id="x">…</tscl>` 的定义体。
- `[[x]]`        → 1.x 旧语法，先查定义、再查节点；2.0 移除（diag 报 warning）。

为什么不展开节点：整支复制会让同一句话在库里出现两次、改一处忘另一处——这正是
nodekb 想消灭的重复。需要「完整内容」时走 kb_read target=…（整支投影），而不是复制文本。

其它导出：node_window / render_node_window / toc_lines / toc_tree / node_info /
resolve_path / subtree_tids；环检测抛 TransclusionError。
"""

from __future__ import annotations

import os
import re
from typing import Optional

from . import parse
from .mdlib import ROOT_TID

MAX_EMBED = 64  # 单次渲染最多展开的宏个数（防病态文件自引用爆炸）


class TransclusionError(Exception):
    pass


# 父 → 子 索引缓存。children() 每次扫全表的话，toc 一棵 N 节点的树就是 O(N²)。
# 单条目缓存：keyed by id(nodes) + size 校验，库热重载后重建。
_CACHE: dict = {"key": 0, "size": -1, "index": None, "nodes": None}


def _children_index(nodes: dict) -> dict:
    key = id(nodes)
    if _CACHE["key"] == key and _CACHE["size"] == len(nodes) and _CACHE["nodes"] is nodes:
        return _CACHE["index"]
    idx: dict = {}
    for n in nodes.values():
        idx.setdefault(n["parent_tid"], []).append(n)
    for arr in idx.values():
        arr.sort(key=lambda n: (n["sort"], n["tid"]))
    _CACHE.update({"key": key, "size": len(nodes), "index": idx, "nodes": nodes})
    return idx


def children(nodes: dict, tid: str) -> list[dict]:
    return _children_index(nodes).get(tid) or []


def _cycle_msg(seen: list, target: str, nodes: dict) -> str:
    msg = "循环引用: " + " -> ".join([str(s) for s in seen] + [target])
    node = nodes.get(target)
    if node and node.get("source"):
        msg += f"（重复节点源: {node['source']}）"
    return msg


_FILE_L_RE = re.compile(r"#L\d+(-L\d+)?$")
_LINE_NUM_RE = re.compile(r"#L(\d+)")


def _file_of(source: str) -> str:
    return _FILE_L_RE.sub("", str(source or ""))


def _line_of(source: str) -> int:
    m = _LINE_NUM_RE.search(str(source or ""))
    return int(m.group(1)) if m else 0


def link_to(node: dict, ctx: Optional[dict]) -> str:
    """节点 → 一行 md 链接。文件夹没有可点的文件，就给粗体标题。"""
    label = (node.get("title") or node["tid"]).replace("[", "\\[").replace("]", "\\]")
    file = _file_of(node.get("source", ""))
    if not file:
        return f"**{label}**"
    target = file
    lib_root = (ctx or {}).get("lib_root")
    if lib_root:
        try:
            rel = os.path.relpath(file, lib_root)
        except ValueError:
            rel = file
        if rel and not rel.startswith(".."):
            target = rel.replace(os.sep, "/")
    line = _line_of(node.get("source", "")) if node.get("kind") == "section" or node.get("positional") else 0
    return f"[{label}]({target}#L{line})" if line else f"[{label}]({target})"


def resolve_node(nodes: dict, tid: str) -> Optional[dict]:
    if tid in nodes:
        return nodes[tid]
    hit = resolve_path(nodes, tid)
    return nodes.get(hit) if hit else None


def expand(text: str, nodes: dict, seen: Optional[list] = None, ctx: Optional[dict] = None) -> str:
    """把正文里的三种引用渲染掉。ctx = {defs: {id: {body, ownerTid, source}}, lib_root?}"""
    seen = seen or []
    ctx = ctx or {}
    defs = ctx.get("defs") or {}
    # 同一支里既打印定义体、又在引用处展开，会让一个值出现两遍：第二遍渲染时抹掉定义块
    suppress = ctx.get("suppress")
    raw_text = parse.strip_defs(text, suppress) if suppress else text
    # 定义块在正文里就地显示为它的内容（标签本身不出现）
    source = parse.strip_tags(raw_text)
    regions = parse.code_regions(source)
    out: list[str] = []
    pos = 0
    embeds = 0
    for m in parse.ANY_REF_RE.finditer(source):
        if parse.in_code(regions, m.start()):
            continue  # 代码里的 [[…]] 是示例，原样保留
        out.append(source[pos:m.start()])
        if m.group(1) is not None:
            kind, tid = "node", m.group(1)
        elif m.group(2) is not None:
            kind, tid = "tscl", m.group(2)
        else:
            kind, tid = "legacy", m.group(3)
        handled = False

        # 值嵌入：tscl 显式请求，或旧语法且确有同名定义
        if kind in ("tscl", "legacy") and tid in defs:
            expanded = ctx.get("expanded")
            if expanded is not None:
                expanded.add(tid)
            key = "tscl:" + tid
            if key in seen:
                raise TransclusionError(_cycle_msg(seen, key, nodes))
            embeds += 1
            if embeds > MAX_EMBED:
                raise TransclusionError(f"宏展开超过 {MAX_EMBED} 次（疑似病态引用）: {tid}")
            body = (defs[tid].get("body") or "").rstrip()
            out.append(expand(body, nodes, seen + [key], ctx))
            handled = True

        # 结构引用：只出链接，不再复制子树
        if not handled and kind in ("node", "legacy"):
            node = resolve_node(nodes, tid)
            if node:
                out.append(link_to(node, ctx))
                handled = True

        if not handled:
            out.append(m.group(0))  # 悬空：保留原文，diag 报告
        pos = m.end()
    out.append(source[pos:])
    return "".join(out)


def render_node(nodes: dict, tid: str, ctx: Optional[dict] = None) -> str:
    """渲染单节点内容（不含标题行）。"""
    node = nodes.get(tid)
    if node is None:
        raise KeyError(f"节点不存在: {tid}")
    return expand(node["content"], nodes, [tid], ctx)


def node_window(node: dict, offset: int = 1, limit: int = 0) -> dict:
    """按「本节点正文行」开窗（1 起）。node.lines[i] 是这一行在源文件里的行号，
    所以窗口能同时报「本节点第几行」和「文件第几行」——它们是两个不同的坐标。"""
    all_lines = [] if node["content"] == "" else node["content"].split("\n")
    total = len(all_lines)
    start = min(max(1, int(offset) or 1), max(total, 1))
    end = min(total, start + int(limit) - 1) if limit and limit > 0 else total
    file_lines = node.get("lines", [])[start - 1:end]
    return {
        "total": total,
        "start": start,
        "end": end,
        "first": file_lines[0] if file_lines else 0,
        "last": file_lines[-1] if file_lines else 0,
        "text": "\n".join(all_lines[start - 1:end]),
        "fileLines": file_lines,
    }


def render_node_window(nodes: dict, tid: str, ctx: Optional[dict] = None,
                       offset: int = 1, limit: int = 0) -> dict:
    """渲染单节点的行窗：先切行再展开，宏展开只发生在窗口内。"""
    node = nodes.get(tid)
    if node is None:
        raise KeyError(f"节点不存在: {tid}")
    win = node_window(node, offset, limit)
    win["text"] = expand(win["text"], nodes, [tid], ctx)
    return win


def subtree_tids(nodes: dict, tid: str, include_hidden: bool = False) -> set:
    """子树内的全部 TID（含自身）。include_hidden=False 时整支跳过归档节点。"""
    out: set = set()

    def walk(t: str) -> None:
        if t in out or t not in nodes:
            return
        out.add(t)
        for c in children(nodes, t):
            if not include_hidden and c.get("hidden"):
                continue
            walk(c["tid"])

    walk(tid)
    return out


def _render_subtree_raw(nodes: dict, tid: str, level: int, ctx: dict) -> str:
    node = nodes.get(tid)
    if node is None:
        raise KeyError(f"节点不存在: {tid}")
    title = node["title"] or tid
    head = "#" * level + " " + title
    parts = [head, expand(node["content"], nodes, [tid], ctx)]
    for child in children(nodes, tid):
        if child.get("hidden") and not (ctx or {}).get("includeHidden"):
            continue
        parts.append(_render_subtree_raw(nodes, child["tid"], level + 1, ctx))
    return "\n\n".join(parts)


def render_subtree(nodes: dict, tid: str, level: int = 1, ctx: Optional[dict] = None) -> str:
    """渲染整支：递归子树为带标题层级的 md（节点引用只在原文位置出现一次）。

    两遍：第一遍收集「在这支里被展开过的定义」，第二遍把这些定义块从正文里抹掉——
    否则同一支里既打印定义体、又在引用处展开一次，同一个值出现两遍。
    """
    node = nodes.get(tid)
    if node is None:
        raise KeyError(f"节点不存在: {tid}")
    ctx = dict(ctx or {})
    if not ctx.get("_pass2"):
        expanded: set = set()
        _render_subtree_raw(nodes, tid, level, {**ctx, "expanded": expanded})
        inside = subtree_tids(nodes, tid, bool(ctx.get("includeHidden")))
        defs = ctx.get("defs") or {}
        suppress = {tid_ for tid_ in expanded
                    if tid_ in defs and defs[tid_].get("ownerTid") in inside}
        ctx2 = {**ctx, "_pass2": True, "suppress": suppress}
        return _render_subtree_raw(nodes, tid, level, ctx2)
    return _render_subtree_raw(nodes, tid, level, ctx)


def subtree_chars(nodes: dict, tid: str, include_hidden: bool = False) -> int:
    """一个节点连同整支后代的字符总量（目录节点自身 content 通常是 0）。"""
    node = nodes.get(tid)
    if node is None:
        return 0
    return len(node["content"]) + sum(
        subtree_chars(nodes, c["tid"], include_hidden)
        for c in children(nodes, tid)
        if include_hidden or not c.get("hidden")
    )


def toc_lines(nodes: dict, tid: str, level: int = 0, depth: Optional[int] = None,
              max_lines: int = 200, include_hidden: bool = False) -> list[str]:
    """目录视图：每节点一行（tid · 标题 · 字符数）。

    1.5.15 起默认**只往下展开两层**再折叠：以前是整支递归，目录的用处是
    「先定位、再按 TID 细读」。折叠层只留一句「N 个子节未展开」。
    1.5.16 起有子节的节点再报一个「整支」字符量：目录节点自身 content 是 0，
    只报「0 字符」等于没报，读者没法判断「要不要点进去」。
    """
    node = nodes.get(tid)
    if node is None:
        return [f"未找到节点: {tid}"]
    max_depth = depth if isinstance(depth, int) and depth >= 0 else level + 2
    pad = "  " * level
    # 归档节点默认不出现在目录里；显式 include_hidden 才列出并打标
    kids = [c for c in children(nodes, tid) if include_hidden or not c.get("hidden")]
    own = len(node["content"])
    mark = " · 隐藏" if node.get("hidden") else ""
    head = (
        f"{pad}- {node['tid']} · {node['title'] or '(无标题)'} · {own} 字符 · 整支 {subtree_chars(nodes, tid, include_hidden)} 字符{mark}"
        if kids else
        f"{pad}- {node['tid']} · {node['title'] or '(无标题)'} · {own} 字符{mark}"
    )
    lines = [head]
    if not kids:
        return lines
    if level + 1 > max_depth:
        lines.append(f"{pad}  （{len(kids)} 个子节未展开：继续用 kb_read target={node['tid']} mode=toc）")
        return lines
    for child in kids:
        if len(lines) >= max_lines:
            lines.append(f"{pad}  （还有 {len(kids)} 个同级节点未列出：加大 max_lines 或指定更窄的 target）")
            break
        lines.extend(toc_lines(nodes, child["tid"], level + 1, depth=max_depth,
                               max_lines=max_lines, include_hidden=include_hidden))
    return lines


def toc_tree(nodes: dict, tid: str, depth: int = 0, include_hidden: bool = False) -> Optional[dict]:
    """目录树（给 HTML 面板用，与 toc_lines 同源）。include_hidden 默认 False。"""
    node = nodes.get(tid)
    if node is None:
        return None
    kids = [c for c in children(nodes, tid) if include_hidden or not c.get("hidden")]
    return {
        "tid": node["tid"],
        "title": node["title"] or "",
        "type": node["type"],
        "kind": node["kind"],
        "positional": bool(node.get("positional")),
        "hidden": bool(node.get("hidden")),
        "chars": len(node["content"]),
        "source": node["source"],
        "children": [t for t in (toc_tree(nodes, c["tid"], depth + 1, include_hidden) for c in kids) if t],
    }


def node_info(nodes: dict, tid: str) -> dict:
    node = nodes.get(tid)
    if node is None:
        raise KeyError(f"节点不存在: {tid}")
    sort = node["sort"]
    # sort 是行号/层级数：整数值时以 int 序列化（与 Node 的 Number 对齐，避免 0.0 ≠ 0）
    if isinstance(sort, float) and sort.is_integer():
        sort = int(sort)
    return {
        "tid": node["tid"], "type": node["type"], "title": node["title"],
        "parent_tid": node["parent_tid"], "sort": sort,
        "source": node["source"], "content": node["content"],
    }


def resolve_path(nodes: dict, path: str) -> Optional[str]:
    """路径解析（三级）：精确 TID → 段边界前缀唯一 → 裸前缀（模糊）唯一。

    空串与 "." 都当库根。多命中时：唯一 file/folder 节点优先，否则全体互为前缀取最短。
    唯一命中返回 tid；否则返回 None，由调用方列候选。
    """
    raw = (path or "").strip()
    target = ROOT_TID if raw in ("", ".", "./") else raw
    if target in nodes:
        return target
    keys = list(nodes.keys())
    hits = sorted(t for t in keys if t == target or t.startswith(target + ":"))
    if len(hits) == 1:
        return hits[0]
    if not hits:
        # 段边界无命中 → 裸前缀模糊（fact:mod → fact:modid / fact:modid-places …）
        hits = sorted(t for t in keys if t.startswith(target))
        if len(hits) == 1:
            return hits[0]
    if len(hits) > 1:
        # 唯一的「文件/文件夹」节点优先（doc:02 命中 doc:02-xx 与 doc:02-xx:2.1 时取前者）
        containers = [t for t in hits
                      if nodes[t].get("kind") in ("file", "folder")]
        if len(containers) == 1:
            return containers[0]
        # 都在同一文件里：取最短的那个（父节点）
        shortest = min(hits, key=len)
        if all(t.startswith(shortest) for t in hits):
            return shortest
    return None
