"""hide —— 把节点「归档」（移进同目录的 `.hidden/`）或取消归档。

归档的语义是「留档但不陈列」：TID 与父节点不变，引用不悬空，只是默认不进目录/检索/图。
落地方式分三类：
  - 文件节点：整份 md 移进 / 移出同目录的 `.hidden/`（TID 天然不变）。
  - 文件夹节点：整个子目录移进 / 移出同目录的 `.hidden/<目录名>/`（整棵搬，TID 与引用都不变；
    目录节点在 `.hidden/` 里按原路径补建）。
  - `##` 段节点与 `<node>` 显式节点：把正文从原文件里**搬走**，写进同目录 `.hidden/`
    的归档文档。落盘形态是显式节点 `<node name="原TID" parent="原父" hidden="true">`，
    所以 TID 与父子关系都保住；恢复时按 `.hidden/.archive.json` 里记的原文件与锚点插回去。

归档文档按体积打包：优先追加到 `.hidden/` 里尚未达到上限（`rules.json` 的
`limits.bytes`，缺省 12288 字节）的第一份 .md；放不下就新建一份。

「父节点隐藏导致不可见」不在这里处理——那要改父节点，工具层会给出提示。

与 Node 版 dsh-nodekb/lib/engine/hide.js 逐段对齐（.archive.json 落盘格式两侧通用）。
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from . import mdlib
from .rules import _bytes_for, load_rules, rules_dir_key

DEFAULT_LIMIT = 12288
INDEX = ".archive.json"


def _fail(msg: str) -> None:
    raise ValueError(msg)


def _split_all(raw: str) -> list[str]:
    return re.split(r"\r\n|\n|\r", raw)


def _eol_of(raw: str) -> str:
    return "\r\n" if "\r\n" in raw else "\n"


def _read_text(abs_path: str) -> str:
    """读原文保留 CRLF；非法 UTF-8 按替换符处理（与 Node readFileSync('utf8') 同）。"""
    return Path(abs_path).read_bytes().decode("utf-8", errors="replace")


def _write_text(abs_path: str, text: str) -> None:
    Path(abs_path).write_text(text, encoding="utf-8", newline="")


def _file_of(node: dict) -> str:
    """节点 source 里存的是「绝对路径#L1-L22」。"""
    return str(node.get("source") or "").split("#")[0]


def _rel_of(nodekb: str, abs_path: str) -> str:
    return os.path.relpath(abs_path, nodekb).replace(os.sep, "/")


def _line_of(node: dict) -> int:
    m = re.search(r"#L(\d+)", node.get("source") or "")
    return int(m.group(1)) if m else 0


def _last_line_of(node: dict) -> int:
    """节点正文最后一行在源文件里的行号（1 起）；正文为空时退回标题行。"""
    lines = node.get("lines") or []
    return int(lines[-1]) if lines else _line_of(node)


def _slug_of(tid: str) -> str:
    tail = str(tid or "").split(":")[-1] or "arch"
    s = re.sub(r"[^a-z0-9._-]+", "-", tail.lower())
    s = re.sub(r"^-+|-+$", "", s)[:40]
    return s or "arch"


# ── 归档索引（`.hidden/.archive.json`） ──────────────────────────────────────
# 记录「哪个 TID 从哪个文件搬到了哪份归档文档」，恢复时靠它插回原位。
# 单独一个 JSON 而不是正文注释：注释会进节点正文，读归档内容时全是噪音。


def _index_path(dir_: str) -> str:
    return os.path.join(dir_, INDEX)


def _read_index(dir_: str) -> dict:
    try:
        with open(_index_path(dir_), encoding="utf-8") as f:
            j = json.load(f)
        if isinstance(j, dict) and isinstance(j.get("entries"), dict):
            return j
    except (OSError, json.JSONDecodeError):
        pass  # 没有或写坏了：当作空表，恢复时报「没有归档记录」
    return {"version": 1, "entries": {}}


def _write_index(dir_: str, idx: dict) -> None:
    os.makedirs(dir_, exist_ok=True)
    with open(_index_path(dir_), "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(idx, ensure_ascii=False, indent=2) + "\n")


# ── 定位要搬走的原文范围 ─────────────────────────────────────────────────────


def _section_span(lines: list[str], node: dict, rel: str, child_last: int = 0) -> dict:
    """段节点：标题行 .. 正文最后一行（含段内嵌的显式子节点，它们后面可能还有段正文）。"""
    at = _line_of(node) - 1
    if at < 0 or at >= len(lines) or not re.match(r"^\s{0,3}##\s", lines[at]):
        _fail(f"无法定位段标题（{rel} 第 {at + 1} 行）；文件可能已被改动，先 kb_read 重看")
    last = min(max(_last_line_of(node), child_last) - 1, len(lines) - 1)
    return {"start": at, "end": max(at, last)}


def _node_span(lines: list[str], node: dict, rel: str) -> dict:
    """显式节点：开标签 .. 与之配对的 `</node>`（围栏里的内容不算结构）。"""
    start = _line_of(node) - 1
    if start < 0 or start >= len(lines) or not re.match(r"^\s*<node\b", lines[start]):
        _fail(f"无法定位 <node> 开标签（{rel} 第 {start + 1} 行）；文件可能已被改动，先 kb_read 重看")
    if "</node>" in lines[start]:
        return {"start": start, "end": start, "inline": True}  # 单行 <node>…</node>
    fence = None
    depth = 0
    for i in range(start, len(lines)):
        line = lines[i]
        fm = re.match(r"^\s*(```|~~~)", line)
        if fm:
            if fence is None:
                fence = fm.group(1)
            elif fence == fm.group(1):
                fence = None
            continue
        if fence is not None:
            continue
        t = line.lstrip()
        if t.startswith("<node"):
            if "</node>" not in t:
                depth += 1
        elif t == "</node>":
            depth -= 1
            if depth == 0:
                return {"start": start, "end": i}
    _fail(f"「{node['tid']}」的 <node> 没有找到配对的 </node>（{rel}）；先手动修好再归档")


def _span_end_of(lines: list[str], node: dict, rel: str) -> int:
    """节点在源文件里的结构末行（1 起）：段看正文最后一行，显式节点看到配对的 `</node>`。"""
    span = _section_span(lines, node, rel) if node["kind"] == "section" else _node_span(lines, node, rel)
    return span["end"] + 1


# ── 归档文档的选择与写入 ──────────────────────────────────────────────────────


def _limit_for(nodekb: str, rel: str) -> int:
    rules = load_rules(Path(nodekb))["rules"]
    n = _bytes_for(rules, rules_dir_key(rel))
    return int(n) if isinstance(n, (int, float)) and not isinstance(n, bool) and n > 0 else DEFAULT_LIMIT


def _pick_doc(dir_abs: str, tid: str, piece_bytes: int, limit: int) -> dict:
    """选一份放得下的归档文档；都放不下就新建。"""
    os.makedirs(dir_abs, exist_ok=True)
    names = sorted(f for f in os.listdir(dir_abs) if f.lower().endswith(".md"))
    for name in names:
        abs_ = os.path.join(dir_abs, name)
        size = len(_read_text(abs_).encode("utf-8"))
        if size + 1 + piece_bytes <= limit:
            return {"abs": abs_, "size": size, "created": False}
    base = f"{_slug_of(tid)}.md"
    if not os.path.exists(os.path.join(dir_abs, base)):
        return {"abs": os.path.join(dir_abs, base), "size": 0, "created": True}
    i = 2
    while True:
        name = f"{_slug_of(tid)}-{i}.md"
        abs_ = os.path.join(dir_abs, name)
        if not os.path.exists(abs_):
            return {"abs": abs_, "size": 0, "created": True}
        i += 1


def _append_piece(abs_: str, piece: list[str], eol: str, size: int) -> None:
    text_piece = eol.join(piece)
    cur = _read_text(abs_) if size else ""
    text = text_piece + eol if cur == "" else re.sub(r"\s*$", "", cur) + eol + eol + text_piece + eol
    _write_text(abs_, text)


def _with_hidden(head: str) -> str:
    """把开标签（或段标题）原样保留，只加隐藏标记——恢复时按原文还原，作者的属性顺序也不丢。"""
    if re.search(r"\shidden\s*=", head):
        return re.sub(r'(\shidden\s*=*)("[^"]*"|\'[^\']*\'|\S+)', ' hidden="true"', head, count=1)
    return re.sub(r"(\s*)(/?>)\s*$", r' hidden="true"\2', head)


def _wrapper_of(head: str, body: list[str]) -> list[str]:
    """归档落盘形态：显式节点包住正文，name/parent 原样，确保 TID 不漂移。"""
    return [_with_hidden(head), *body, "</node>"]


def _stable_section_tid(node: dict) -> bool:
    """段节点的 TID 是否「按标题编号」的稳定 TID。

    未编号的段用的是位置序号，搬走一条后面的会整体前移、与归档节点撞 TID——
    这类段归档时改用 `<文件TID>:archived-N` 这个名字，恢复时仍按 `##` 标题还原。
    """
    first = re.sub(r"[。：:]+$", "", str(node.get("title") or "").strip().split()[0]) \
        if str(node.get("title") or "").strip() else ""
    return bool(re.match(r"^\d+(\.\d+)*$", first))


def _archive_tid_of(nodes: dict, node: dict) -> str:
    if node["kind"] != "section" or _stable_section_tid(node):
        return node["tid"]
    i = 1
    while True:
        t = f"{node['parent_tid']}:archived-{i}"
        if t not in nodes:
            return t
        i += 1


def _descendants_of(nodes: dict, tid: str) -> list[dict]:
    """某节点的全部后代（子节点的 `parent` 可能写死在开标签里，搬走时要一起处理）。"""
    out: list[dict] = []

    def walk(parent: str) -> None:
        for n in nodes.values():
            if n["tid"] == parent or n["parent_tid"] != parent:
                continue
            out.append(n)
            walk(n["tid"])

    walk(tid)
    return out


def _reparent_lines(lines: list[str], from_: str, to: str) -> list[str]:
    """把「父指向我」的显式属性改成归档用的新 TID（只动 parent，不碰正文）。"""
    return [l.replace(f'parent="{from_}"', f'parent="{to}"').replace(f"parent='{from_}'", f"parent='{to}'")
            for l in lines]


# ── 归档 / 恢复一个段或显式节点 ──────────────────────────────────────────────


def _archive_node(nodekb: str, nodes: dict, node: dict) -> dict:
    abs_ = _file_of(node)
    rel = _rel_of(nodekb, abs_)
    raw = _read_text(abs_)
    eol = _eol_of(raw)
    lines = _split_all(raw)
    kids = _descendants_of(nodes, node["tid"])
    child_last = max(_span_end_of(lines, k, rel) for k in kids) if kids else 0
    span = _section_span(lines, node, rel, child_last) if node["kind"] == "section" \
        else _node_span(lines, node, rel)
    head = lines[span["start"]]
    inline_inner = ""
    if span.get("inline"):
        inline_inner = re.sub(r"</node>[\s\S]*$", "", re.sub(r"^[^>]*>", "", head)).strip()
    if span.get("inline"):
        body = [inline_inner] if inline_inner else []
    elif node["kind"] == "section":
        body = lines[span["start"] + 1: span["end"] + 1]
    else:
        body = lines[span["start"] + 1: span["end"]]
    # 锚点：原位置前后的同级兄弟。恢复时优先插在「前一个」后面，没有就插在「后一个」前面，
    # 都没有（文件里只有它一条）才落到文件末尾。
    sibs = sorted((n for n in nodes.values()
                   if n["parent_tid"] == node["parent_tid"] and n["tid"] != node["tid"]),
                  key=lambda n: n["sort"])
    before = [n for n in sibs if n["sort"] < node["sort"]]
    after = [n for n in sibs if n["sort"] > node["sort"]]
    # 锚点存成「找得回的东西」而不是裸 TID：段节点的 TID 里带位置序号，摘掉前一段后后一段
    # 的序号会前移（doc:c:2 → doc:c:1），按 TID 找必然落空。段用标题找，显式节点用 TID。
    def anchor_of(n: dict) -> dict:
        return ({"kind": "section", "title": n["title"]} if n["kind"] == "section"
                else {"kind": n["kind"], "tid": n["tid"]})

    prev_anchor = anchor_of(before[-1]) if before else None
    next_anchor = anchor_of(after[0]) if after else None

    hd = os.path.join(os.path.dirname(abs_), ".hidden")
    atid = _archive_tid_of(nodes, node)
    renamed = {"from": node["tid"], "to": atid} if atid != node["tid"] else None
    if renamed:
        body = _reparent_lines(body, node["tid"], atid)

    def q(s) -> str:
        return re.sub(r"[\r\n]+", " ", str(s if s is not None else "").replace('"', "'")).strip()

    piece = (
        [f'<node name="{q(atid)}" title="{q(node["title"])}" type="{q(node["type"])}"'
         f' parent="{q(node["parent_tid"])}" hidden="true">',
         *body,
         "</node>"]
        if node["kind"] == "section" else _wrapper_of(head, body)
    )
    piece_bytes = len((eol.join(piece) + eol).encode("utf-8"))
    limit = _limit_for(nodekb, rel)
    # 单条正文本身就超上限时没法再拆（拆了就不是同一个节点），只能单独成文并让 diag 报体积 warning
    oversize = {"bytes": piece_bytes, "limit": limit} if piece_bytes > limit else None
    doc = _pick_doc(hd, atid, piece_bytes, limit)
    _append_piece(doc["abs"], piece, eol, doc["size"])

    # 再从原文件里摘掉：先写归档再删原文，中途失败也不会丢内容
    del lines[span["start"]: span["end"] + 1]
    # 摘掉后留下的双空行收成一个，否则反复归档/恢复会越攒越多
    while (span["start"] > 0 and span["start"] < len(lines)
           and lines[span["start"]].strip() == "" and lines[span["start"] - 1].strip() == ""):
        del lines[span["start"]]
    _write_text(abs_, eol.join(lines))

    idx = _read_index(hd)
    idx["entries"][atid] = {
        "kind": node["kind"],
        "tid": node["tid"],
        "file": rel,
        "title": node["title"],
        "type": node["type"],
        "parent": node["parent_tid"],
        "head": head,
        "renamed": renamed,
        "oversize": oversize,
        "after": prev_anchor,
        "before": next_anchor,
        "doc": _rel_of(nodekb, doc["abs"]),
        "at": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }
    _write_index(hd, idx)

    return {
        "rel": rel,
        "abs": abs_,
        "tid": atid,
        "original_tid": node["tid"],
        "kind": node["kind"],
        "hidden": True,
        "archived_to": _rel_of(nodekb, doc["abs"]),
        "created": doc["created"],
        "renamed": renamed,
        "oversize": oversize,
    }


def _find_wrapper(lines: list[str], tid: str, rel: str) -> Optional[dict]:
    """找到归档文档里包着这个 TID 的显式节点块。"""
    for i, line in enumerate(lines):
        t = line.lstrip()
        if not t.startswith("<node"):
            continue
        m = re.search(r'\bname\s*=\s*("([^"]*)"|\'([^\']*)\')', line)
        if not m or (m.group(2) if m.group(2) is not None else m.group(3)) != tid:
            continue
        return _node_span(lines, {"tid": tid, "source": f"#L{i + 1}"}, rel)
    return None


def _restore_archived(nodekb: str, nodes: dict, node: dict) -> dict:
    abs_ = _file_of(node)
    hd = os.path.dirname(abs_)
    idx = _read_index(hd)
    entry = idx["entries"].get(node["tid"])
    if not entry:
        _fail(f"「{node['tid']}」身上有隐藏标记，但 {INDEX} 里没有归档记录——"
              f"它可能是手写的 {{hidden}}/hidden=\"true\"，直接改标记取消即可")

    doc_rel = entry["doc"]
    doc_abs = os.path.abspath(os.path.join(nodekb, doc_rel))
    if not os.path.exists(doc_abs):
        _fail(f"归档文档不见了: {doc_rel}（{INDEX} 里的记录还在；先手动核对）")
    raw = _read_text(doc_abs)
    eol = _eol_of(raw)
    doc_lines = _split_all(raw)
    span = _find_wrapper(doc_lines, node["tid"], doc_rel)
    if not span:
        _fail(f"归档文档 {doc_rel} 里找不到 <node name=\"{node['tid']}\"> 的开标签")
    inner = ""
    if span.get("inline"):
        inner = re.sub(r"</node>[\s\S]*$", "", re.sub(r"^[^>]*>", "", doc_lines[span["start"]])).strip()
    body = [inner] if span.get("inline") and inner else ([] if span.get("inline")
                                                        else doc_lines[span["start"] + 1: span["end"]])
    del doc_lines[span["start"]: span["end"] + 1]
    if not "".join(doc_lines).strip():
        os.remove(doc_abs)
    else:
        _write_text(doc_abs, eol.join(doc_lines))

    # 还原成原来的形态：段节点是原标题行，显式节点是原开标签（都按归档时记下的原文回写）
    def q(s) -> str:
        return re.sub(r"[\r\n]+", " ", str(s if s is not None else "").replace('"', "'")).strip()

    head = entry.get("head") or (
        f"## {entry['title']}" if entry["kind"] == "section"
        else f'<node name="{q(node["tid"])}"'
             + (f' title="{q(entry["title"])}"' if entry.get("title") and entry["title"] != node["tid"] else "")
             + ">"
    )
    restored = (
        [head, *body] if entry["kind"] == "section"
        else [re.sub(r'\s+hidden(\s*=\s*("[^"]*"|\'[^\']*\'|\S+))?', "", head, count=1), *body, "</node>"]
    )

    src_abs = os.path.abspath(os.path.join(nodekb, entry["file"]))
    if not os.path.exists(src_abs):
        _fail(f"原文件不见了: {entry['file']}（归档内容仍在 {doc_rel}）")
    src_raw = _read_text(src_abs)
    src_eol = _eol_of(src_raw)
    src_lines = _split_all(src_raw)

    at = len(src_lines)

    def same_file(n: Optional[dict]) -> bool:
        return bool(n) and os.path.normcase(os.path.normpath(_file_of(n))) == \
            os.path.normcase(os.path.normpath(src_abs))

    # 兼容旧索引里的裸 TID 字符串；新索引用 {kind,title} / {kind,tid}
    def resolve_anchor(a):
        if not a:
            return None
        if isinstance(a, str):
            return nodes.get(a)
        if a.get("tid"):
            return nodes.get(a["tid"])
        for n in nodes.values():
            if (n["kind"] == a.get("kind") and n["title"] == a.get("title") and same_file(n)):
                return n
        return None

    anchor_after = resolve_anchor(entry.get("after"))
    anchor_before = resolve_anchor(entry.get("before"))
    if same_file(anchor_after):
        at = min(_last_line_of(anchor_after), len(src_lines))
    elif same_file(anchor_before):
        at = max(0, _line_of(anchor_before) - 1)
    rest = list(restored)
    if at > 0 and src_lines[at - 1].strip() != "":
        rest.insert(0, "")
    if at < len(src_lines) and src_lines[at].strip() != "":
        rest.append("")
    src_lines[at:at] = rest
    _write_text(src_abs, src_eol.join(src_lines))

    # 归档时因为标题没编号而改了 TID 的，子节点里写死的 parent 要跟着改回来
    if entry.get("renamed") and entry["kind"] == "section":
        fresh = mdlib.parse_library(nodekb, [])
        rest_node = None
        for n in fresh.values():
            if (n["kind"] == "section" and same_file(n) and _line_of(n) == at + 1):
                rest_node = n
                break
        if rest_node and rest_node["tid"] != entry["renamed"]["to"]:
            block = _reparent_lines(src_lines[at: at + len(rest)], entry["renamed"]["to"], rest_node["tid"])
            src_lines[at: at + len(rest)] = block
            _write_text(src_abs, src_eol.join(src_lines))

    del idx["entries"][node["tid"]]
    if idx["entries"]:
        _write_index(hd, idx)
    elif os.path.exists(_index_path(hd)):
        os.remove(_index_path(hd))

    return {"rel": entry["file"], "abs": src_abs, "tid": node["tid"], "kind": entry["kind"],
            "hidden": False, "archived_to": doc_rel}


# ── 手写标记的兼容路径（1.6.0 之前的载体，恢复时直接去标记） ────────────────


def _strip_section_marker(nodekb: str, node: dict) -> dict:
    abs_ = _file_of(node)
    raw = _read_text(abs_)
    eol = _eol_of(raw)
    lines = _split_all(raw)
    at = _line_of(node) - 1
    if at < 0 or not mdlib.HIDDEN_SUFFIX.search(lines[at] or ""):
        _fail(f"「{node['tid']}」的标题里没有 {{hidden}}")
    lines[at] = mdlib.HIDDEN_SUFFIX.sub("", lines[at])
    _write_text(abs_, eol.join(lines))
    return {"rel": _rel_of(nodekb, abs_), "abs": abs_, "tid": node["tid"], "kind": "section", "hidden": False}


def _strip_node_marker(nodekb: str, node: dict) -> dict:
    abs_ = _file_of(node)
    raw = _read_text(abs_)
    eol = _eol_of(raw)
    lines = _split_all(raw)
    at = _line_of(node) - 1
    line = lines[at] or ""
    attr_re = re.compile(r'\s+hidden\s*=\s*("[^"]*"|\'[^\']*\')')
    if not attr_re.search(line):
        _fail(f"「{node['tid']}」的开标签里没有 hidden 属性")
    lines[at] = attr_re.sub("", line, count=1)
    _write_text(abs_, eol.join(lines))
    return {"rel": _rel_of(nodekb, abs_), "abs": abs_, "tid": node["tid"], "kind": "node", "hidden": False}


def _toggle_file(nodekb: str, node: dict, hidden: bool) -> dict:
    """文件节点：整份文件移进 / 移出同目录的 `.hidden/`。"""
    if not _file_of(node):
        _fail(f"「{node['tid']}」没有文件路径信息，无法做文件级归档")
    abs_ = os.path.normpath(_file_of(node))
    if not os.path.exists(abs_):
        _fail(f"文件不存在: {_rel_of(nodekb, abs_)}")
    dir_ = os.path.dirname(abs_)
    name = os.path.basename(abs_)
    in_archive = os.path.basename(dir_) == ".hidden"
    if hidden:
        if in_archive:
            _fail(f"「{node['tid']}」已经是归档文件（就在 .hidden/ 里）")
        hd = os.path.join(dir_, ".hidden")
        dest = os.path.join(hd, name)
        if os.path.exists(dest):
            _fail(f"归档目录里已有同名文件: {_rel_of(nodekb, dest)}（先手动处理，避免覆盖）")
        os.makedirs(hd, exist_ok=True)
        os.rename(abs_, dest)
        return {
            "rel": _rel_of(nodekb, dest), "abs": dest, "tid": node["tid"], "kind": "file",
            "hidden": True, "moved": f"{_rel_of(nodekb, abs_)} → {_rel_of(nodekb, dest)}",
        }
    if not in_archive:
        _fail(f"「{node['tid']}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点")
    dest = os.path.join(os.path.dirname(dir_), name)
    if os.path.exists(dest):
        _fail(f"上级目录已有同名文件: {_rel_of(nodekb, dest)}（先手动处理，避免覆盖）")
    os.rename(abs_, dest)
    return {
        "rel": _rel_of(nodekb, dest), "abs": dest, "tid": node["tid"], "kind": "file",
        "hidden": False, "moved": f"{_rel_of(nodekb, abs_)} → {_rel_of(nodekb, dest)}",
    }


def _origin_of(abs_: str) -> str:
    """目录当前所在位置的原位置：…/.hidden/<名字> → …/<名字>；不在归档里就返回自身。"""
    dir_ = os.path.dirname(abs_)
    if os.path.basename(dir_) != ".hidden":
        return abs_
    return os.path.join(os.path.dirname(dir_), os.path.basename(abs_))


def _hidden_depth(nodekb: str, abs_: str) -> int:
    """从库根到 abs_ 之间有几层 .hidden（>1 说明它被套在别的归档目录里）。"""
    rel = os.path.relpath(os.path.normpath(abs_), os.path.normpath(nodekb))
    return sum(1 for seg in rel.split(os.sep) if seg == ".hidden")


def _toggle_folder(nodekb: str, node: dict, hidden: bool) -> dict:
    """文件夹节点：整个目录移进 / 移出同目录的 `.hidden/`（整棵搬，TID 不变）。"""
    if not node.get("dir"):
        _fail(f"「{node['tid']}」没有目录路径信息，无法做目录级归档")
    abs_ = os.path.normpath(str(node["dir"]))
    if abs_ == os.path.normpath(nodekb):
        _fail("库根目录不能归档")
    if not os.path.isdir(abs_):
        _fail(f"目录不存在: {_rel_of(nodekb, abs_)}")
    dir_ = os.path.dirname(abs_)
    name = os.path.basename(abs_)
    in_archive = os.path.basename(dir_) == ".hidden"
    if hidden:
        if node.get("hidden_self"):
            _fail(f"「{node['tid']}」已经属于归档内容（在 .hidden/ 目录里）")
        if node.get("hidden"):
            _fail(f"「{node['tid']}」因为父节点隐藏而不可见；要把它单独归档，先取消父节点的隐藏")
        dest = os.path.join(dir_, ".hidden", name)
        if os.path.exists(dest):
            _fail(f"归档目录里已有同名目录: {_rel_of(nodekb, dest)}（先手动处理，避免覆盖）")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        os.rename(abs_, dest)
        return {
            "rel": _rel_of(nodekb, dest), "abs": dest, "tid": node["tid"], "kind": "folder",
            "hidden": True, "moved": f"{_rel_of(nodekb, abs_)} → {_rel_of(nodekb, dest)}",
        }
    if not node.get("hidden_self"):
        _fail(f"「{node['tid']}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点")
    # 直接父目录是 .hidden/ 之外，路径上还套着别的 .hidden/ 也算「在归档内部」：
    # 先归档 plans/2025 再归档 plans 时，内层会落在 …/.hidden/plans/.hidden/2025。
    if not in_archive or _hidden_depth(nodekb, abs_) > 1:
        _fail(f"「{node['tid']}」在归档目录内部，不能单独恢复；先恢复外层目录")
    dest = os.path.join(os.path.dirname(dir_), name)
    if os.path.exists(dest):
        _fail(f"上级目录已有同名目录: {_rel_of(nodekb, dest)}（先手动处理，避免覆盖）")
    os.rename(abs_, dest)
    return {
        "rel": _rel_of(nodekb, dest), "abs": dest, "tid": node["tid"], "kind": "folder",
        "hidden": False, "moved": f"{_rel_of(nodekb, abs_)} → {_rel_of(nodekb, dest)}",
    }


def set_hidden(nodekb: str, nodes: dict, target: str, hidden: bool) -> dict:
    """归档（hidden=True）/ 恢复（hidden=False）一个节点。

    target：节点 TID（文件 / 文件夹 / 段 / `<node>` 均可），或库内相对路径
    （文件夹恢复时原位置与归档后的 `.hidden/…` 位置都认）。
    返回 {rel, abs, tid, kind, hidden, moved?/archived_to?, created?, renamed?, oversize?}。
    """
    t = str(target or "").strip()
    if not t:
        _fail("target 必填：节点 TID（文件、文件夹、`##` 段、`<node>` 都可以），或库内相对路径（.md / 目录）")
    node = nodes.get(t)
    if not node:
        looks_path = bool(re.search(r"\.md$", t, re.I)) or "/" in t or "\\" in t
        if not looks_path:
            _fail(f"库里没有节点「{t}」。kb_read mode=toc 可查 TID。")
        abs_ = os.path.abspath(os.path.join(nodekb, t))
        node = next((n for n in nodes.values()
                     if n["kind"] == "file" and os.path.normpath(_file_of(n)) == os.path.normpath(abs_)), None)
        if not node:
            node = next((n for n in nodes.values()
                         if n["kind"] == "folder" and n.get("dir")
                         and (os.path.normpath(str(n["dir"])) == os.path.normpath(abs_)
                              or _origin_of(os.path.normpath(str(n["dir"]))) == os.path.normpath(abs_))), None)
        if not node:
            _fail(f"库里没有这个文件/目录节点: {_rel_of(nodekb, abs_)}")
    if node["kind"] == "root" or node["tid"] == mdlib.ROOT_TID:
        _fail("「root」是库根节点，不能归档")
    if node["kind"] == "folder":
        return _toggle_folder(nodekb, node, hidden)
    if node["kind"] == "file":
        if hidden and node.get("hidden_self"):
            _fail(f"「{node['tid']}」已经是归档文件（就在 .hidden/ 里）")
        if not hidden and not node.get("hidden_self"):
            _fail(f"「{node['tid']}」不在 .hidden/ 里；它若不可见是被父节点带隐藏的，先取消父节点")
        return _toggle_file(nodekb, node, hidden)
    if hidden:
        if node.get("hidden_self"):
            _fail(f"「{node['tid']}」已经是隐藏节点")
        if node.get("hidden"):
            _fail(f"「{node['tid']}」因为父节点隐藏而不可见；要把它单独归档，先取消父节点的隐藏")
        return _archive_node(nodekb, nodes, node)
    if not node.get("hidden"):
        _fail(f"「{node['tid']}」本来就不是隐藏节点")
    # 归档过（`.hidden/` 里的容器节点）→ 按索引还原；手写标记 → 直接去标记
    dir_abs = os.path.dirname(_file_of(node))
    if os.path.basename(dir_abs) == ".hidden" and node["tid"] in _read_index(dir_abs)["entries"]:
        return _restore_archived(nodekb, nodes, node)
    if node["kind"] == "section":
        return _strip_section_marker(nodekb, node)
    return _strip_node_marker(nodekb, node)
