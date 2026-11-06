"""tscl 语法解析：`<tscl id="TID">` 定义、`[[…]]` 引用、slug 归一化。

与 Node 版 dsh-nodekb/lib/engine/parse.js 逐条对应（1.1 起双语法）：

- 定义：`<tscl id="TID">任意文本</tscl>`（ID 单点声明，全库唯一；允许跨行）
- 引用：`[[node="tid 或相对路径"]]` → 链接（不展开正文）
        `[[tscl="id"]]`          → 值嵌入（替换成定义体）
        `[[tid]]`                → 旧语法，1.x 兼容并按目标类型推断，2.0 移除
- 代码围栏与行内代码里的标记一律当「示例」：不解析、不计引用、改名不动
- 围栏定义全库只此一份（make_fence_tracker）：``` 与 ~~~ 同等，
  闭围栏须同字符且不短于开围栏，行首缩进 ≤3 空格
"""

from __future__ import annotations

import re
from typing import Iterator

CJK = r"\u4e00-\u9fff"

TSCL_RE = re.compile(r'<tscl id="([^"]+)">(.*?)</tscl>', re.S)
# 三种引用合一：组 1=node 组 2=tscl 组 3=legacy（渲染与检索用）
ANY_REF_RE = re.compile(
    r'\[\[node\s*=\s*"([^"]+)"\]\]'
    r'|\[\[tscl\s*=\s*"([^"]+)"\]\]'
    r'|\[\[(?!node\s*=|tscl\s*=)([a-zA-Z0-9\u4e00-\u9fff:._-]+)\]\]'
)
LEGACY_REF_RE = re.compile(r"\[\[(?!node\s*=|tscl\s*=)([a-zA-Z0-9\u4e00-\u9fff:._-]+)\]\]")

TID_RE = re.compile(f"^[a-z0-9{CJK}][a-z0-9{CJK}:._-]*$")
# 节点类型名：不含冒号（避免与 TID 前缀分隔符混淆）
TYPE_RE = re.compile(f"^[a-z0-9{CJK}][a-z0-9{CJK}_-]*$")

# 属性解析：双引号与单引号都认（`<node name='x' parent="y">` 等价）
ATTR_RE = re.compile(r"(\w+)\s*=\s*(?:\"([^\"]*)\"|'([^']*)')")

_FENCE_LINE_RE = re.compile(r"^\s{0,3}(`{3,}|~{3,})\s*(.*)$")


def is_valid_tid(tid: str) -> bool:
    """TID 合法性：小写字母/数字/CJK 开头，仅含 a-z0-9 CJK : . _ -。"""
    return bool(TID_RE.match(tid))


def is_valid_type(type_: str) -> bool:
    """节点类型名（可自定义）：小写字母/数字/CJK 开头，仅 a-z0-9 CJK _ -，不含冒号。"""
    return bool(TYPE_RE.match(type_))


def slugify(name: str) -> str:
    """文件名/标题 → TID 段：保留字母数字/CJK/._-，其余转 '-'，压缩连续 '-'，去两端 -_。"""
    s = name.lower()
    s = re.sub(r"[^\w\u4e00-\u9fff._-]", "-", s, flags=re.UNICODE)
    s = re.sub(r"-+", "-", s)
    return s.strip("-_")


def make_fence_tracker():
    """围栏状态机：逐行喂入，返回 'fence'（标记行）/'inside'（围栏内）/'outside'。

    全库只此一份围栏定义——parse/write/rename/diag/advice/tidref 全部用它，
    避免「写入时跳过示例、解析时却当真」的静默错位。
    """
    state = {"open": None}

    def feed(line: str) -> str:
        m = _FENCE_LINE_RE.match(line)
        if state["open"] is None:
            if m:
                state["open"] = m.group(1)
                return "fence"
            return "outside"
        if m and m.group(1)[0] == state["open"][0] and len(m.group(1)) >= len(state["open"]) and m.group(2).strip() == "":
            state["open"] = None
            return "fence"
        return "inside"

    return feed


def code_regions(text: str) -> list[tuple[int, int]]:
    """代码区段（围栏块 + 行内代码），[start, end) 半开区间，按出现顺序。"""
    s = text
    regions: list[tuple[int, int]] = []
    offset = 0
    open_start = -1
    open_mark = ""
    for line in s.split("\n"):
        m = re.match(r"^\s{0,3}(`{3,}|~{3,})", line)
        if m:
            if open_start < 0:
                open_start = offset
                open_mark = m.group(1)
            elif m.group(1)[0] == open_mark[0] and len(m.group(1)) >= len(open_mark):
                regions.append((open_start, offset + len(line)))
                open_start = -1
        offset += len(line) + 1
    if open_start >= 0:
        regions.append((open_start, len(s)))
    for m in re.finditer(r"(`+)([^`\n]*?)\1", s):
        start = m.start()
        if not any(a <= start < b for a, b in regions):
            regions.append((start, start + len(m.group(0))))
    return regions


def in_code(regions: list[tuple[int, int]], index: int) -> bool:
    return any(a <= index < b for a, b in regions)


def parse_attrs(line: str) -> dict[str, str]:
    """解析 `<node name="x" parent='y'>` 里的属性（单双引号等价）。"""
    out: dict[str, str] = {}
    for m in ATTR_RE.finditer(line):
        out[m.group(1)] = m.group(2) if m.group(2) is not None else m.group(3)
    return out


def extract_refs_struct(content: str) -> list[dict]:
    """一次扫过三种引用（保序），返回 [{kind, id, raw, index}]。

    围栏与行内代码里的 `[[…]]` 是「示例」，不是引用：跳过。
    """
    regions = code_regions(content)
    out: list[dict] = []
    for m in ANY_REF_RE.finditer(content):
        if in_code(regions, m.start()):
            continue
        if m.group(1) is not None:
            kind, tid = "node", m.group(1)
        elif m.group(2) is not None:
            kind, tid = "tscl", m.group(2)
        else:
            kind, tid = "legacy", m.group(3)
        out.append({"kind": kind, "id": tid, "raw": m.group(0), "index": m.start()})
    return out


def extract_refs(content: str) -> list[str]:
    """提取全部 [[TID]] 裸引用（legacy，保序允许重复）。兼容旧调用方（webui 图谱）。"""
    return [m.group(1) for m in LEGACY_REF_RE.finditer(content)]


def extract_defs(content: str) -> list[tuple[str, str]]:
    """提取全部 <tscl> 定义，返回 [(tid, 文本)]（保序）。代码块里的定义是示例，不算。"""
    regions = code_regions(content)
    return [
        (m.group(1), m.group(2))
        for m in TSCL_RE.finditer(content)
        if not in_code(regions, m.start())
    ]


def strip_defs(content: str, ids) -> str:
    """抹掉指定 id 的定义块（整块删除，不只是标签）。代码块里的不算定义，保持原样。"""
    if not ids:
        return content
    regions = code_regions(content)

    def repl(m: re.Match) -> str:
        return "" if (not in_code(regions, m.start()) and m.group(1) in ids) else m.group(0)

    return TSCL_RE.sub(repl, content)


def strip_tags(content: str) -> str:
    """剥离 <tscl> 标签本身，保留内部文本（渲染投影的基础变换）。代码块里的保留原样。"""
    regions = code_regions(content)
    return TSCL_RE.sub(
        lambda m: m.group(0) if in_code(regions, m.start()) else m.group(2), content
    )


def iter_defs(content: str) -> Iterator[tuple[str, str]]:
    for tid, body in extract_defs(content):
        yield tid, body


def find_duplicate_defs(content: str) -> list[str]:
    """同一节点内重复定义的 tid。"""
    seen: dict[str, int] = {}
    for tid, _ in extract_defs(content):
        seen[tid] = seen.get(tid, 0) + 1
    return [tid for tid, n in seen.items() if n > 1]
