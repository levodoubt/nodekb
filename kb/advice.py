"""advice —— 知识库「可改进」建议。

和 warnings 的区别：warnings 是「你写坏了」（悬空引用、重复 TID），
advice 是「写对了、但结构上还能更省」——不影响 exit_code，CI 不该因为它失败。

每条 advice 都带 fix：告诉 Agent 具体怎么改。只报能改的，不报主观的。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Optional

from . import parse

MIN_STR = 8
MAX_STR = 80


def _strip_fences(text: str) -> str:
    """抹掉围栏块（``` 与 ~~~，同一份口径），保留换行与偏移。"""
    s = text or ""
    regions = [(a, b) for a, b in parse.code_regions(s) if "\n" in s[a:b]]
    if not regions:
        return s
    out = []
    pos = 0
    for a, b in regions:
        out.append(s[pos:a])
        out.append(re.sub(r"[^\n]", " ", s[a:b]))
        pos = b
    out.append(s[pos:])
    return "".join(out)


def _candidate_lines(node: dict) -> list[str]:
    """候选「重复字面值」：整行、长度 8–80、不是语法/标题/表格/引用/公式/小标签。"""
    out = []
    for raw in _strip_fences(node.get("content") or "").split("\n"):
        line = raw.strip()
        if len(line) < MIN_STR or len(line) > MAX_STR:
            continue
        if re.match(r"^(#|<|\||\[\[|\]\(|[-*+]\s|\d+\.\s|>|!\[|\\|\$\$)", line):
            continue
        if re.match(r"^(https?:|/|[A-Za-z]:\\)", line):
            continue
        # 小标签、公式、代码味太重的一律不算「值」
        if re.match(r"^(\*\*|__).+(\*\*|__)[:：]?$", line):
            continue
        if re.search(r"[:：]$", line):
            continue
        if re.search(r"\$|\\[A-Za-z]", line):
            continue
        if not re.search(r"[\w\u4e00-\u9fff]", line):
            continue
        # 纯符号/结构性行（如 "---" "==="）没有信息量
        if len(re.findall(r"[\w\u4e00-\u9fff]", line)) < 4:
            continue
        out.append(line)
    return out


def compute_advice(nodes: dict, defs: dict, lib_root: Optional[str], opts: Optional[dict] = None) -> list:
    """六类建议：merge-fragments / extract-tscl / missing-entry / missing-h1 /
    long-section / example-tscl。

    opts: {minFragNodes=10, fragChars=500, longSection=10000, maxItems=5, display=True, limit}
    display=False 整块关闭；limit 显式给了（含 0）就以它为准，0 表示不设上限。
    """
    opts = opts or {}
    if opts.get("display") is False:
        return []
    min_frag_nodes = opts.get("minFragNodes") or 10
    frag_chars = opts.get("fragChars") or 500
    long_section = opts.get("longSection") or 10000
    max_items = opts.get("maxItems") or 5
    # limit 与 maxItems：maxItems 是「默认最多几条」，limit 是「显式说要几条」——
    # 显式给了 limit: 0 的人要的是「全都给我」，不能被 maxItems 悄悄截断。
    limit_given = "limit" in opts and opts["limit"] is not None
    cap = int(opts["limit"]) if limit_given else max_items
    out: list[dict] = []

    def rel_of(abs_path: str) -> str:
        if lib_root:
            rel = os.path.relpath(abs_path, lib_root).replace(os.sep, "/")
            return os.path.basename(abs_path) if rel.startswith("..") else rel
        return abs_path

    # ① 碎片文件：同一个父节点下大量「整篇都很小」的文件，说明该合并。
    # 判据必须看整篇（子树总量），不能只看文件节点自己的正文：正文全在 ## 段里，
    # 「一文件一章节」正是推荐的组织方式。
    kids: dict[str, list] = {}
    for n in nodes.values():
        if n["parent_tid"] is None:
            continue
        kids.setdefault(n["parent_tid"], []).append(n)

    def subtree_len(root: dict) -> int:
        total = 0
        stack = [root]
        while stack:
            cur = stack.pop()
            total += len(cur.get("content") or "")
            stack.extend(kids.get(cur["tid"]) or [])
        return total

    for parent_tid, list_ in kids.items():
        files = [k for k in list_ if k.get("kind") == "file"]
        small = [k for k in files if subtree_len(k) < frag_chars]
        if len(files) >= min_frag_nodes and len(small) >= min_frag_nodes:
            out.append({
                "code": "merge-fragments",
                "node": parent_tid,
                "message": f"{parent_tid} 下有 {len(small)} 个 md 整篇不足 {frag_chars} 字符",
                "fix": "可考虑按主题合并成较少文件，或把重复片段提成一个 [[tscl=\"…\"]] 定义。",
            })

    # ② 重复字面值：同一串出现在 ≥2 个节点里，且不在定义里 → 建议提成 tscl
    defs_text = [str(d.get("body") or "") for d in defs.values()]
    where: dict[str, list[str]] = {}
    for n in nodes.values():
        seen: set = set()
        for line in _candidate_lines(n):
            if line in seen:
                continue  # 同一个节点里出现两次不算「散在多处」
            seen.add(line)
            where.setdefault(line, []).append(n["tid"])
    dups = [
        {"line": line, "owners": owners}
        for line, owners in where.items()
        if len(owners) >= 2 and not any(line in t for t in defs_text)
    ]
    dups.sort(key=lambda d: (-len(d["owners"]), len(d["line"])))
    for d in dups[:2]:
        owners = d["owners"]
        out.append({
            "code": "extract-tscl",
            "message": f"同一句出现在 {len(owners)} 个节点：{'、'.join(owners[:3])}{' 等' if len(owners) > 3 else ''}",
            "fix": (
                f"把「{d['line'][:40]}{'…' if len(d['line']) > 40 else ''}」定义一次："
                "<tscl id=\"…\">…</tscl>，各引用处写 [[tscl=\"…\"]]。改一次即全库同步。"
                "如果该句非有价值信息，可无视本 advice。"
            ),
        })

    # ③ 库根缺入口
    if lib_root:
        entry = Path(lib_root) / "index" / "entry.md"
        if not entry.exists():
            out.append({
                "code": "missing-entry",
                "node": "index",
                "message": "库根没有 index/entry.md（入口）",
                "fix": '`kb_write(kb="<库>", target="index/entry.md", mode="create")` 写一个入口：这个库有哪几个主题、各自在哪个 TID。',
            })

    # ④ 文件没有 H1：树里只剩文件名，看不出主题
    no_h1 = 0
    no_h1_sample: list[str] = []
    for n in nodes.values():
        if n.get("kind") != "file":
            continue
        src_path = str(n.get("source") or "").split("#")[0]
        if not src_path:
            continue
        file = src_path if os.path.isabs(src_path) else os.path.join(lib_root or ".", src_path)
        try:
            head = Path(file).read_text(encoding="utf-8", errors="replace")[:400]
        except OSError:
            continue
        if not re.search(r"^#\s+", head, re.M):
            no_h1 += 1
            if len(no_h1_sample) < 2:
                no_h1_sample.append(rel_of(str(n.get("source") or "").split("#")[0]))
    if no_h1:
        out.append({
            "code": "missing-h1",
            "message": f"{no_h1} 个 md 没有一级标题（如 {'、'.join(no_h1_sample)}）",
            "fix": "每个 md 第一行写 `# 主题名`。否则节点树里只有文件名，读者看不出这页讲什么。",
        })

    # ⑤ 段节点过长：抽取粒度失效
    long_list = [
        {"tid": n["tid"], "len": len(n.get("content") or "")}
        for n in nodes.values()
        if n.get("kind") == "section" and len(n.get("content") or "") > long_section
    ]
    if long_list:
        long_list.sort(key=lambda x: -x["len"])
        top = "、".join(f"{x['tid']}（{x['len']} 字符）" for x in long_list[:3])
        out.append({
            "code": "long-section",
            "message": f"{len(long_list)} 个段节点超过 {long_section} 字符（阈值 advice.longSection，可配）：{top}",
            "fix": (
                "按 `##` 把这段拆成多节（`###` 不建节点，拆了还是同一段），再把稳定的事实提成 `<tscl>` 定义——"
                "整段读进来太贵。注意拆节会重排位置型 TID（`文件:2.1` 这类），已有链接会漂："
                "要稳定锚点就配显式 `<node>`，或提到独立文件、原节留一行指针。"
            ),
        })

    # ⑥ 定义体里像吞进了正文：示例被当成定义（行首的 <tscl …> 会真的开定义块）。
    # 判据：定义体里出现围栏外的 `## ` 标题行或 `<node` 标签——真定义是一句话或一张小表。
    swallowed = []
    for d in defs.values():
        body = str(d.get("body") or "")
        if not body:
            continue
        has_heading = re.search(r"(^|\n)[ \t]*##[ \t]", body)
        has_node = re.search(r"(^|\n)[ \t]*<node\b", body)
        if not has_heading and not has_node:
            continue
        swallowed.append({
            "id": d["id"], "tid": d["ownerTid"], "len": len(body),
            "why": "`<node>` 节点" if has_node else "`##` 标题",
        })
    if swallowed:
        swallowed.sort(key=lambda x: -x["len"])
        top = "、".join(f"「{x['id']}」（{x['len']} 字符，在 {x['tid']}）" for x in swallowed[:2])
        out.append({
            "code": "example-tscl",
            "node": swallowed[0]["tid"],
            "message": f"{len(swallowed)} 个定义体里带着 {swallowed[0]['why']}：{top}——多半是把示例写成了定义",
            "fix": (
                "`<tscl …>` 出现在行首就是真定义，后面没写 `</tscl>` 会一路吞到下一个闭合标签。"
                "示例请放进 ``` 围栏（围栏里不解析），或改成行内写法；真要定义就把值收成一句话、`</tscl>` 紧跟在后面。"
            ),
        })

    return out[:cap] if cap > 0 else out
