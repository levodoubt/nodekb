"""diag —— 结构自检（三档：errors / warnings / advice）。

errors   = 真损坏（悬空引用、循环、孤儿、树环、重复 TID、重复/冲突/悬空的 tscl 定义）→ 退出码 2。
warnings = 疑似漂移（重复块 / 节点内重复行 / 旧语法 / 无人引用的定义 / tidref / rules），默认只报；strict 时算失败。
advice   = 「还能更省」的结构建议（advice.py），不影响退出码，可被 diag_ignore.json 的 advice 规则压掉。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Optional

from . import parse, tidref
from .defs import collect_defs, is_multiline
from .render import TransclusionError, render_node, resolve_path
from .rules import check_rules, load_rules

_POSITIONAL_SEG = re.compile(r"^\d+(\.\d+)*$")
# 手写 <node> 出错（缺 name、孤立 </node>）那行按正文处理，库仍可用 → warning；
# 真损坏（重复 TID、未闭合 node/tscl、树环）不带这个前缀 → error
SOFT_PARSE = re.compile(r"^(显式节点缺|孤立的 </node>)")
DUP_MIN_LEN = 40  # 视为漂移候选的文本块最短长度
DUP_NAV_ALNUM = 24  # 去掉链接/URL 后实义字符少于此值 → 导航/出处样板
IGNORE_FILE = "diag_ignore.json"
URL_RE = re.compile(r"https?://\S+")
MD_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
REF_RE = re.compile(r"\[\[[^\]]*\]\]")
ALNUM_RE = re.compile(r"[\w\u4e00-\u9fff]", re.UNICODE)
BULLET_RE = re.compile(r"^(?:[-*+]\s+|\d+[.)]\s+)")


def lib_root_of(nodes: dict) -> Optional[Path]:
    """从节点 source 反查库根（.nodekb 目录），用于读本地豁免文件。"""
    for n in nodes.values():
        src = (n.get("source") or "").split("#")[0]
        if not src:
            continue
        for parent in Path(src).parents:
            if parent.name == ".nodekb":
                return parent
    return None


def _compile_rules(items) -> list:
    out = []
    for item in items or []:
        try:
            out.append(re.compile(str(item)))
        except re.error:
            continue  # 非法正则跳过
    return out


def _compile_advice_rules(items) -> list:
    """每条减免规则：{code?: RegExp, tid?: RegExp}；两个都缺的那条规则作废。"""
    out = []
    for item in items if isinstance(items, list) else []:
        one = item if isinstance(item, dict) else {"code": item}
        rule: dict = {}
        for key in ("code", "tid"):
            if one.get(key) is None:
                continue
            try:
                rule[key] = re.compile(str(one[key]))
            except re.error:
                continue
        if rule:
            out.append(rule)
    return out


def load_ignore(lib_root: Optional[Path]) -> dict:
    """读库根的 diag_ignore.json：
    {"blocks": [正则], "lines": [正则], "tids": [正则], "warnings": [正则],
     "advice": [{code?, tid?}]}"""
    empty = {"blocks": [], "lines": [], "tids": [], "warnings": [], "advice": []}
    if not lib_root:
        return empty
    p = Path(lib_root) / IGNORE_FILE
    if not p.is_file():
        return empty
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return empty
    if not isinstance(data, dict):
        return empty
    return {
        "blocks": _compile_rules(data.get("blocks")),
        "lines": _compile_rules(data.get("lines")),
        "tids": _compile_rules(data.get("tids")),
        # 1.5.17：整条 warning 的文本正则豁免（有意共用的内容、确认过的历史遗留）
        "warnings": _compile_rules(data.get("warnings")),
        "advice": _compile_advice_rules(data.get("advice")),
    }


def filter_advice(advice: list, rules: list) -> list:
    """advice 豁免：`{code: 'long-section', tid: 'lesson:0'}` 同时匹配才算命中。"""
    if not rules:
        return advice
    return [
        a for a in advice
        if not any(
            (not r.get("code") or r["code"].search(str(a.get("code") or "")))
            and (not r.get("tid") or r["tid"].search(str(a.get("node") or a.get("tid") or "")))
            for r in rules
        )
    ]


def _norm(blk: str) -> str:
    return " ".join(blk.split())


def is_boilerplate(blk: str) -> bool:
    """样板判定：导航/出处注记、纯链接、URL、HTML 碎片、参数块。

    这些块跨页面「重复」是设计使然，一旦上报健康检查就长期变红、随后被无视。
    """
    s = blk.strip()
    if not s:
        return True
    lines = [ln.strip() for ln in s.splitlines() if ln.strip()]
    body = [ln for ln in lines if not ln.startswith(">")]
    if not body:
        return True  # 整块都是引用注记
    core = body
    first = re.sub(r"^[*_> ]+", "", core[0])
    if first.startswith("<"):
        return True  # HTML 碎片
    if URL_RE.fullmatch(first):
        return True  # 裸 URL 行
    joined = "\n".join(core)
    # 导航块里链接文本本身就是文件名，不能算「内容」：整段链接先剔除再计实义字符
    stripped = REF_RE.sub("", MD_LINK_RE.sub("", URL_RE.sub("", joined)))
    if len(ALNUM_RE.findall(stripped)) < DUP_NAV_ALNUM:
        return True
    if all(BULLET_RE.match(ln) or ln.startswith("|") for ln in core) and not any(c in joined for c in "。，"):
        return True  # 整块都是列表项/表格行且无叙述句（参数块）
    return False


def dup_blocks(nodes: dict, ignore: list = ()) -> list[str]:
    """内容漂移：物理重复的文本块（同一段文字出现在 2+ 节点，且不是转译引用 / 样板）。"""
    by_block: dict[str, list[str]] = {}
    for n in nodes.values():
        for blk in re.split(r"\n\s*\n", n["content"]):
            b = _norm(blk)
            if len(b) < DUP_MIN_LEN or is_boilerplate(blk):
                continue
            if any(rx.search(b) for rx in ignore):
                continue
            by_block.setdefault(b, []).append(n["tid"])
    out = []
    for b, tids in by_block.items():
        uniq = sorted(set(tids))
        if len(uniq) >= 2:  # 跨节点漂移；单节点内部重复不报
            out.append(
                f"内容重复（可能漂移）: {', '.join(uniq)} 共有块「{b[:60]}{'…' if len(b) > 60 else ''}」"
                f"（真要有意共用：在库根 diag_ignore.json 的 blocks 加一条正则，或用 warnings 组按整条文案豁免）"
            )
    return out[:20]


def intra_dup_lines(nodes: dict, ignore: list = ()) -> list[str]:
    """节点内重复行：同一节点里 ≥40 字符的正文行出现 2+ 次。

    围栏口径只此一份（parse.make_fence_tracker），``` 与 ~~~ 同等对待。
    """
    out = []
    for n in nodes.values():
        counts: dict[str, int] = {}
        fence = parse.make_fence_tracker()
        for line in n["content"].splitlines():
            s = line.strip()
            if fence(line) != "outside":
                continue
            if s.startswith("|") or not s:
                continue
            if len(s) >= 40 and re.search(r"[a-zA-Z0-9\u4e00-\u9fff]", s):
                if is_boilerplate(s) or any(rx.search(s) for rx in ignore):
                    continue
                counts[s] = counts.get(s, 0) + 1
        for s, c in counts.items():
            if c >= 2:
                out.append(
                    f"节点内重复行: {n['tid']} 出现 {c} 次「{s[:60]}{'…' if len(s) > 60 else ''}」"
                    f"（同一段公式/基线确实要重复：在 diag_ignore.json 的 lines 或 warnings 里加一条正则豁免）"
                )
                break  # 每节点只报 1 条，避免刷屏
    return out[:20]


def _detect_tree_cycles(nodes: dict, problems: list) -> None:
    for tid in nodes:
        cur = tid
        seen: list = []
        seen_set: set = set()
        while cur is not None and cur in nodes:
            if cur in seen_set:
                problems.append(f"树环: {' -> '.join(seen + [cur])}")
                break
            seen_set.add(cur)
            seen.append(cur)
            cur = nodes[cur]["parent_tid"]


def _type_counts(nodes: dict) -> dict[str, int]:
    counts: dict[str, int] = {}
    for n in nodes.values():
        counts[n["type"]] = counts.get(n["type"], 0) + 1
    return dict(sorted(counts.items()))


def diag(nodes: dict, problems: Optional[list] = None, strict: bool = False,
         lib_root=None, defs: Optional[dict] = None, advice: Optional[list] = None,
         def_problems: Optional[list] = None) -> tuple[dict, int]:
    """自检。返回 (report, code)。

    defs 由调用方缓存传入时，必须同时传 def_problems（collect_defs 的第二返回值），
    否则重复定义/嵌套开标签这两类 error 会被漏掉。
    """
    problems = list(problems or [])
    # 解析期的「形状问题」分两级：真损坏算 error；手写 <node> 出错算 warning
    errors = [p for p in problems if not SOFT_PARSE.search(str(p))]
    warnings = [p for p in problems if SOFT_PARSE.search(str(p))]

    # 定义表：全库 <tscl id="x">…</tscl>
    if defs is None or def_problems is None:
        defs, def_problems = collect_defs(nodes)
    for p in def_problems:
        if p["code"] == "dup-def":
            errors.append(f"重复定义（必须恰好一处）: <tscl id=\"{p['id']}\"> 出现在 {'、'.join(p['owners'])}")
        elif p["code"] == "nested-tscl":
            errors.append(f"嵌套 <tscl> 开标签: {p['tid']}")
    for tid in defs:
        if tid in nodes:
            errors.append(f"命名空间冲突: tscl 定义 \"{tid}\" 与节点 TID 同名（一个名字只能有一种含义）")

    referenced: set = set()
    dangling: set = set()  # 已按「悬空引用」报过的 id：tidref 不再复读

    for node in nodes.values():
        content = node.get("content") or ""
        for ref in parse.extract_refs_struct(content):
            line_of_ref = content[:ref["index"]].split("\n")[-1] or ""
            if ref["kind"] == "tscl" or (ref["kind"] == "legacy" and ref["id"] in defs):
                if ref["kind"] == "tscl":
                    referenced.add(ref["id"])
                if ref["id"] not in defs:
                    errors.append(f"悬空 tscl 引用: {node['tid']} → [[tscl=\"{ref['id']}\"]]")
                    continue
                if ref["kind"] == "legacy":
                    warnings.append(f"旧语法（实为宏）: {node['tid']} → [[{ref['id']}]]，请写成 [[tscl=\"{ref['id']}\"]]")
                body = defs[ref["id"]]["body"]
                if re.match(r"^\s*\|", line_of_ref) and is_multiline(body):
                    warnings.append(
                        f"跨行宏被内联进表格单元格: {node['tid']} → [[tscl=\"{ref['id']}\"]]（表格里只放单行宏）"
                    )
                continue

            if ref["kind"] == "legacy":
                warnings.append(f"旧语法: {node['tid']} → [[{ref['id']}]]，请写成 [[node=\"{ref['id']}\"]]（2.0 将移除裸引用）")

            # 节点引用（node= 或旧语法）：允许三级前缀唯一解析，与 kb_read 一致
            hit = ref["id"] if ref["id"] in nodes else resolve_path(nodes, ref["id"])
            if not hit:
                dangling.add(ref["id"])
                # 一句话讲清两种可能：真链接写错了，或者这里只是**举例**却写成了链接
                errors.append(
                    f"悬空引用: {node['tid']} → {ref['raw']}"
                    f"（目标不存在：要么 TID 写错了，要么这里只是举例——举例请用反引号包起来：`{ref['raw']}`）"
                )
                continue
            segs = hit.split(":")
            if len(segs) >= 3 and _POSITIONAL_SEG.match(segs[-1]):
                # 位置型段落 TID（文件:序号）：插章节就漂移。1.1 起 node 引用只是链接、
                # 不再复制正文，误指也就跳错一节 → 降为 warning
                warnings.append(f"位置型 TID 链接（插章节会漂移）: {node['tid']} → {ref['raw']}")

        # 定义写在表格行里：表格只放单行宏，定义体含 | 会破格
        if "<tscl" in content:
            for li, ln in enumerate(content.split("\n")):
                if re.search(r"<tscl\b", ln) and re.match(r"^\s*\|", ln):
                    warnings.append(
                        f"定义写在表格行里: {node['tid']} 第 {li + 1} 行 → <tscl>（定义体含 | 会破格；把定义移到正文段落）"
                    )

    for defn in defs.values():
        # 归档节点里的定义：值看不见，却会改全库的渲染结果——这种「隐形开关」必须拦下
        owner = nodes.get(defn["ownerTid"])
        if owner is not None and owner.get("hidden"):
            errors.append(
                f'tscl 定义写在隐藏节点里: <tscl id="{defn["id"]}">（在 {defn["ownerTid"]}）'
                f"——看不见的值会改全库渲染；把定义移到可见节点，或取消该节点的隐藏"
            )
        if defn["id"] not in referenced:
            warnings.append(f"未被引用的定义: <tscl id=\"{defn['id']}\">（在 {defn['ownerTid']}）")

    for tid in nodes:
        try:
            render_node(nodes, tid, {"defs": defs})
        except TransclusionError as e:
            errors.append(f"循环引用 @{tid}: {e}")
    for node in nodes.values():
        if node["parent_tid"] is not None and node["parent_tid"] not in nodes:
            errors.append(f"孤儿节点: {node['tid']} (父 {node['parent_tid']} 不存在)")
        # 改名/删文件后遗留：嵌套节点的 TID 还带着旧文件的前缀。只在「前缀本身像本库的
        # TID」（上一级真是一个目录节点）时提醒：否则自定义 TID（fact:abi）会误报
        tid = str(node.get("tid") or "")
        cut = tid.rfind(":")
        if cut > 0 and node["parent_tid"] is not None and node["parent_tid"] in nodes:
            prefix = tid[:cut]
            branch = prefix.rfind(":")
            branch_tid = prefix[:branch] if branch > 0 else ""
            branch_node = nodes.get(branch_tid) if branch_tid else None
            is_branch = bool(branch_node) and branch_node.get("kind") in ("folder", "file")
            if prefix != node["parent_tid"] and prefix not in nodes and is_branch:
                warnings.append(
                    f"TID 前缀指向不存在的节点: {tid}（前缀 {prefix}，改名或删除后遗留；改成 {node['parent_tid']}:…）"
                )
    _detect_tree_cycles(nodes, errors)

    root = lib_root or lib_root_of(nodes)
    ignore = load_ignore(root)
    warnings += dup_blocks(nodes, ignore["blocks"])
    warnings += intra_dup_lines(nodes, ignore["lines"])
    # 散文/反引号里手写的 TID（[[…]] 之外的笔误要等读者撞上）
    warnings += tidref.stale_tid_warnings(nodes, defs, ignore=ignore["tids"], skip=dangling)

    # 库自己声明的规矩（.nodekb/rules.json）：引用风格、文件体积。没这个文件时零告警
    rules_info = load_rules(root)
    for p in rules_info["problems"]:
        warnings.append(p["message"])
    if rules_info["rules"]:
        for w in check_rules(nodes, rules_info["rules"], root):
            warnings.append(w["message"])

    # warnings 组：整条 warning 的文本正则豁免
    shown_warnings = (
        [w for w in warnings if not any(rx.search(w) for rx in ignore["warnings"])]
        if ignore["warnings"] else warnings
    )
    code = 2 if errors or (strict and shown_warnings) else 0
    report = {
        "exit_code": code,
        "errors": errors,
        "warnings": shown_warnings,
        # advice 可以被 diag_ignore.json 的 advice 规则压掉（code/tid 都命中才算）
        "advice": filter_advice(advice if isinstance(advice, list) else [], ignore["advice"]),
        "node_count": len(nodes),
        # 归档节点数：树里不显示「x 个隐藏」，但自检摘要必须能看见，否则归档会静默膨胀
        "hidden_count": sum(1 for n in nodes.values() if n.get("hidden")),
        "def_count": len(defs),
        "types": _type_counts(nodes),
    }
    # advice 只是「还能更好」，不影响 exit_code / status
    if not errors and not shown_warnings:
        report["status"] = "ok"
    return report, code
