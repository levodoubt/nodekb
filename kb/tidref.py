"""tidref —— 散文与行内代码里「TID 形状」文本的可解析性检查（对齐 Node 1.5.12）。

为什么单独一层：kb_diag 校验的只是 `[[node="…"]]` / `[[tscl="…"]]` 两种真引用，
而各库的维护手册都要求「讲语法时把示例写进反引号」——于是 `doc:01:1.6` 这种手写错的
TID 全库没人管，要等读者撞上才发现。

口径（宁可漏报，也不误报）：
- 只看围栏外的行：围栏里是命令与示例，误报太多。
- 先抹掉真引用、URL、markdown 链接目标——那些已有专门校验或与 TID 无关。
- token 形如 `命名空间:其余`，且命名空间必须是**本库真实存在的**（某个 TID 的首段、目录 type、root）。
- 能解析（精确 / 三级前缀 / tscl 定义 id）就跳过；小写后能解析 → 报「TID 一律小写」。
- 其余报「不可解析」，并给最多 3 个最接近的候选（同命名空间、末段相同或包含）。
"""

from __future__ import annotations

import re
from typing import Optional

from . import parse
from .render import resolve_path

MAX_ITEMS = 20

# 去掉 URL 与 markdown 链接目标（链接文本保留：那里也可能写着 TID）
_URL_RE = re.compile(r"https?://\S+")
_MD_TARGET_RE = re.compile(r"\]\([^)]*\)")
# 真引用（[[node=]] / [[tscl=]] / 旧式裸引用）已由 diag 校验，这里抹掉免得重复计数
_REF_RE = re.compile(r"\[\[[^\]]*\]\]")

# token：`命名空间:其余`，命名空间以字母开头；前后不能再接路径分隔符/冒号（避免截断 a:b:c）
# \w 用 ASCII 口径，与 Node 一致（CJK 字符算边界）
TOKEN_RE = re.compile(
    r"(^|[^A-Za-z0-9_:/.\\-])([A-Za-z][A-Za-z0-9._-]*:[A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9\u4e00-\u9fff:._-]*)"
)
# 占位符与反例：手册里写「`doc:x:1.1` 这种简写不合法」是教学示例不是笔误
PLACEHOLDER_RE = re.compile(r"^(slug|name|tid|id|xxx|yyy|x|y)(:.*)?$", re.I)
# 同一行里出现 `doc/03-build.md` 这种「路径 → TID」的对照时，`doc:03-build` 是示例不是笔误
PATH_RE = re.compile(
    r"([A-Za-z][A-Za-z0-9._-]*)/([A-Za-z0-9\u4e00-\u9fff._-]+(?:/[A-Za-z0-9\u4e00-\u9fff._-]+)*)\.md\b"
)


def tid_namespaces(nodes: dict) -> set:
    """本库「合法的命名空间」：所有 TID 的首段 + 目录节点的 type + root。"""
    ns = {"root"}
    for n in nodes.values():
        tid = str(n.get("tid") or "")
        first = tid.split(":")[0]
        if first and first != tid:
            ns.add(first)
        if n.get("kind") == "folder" and n.get("type"):
            ns.add(str(n["type"]))
    return ns


def _mask_line(line: str) -> str:
    def blank(m: re.Match) -> str:
        return " " * len(m.group(0))

    return _MD_TARGET_RE.sub(blank, _REF_RE.sub(blank, _URL_RE.sub(blank, line)))


def _resolves(nodes: dict, defs: dict, token: str) -> Optional[str]:
    if token in nodes:
        return token
    if defs and token in defs:
        return token
    try:
        hit = resolve_path(nodes, token)
        if hit:
            return hit
    except Exception:
        pass  # 前缀有歧义：不算解析成功，但也别当场炸
    return None


def _nearest(nodes: dict, token: str, ns: str) -> list[str]:
    """最接近的几个候选：同命名空间，且末段相同或互相包含（简写/漏写文件名时最有用）。"""
    last = token[token.rfind(":") + 1:]
    out = []
    for tid in nodes:
        if tid == token or not tid.startswith(ns + ":"):
            continue
        tid_last = tid[tid.rfind(":") + 1:]
        if tid.endswith(":" + last) or last in tid or last in tid_last:
            out.append(tid)
    return sorted(out)[:3]


def stale_tid_warnings(nodes: dict, defs: dict, ignore: Optional[list] = None,
                       skip: Optional[set] = None) -> list[str]:
    """散文里形如 TID 的文本核对。

    ignore: 正则列表（diag_ignore.json 的 tids 组）；skip = 已按「悬空引用」报过的 id，
    同一处不再重复报一条「不可解析的 TID 文本」。
    """
    ignore = ignore or []
    ns = tid_namespaces(nodes)
    seen: set = set()
    out: list[str] = []
    for node in nodes.values():
        content = node.get("content") or ""
        lines = content.replace("\r\n", "\n").split("\n")
        fence = parse.make_fence_tracker()
        for i, raw in enumerate(lines):
            if fence(raw) != "outside":
                continue
            line = _mask_line(raw)
            # 本行里「路径 → TID」的对照（`doc/03-build.md` ⇒ `doc:03-build`）是示例
            illustrated = []
            for pm in PATH_RE.finditer(raw):
                segs = pm.group(2).split("/")
                illustrated.append(pm.group(1) + ":" + ":".join(segs))
                illustrated.append(pm.group(1) + ":" + segs[-1])
            for m in TOKEN_RE.finditer(line):
                token = m.group(2)
                if not token or (token + "\0" + node["tid"]) in seen:
                    continue
                cut = token.find(":")
                name = token[:cut]
                if not cut or name not in ns:
                    continue
                if re.search(r"\.\.|\.$", token):
                    continue
                # 紧挨在 ×/✗ 前缀后面的（允许空格/反引号），是手册里刻意写的反例
                at = m.start() + len(m.group(1))
                if re.search(r"[×✗]", raw[max(0, at - 6):at]):
                    continue
                rest = re.sub(r"[,.;:]+$", "", token[cut + 1:])  # 句末标点不算 TID 的一部分
                if not rest or PLACEHOLDER_RE.match(rest):
                    continue
                clean = name + ":" + rest
                if any(clean == p or clean.startswith(p + ":") for p in illustrated):
                    continue
                if any(rx.search(clean) for rx in ignore):
                    continue
                if skip and clean in skip:
                    continue
                if _resolves(nodes, defs, clean):
                    continue
                seen.add(clean + "\0" + node["tid"])
                # 行号按**文件行号**报：node.lines 与 content 逐行对齐
                node_lines = node.get("lines") or []
                line_no = node_lines[i] if i < len(node_lines) and node_lines[i] else i + 1
                lower = clean.lower()
                if lower != clean and _resolves(nodes, defs, lower):
                    out.append(
                        f"TID 大小写不合规: {node['tid']} 文件第 {line_no} 行「{clean}」"
                        f"→ 应写「{lower}」（TID 一律小写）"
                    )
                else:
                    near = _nearest(nodes, clean, name)
                    out.append(
                        f"不可解析的 TID 文本: {node['tid']} 文件第 {line_no} 行「{clean}」"
                        + (f"；最接近: {'、'.join(near)}" if near else "")
                    )
                if len(out) >= MAX_ITEMS:
                    return out
    return out
