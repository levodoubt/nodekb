"""mdlib —— md 即库的解析层（零持久化状态）。

库根 = 技能文件夹下 `.nodekb/`，递归解析其内全部 md。模型统一：
- 文件夹 → 节点（type=文件夹名，parent=父文件夹）
- md 文件 → 文件节点（tid=`{文件夹tid}:{文件名}`，parent=所在文件夹）
- `<node name="X" parent="Y" type="Z" hidden="true">文本</node>` 显式节点，缺省 parent 由**结构**决定：
  顶层平铺的显式节点挂**文件节点**（彼此并列兄弟）；写进另一个 `<node>` 里的挂**外层节点**
  `hidden="true"` = 归档/隐藏节点：保留 TID（可按 TID 读），但不进目录、检索、图
- 非节点文本按最近 `##` H2 拆分为隐式段节点：tid=`{文件tid}:{章节号}`，
  parent **恒为文件节点**（1.5.7；段边界只认 #/##，### 及更深不建节点）
  段节点用标题后缀 `## 标题 {hidden}` 标记隐藏（后缀不进标题、不参与 section_tid）
- 文件级隐藏：把文件移进同目录的 `.hidden/`。文件 TID 不变，整支节点标记隐藏
- 目录级归档：把整个子目录移进同目录的 `.hidden/<目录名>/`。目录节点在 `.hidden/` 里
  按原路径补建（hidden_self=True，dir 记物理位置），整棵子树照常解析、TID 不变；
  归档目录里再嵌的 `.hidden/` 按同一套规则处理（里面的文件仍是文件级归档）
- `<tscl>` 定义块内不做结构解析（宏体可含任意 md）；围栏内一律原文

所有文本皆节点；content 为原文（含三种引用），渲染层展开。
节点带 `lines`（正文每行的源文件行号，与 content 逐行对齐）与 `content_line`，
支撑 kb_read 行窗、kb_search 行级命中与引用定位。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Optional

from . import parse

H1_RE = re.compile(r"^#\s+(.*)$")
H2_RE = re.compile(r"^##\s+(.*)$")
NUM_HEAD = re.compile(r"^\d+(\.\d+)*$")
TSCL_OPEN_RE = re.compile(r"^\s*<tscl\b")
TSCL_CLOSE_RE = re.compile(r"^\s*</tscl>\s*$")

ROOT_TID = "root"


def section_tid(file_tid: str, title: str, idx: int) -> str:
    """段级 TID：标题首 token 为数字编号时用编号，否则用序号。"""
    first = title.split(None, 1)[0].rstrip("。：:") if title else ""
    if NUM_HEAD.match(first):
        return f"{file_tid}:{first}"
    return f"{file_tid}:{idx}"


def _new_node(tid, title, type_, parent, sort, source, content=None, kind="node") -> dict:
    return {
        "tid": tid, "title": title, "type": type_, "parent_tid": parent,
        "sort": sort, "content": [] if content is None else content,
        # 正文每行在源文件里的行号（与 content 逐行对齐，trim 后同步裁剪）。
        # content 里已去掉 H1 / <node> 标签行，行号不能靠数 content 算出来。
        "lines": [],
        "source": source, "kind": kind,
        # hidden_self = 节点自己带标记；hidden = 生效值（自身或任一祖先带标记）。
        "hidden": False, "hidden_self": False,
    }


def _hidden_attr(v) -> bool:
    """hidden="true"/"1"/"yes"/"on" 为真；缺省与 "false"/"0" 为假。"""
    s = ("" if v is None else str(v)).strip().lower()
    return s in ("true", "1", "yes", "on")


# 段标题的隐藏后缀：`## 已归档 {hidden}`
HIDDEN_SUFFIX = re.compile(r"\s*\{hidden\}\s*$", re.I)


def _resolve_hidden(nodes) -> None:
    """把 hidden_self 沿 parent 链解析成生效值（父隐藏 → 整支隐藏，可逆）。"""
    lst = list(nodes.values()) if isinstance(nodes, dict) else list(nodes)
    by_tid = {n["tid"]: n for n in lst}
    memo: dict[str, bool] = {}

    def eff(tid: str, guard: set) -> bool:
        if tid in memo:
            return memo[tid]
        n = by_tid.get(tid)
        if not n:
            return False
        if tid in guard:  # 树环：diag 会单独报，这里别递归死
            return bool(n.get("hidden_self"))
        guard.add(tid)
        parent = eff(n["parent_tid"], guard) if n.get("parent_tid") else False
        v = bool(n.get("hidden_self")) or parent
        memo[tid] = v
        return v

    for n in lst:
        n["hidden"] = eff(n["tid"], set())


def _push_line(node: dict, line: str, lineno: int) -> None:
    """收一行正文，顺手记源文件行号（唯一入口，别在别处直接 push content）。"""
    node["content"].append(line)
    node["lines"].append(lineno)


def parse_file(path: Path, file_tid: str, folder_type: str, parent_tid: str,
               problems: Optional[list] = None) -> list[dict]:
    """解析单个 md 文件为节点列表（文件节点 + 隐式 H2 段 + 显式 <node>，按物理行序）。"""
    text = path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")  # 剥 BOM
    lines = text.splitlines()
    rel = path.as_posix()

    def warn(msg: str) -> None:
        if problems is not None:
            problems.append(f"{msg}（{rel}）")

    # 1) 先找 H1（围栏内的 # 不算标题）：它决定文件节点的 title，且整行不进任何节点正文
    h1: Optional[str] = None
    h1_line = 0
    h1_fence = parse.make_fence_tracker()
    for lineno, line in enumerate(lines, start=1):
        if h1_fence(line) != "outside":
            continue
        m = H1_RE.match(line)
        if m:
            h1 = m.group(1).strip()
            h1_line = lineno
            break

    nodes: list[dict] = []
    file_node = _new_node(file_tid, h1 or path.stem, folder_type, parent_tid, 0.0,
                          f"{rel}#L1-L{len(lines)}", kind="file")
    nodes.append(file_node)
    file_node["content_line"] = h1_line + 1 if h1_line else 1

    sec_node: Optional[dict] = None
    sec_index = 0
    stack: list[dict] = []  # 显式 <node> 嵌套栈
    fence = parse.make_fence_tracker()  # 围栏内一律视为原文（``` 与 ~~~ 同等）
    tscl_open = False  # <tscl> 定义块内不做结构解析

    def content_target() -> dict:
        return stack[-1] if stack else (sec_node or file_node)

    def parse_node_open(line: str, lineno: int, nested: bool) -> None:
        """处理 <node> 开标签行（嵌套与顶层共用；缺 name 不静默吞）。"""
        attrs = parse.parse_attrs(line)
        name = (attrs.get("name") or attrs.get("tid") or "").strip()
        if not name:
            warn(f"显式节点缺 name（或 tid）属性: <node> 在第 {lineno} 行，整段按正文处理")
            _push_line(content_target(), line, lineno)
            return
        n = _new_node(
            name,
            (attrs.get("title") or "").strip() or name,
            (attrs.get("type") or "").strip() or folder_type,
            (attrs.get("parent") or "").strip() or (stack[-1]["tid"] if nested else file_tid),
            float(lineno), f"{rel}#L{lineno}",
        )
        n["content_line"] = lineno + 1
        n["hidden_self"] = _hidden_attr(attrs.get("hidden"))
        nodes.append(n)
        gt = line.find(">")
        rest = line[gt + 1:] if gt >= 0 else ""
        if "</node>" in rest:
            _push_line(n, rest.split("</node>")[0], lineno)
            if nested:
                after = "</node>".join(rest.split("</node>")[1:])
                if after:
                    _push_line(stack[-1], after, lineno)
        else:
            stack.append(n)

    for lineno, line in enumerate(lines, start=1):
        if lineno == h1_line:
            continue
        # 围栏标记行与围栏内正文：按原文收下，不做结构解析
        if fence(line) != "outside":
            _push_line(content_target(), line, lineno)
            continue
        # <tscl> 定义块内部一律按原文处理：不切 H2、不建节点、不弹栈
        if tscl_open:
            _push_line(content_target(), line, lineno)
            if TSCL_CLOSE_RE.match(line):
                tscl_open = False
            continue
        if TSCL_OPEN_RE.match(line):
            _push_line(content_target(), line, lineno)
            after_open = line[line.find(">") + 1:]
            if "</tscl>" not in after_open:
                tscl_open = True
            continue
        if stack:
            if line.strip() == "</node>":
                stack.pop()
                continue
            if line.lstrip().startswith("<node"):  # 内层 <node>（须单行闭合；只认行首）
                parse_node_open(line, lineno, nested=True)
                continue
            _push_line(stack[-1], line, lineno)
            continue
        if line.strip() == "</node>":
            warn(f"孤立的 </node>: 第 {lineno} 行没有对应的 <node>（已忽略，不会漏进正文）")
            continue
        if line.lstrip().startswith("<node"):
            parse_node_open(line, lineno, nested=False)
            continue
        m2 = H2_RE.match(line)
        if m2:
            sec_index += 1
            title = m2.group(1).strip() or "(unnamed)"
            # `{hidden}` 先剥掉再算 TID：否则加/去掉标记会改段 TID，引用全失配
            hidden = bool(HIDDEN_SUFFIX.search(title))
            if hidden:
                title = HIDDEN_SUFFIX.sub("", title).strip() or "(unnamed)"
            tid = section_tid(file_tid, title, sec_index)
            # 小节的父节点一律是**文件节点**：挂到显式节点会让
            # 「按 ## 组织 + 一堆具名锚点」的文件长出怪链
            sec_node = _new_node(tid, title, folder_type, file_tid, float(lineno),
                                 f"{rel}#L{lineno}", kind="section")
            sec_node["positional"] = True  # 位置型段落 TID：插章节就漂移，不可作引用/检索句柄
            sec_node["content_line"] = lineno + 1
            sec_node["hidden_self"] = hidden
            nodes.append(sec_node)
            continue
        _push_line(sec_node or file_node, line, lineno)

    # 收尾兜底：未闭合的结构在解析时「安静地吞掉后面所有内容」——段节点凭空消失、
    # 正文被并进上一个节点。写入侧已拦，但手改 / git 合并 / mode=replace 都绕得过，
    # 所以解析器收尾必须自己报一声（diag 定级为 error，不是 warning）。
    if stack:
        open_node = stack[-1]
        warn(
            f"未闭合的 <node>: 从「{open_node['tid']}」的开标签（第 {int(open_node['sort'])} 行）起"
            f"一直没遇到独占一行的 </node>，后面的标题与节点都被并进了它的正文（段节点会从库里消失）"
        )
    if tscl_open:
        warn("未闭合的 <tscl>: 定义块没等到独占一行的 </tscl>，文件后半段都被当成定义体吞掉了")

    for n in nodes:
        joined = "\n".join(n["content"])
        # trim 会吃掉节点正文开头的空行；行号基准跟着下挪，否则引用定位偏前
        lead_chars = len(joined) - len(joined.lstrip())
        lead_lines = joined[:lead_chars].count("\n")
        n["content_line"] = int(n.get("content_line") or 1) + lead_lines
        n["content"] = joined.strip()
        # 行号表跟着正文一起裁剪（前导 + 尾部空行都掉），保持逐行对齐
        kept = 0 if n["content"] == "" else len(n["content"].split("\n"))
        n["lines"] = n["lines"][lead_lines:lead_lines + kept]
    _resolve_hidden(nodes)
    return nodes


def _folder_tid(rel_parts: tuple[str, ...]) -> str:
    if not rel_parts:
        return ROOT_TID
    return ":".join(parse.slugify(p) for p in rel_parts)


def parse_library(lib_dir: str, problems: Optional[list] = None) -> dict[str, dict]:
    """解析 `.nodekb/` 库为节点映射（dict 保持插入顺序 = 物理顺序）。

    problems 传列表时：重复 TID 降级为「跳过冲突项 + 记录问题」，其余照读；
    problems 为 None（默认）时重复 TID 直接抛 ValueError（fail-fast）。
    """
    root = Path(lib_dir).resolve()  # source 必须是绝对路径：advice/rename/行号定位都依赖
    if not root.is_dir():
        raise ValueError(f"库目录不存在: {lib_dir}")
    nodes: dict[str, dict] = {
        ROOT_TID: _new_node(ROOT_TID, ".nodekb", "root", None, 0.0, "", content="", kind="folder"),
    }
    nodes[ROOT_TID]["dir"] = str(root)

    def duplicate(tid: str, what: str) -> None:
        if problems is None:
            raise ValueError(f"重复 TID: {tid}（{what} 与现有节点冲突）")
        problems.append(f"重复 TID: {tid}（{what} 冲突，已跳过）")

    def walk(d: Path, rel_parts: tuple[str, ...], hidden_file: bool = False) -> None:
        folder_tid = _folder_tid(rel_parts)
        folder_type = parse.slugify(rel_parts[-1]) if rel_parts else "root"
        parent_tid = _folder_tid(rel_parts[:-1])
        skip_files = False
        # 进 `.hidden/` 时不建文件夹节点：它跟父目录是同一层（文件 TID 保持不变）。
        # 但 `.hidden/` 底下的子目录是「整目录归档」，由下面的目录循环按原路径补建节点。
        if folder_tid != ROOT_TID and not hidden_file:
            if folder_tid in nodes:
                duplicate(folder_tid, f"文件夹 {d}")
                skip_files = True  # 与旧实现一致：本层文件跳过，子目录照走
            else:
                folder = _new_node(folder_tid, rel_parts[-1], folder_type, parent_tid,
                                   float(len(rel_parts)), "", content="", kind="folder")
                folder["dir"] = str(d)  # 物理位置：目录归档/恢复要按它搬
                nodes[folder_tid] = folder
        try:
            entries = sorted(d.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        # 跳过 .git 等点目录；唯独 `.hidden/` 要进去（文件级归档：文件照解析、整支标记隐藏）
        dirs = [e.name for e in entries
                if e.is_dir() and (not e.name.startswith(".") or e.name == ".hidden")]
        files = [e.name for e in entries if e.is_file()]
        for name in [] if skip_files else files:
            if not name.endswith(".md"):
                continue
            md = d / name
            stem = parse.slugify(Path(name).stem)
            file_tid = f"{folder_tid}:{stem}" if folder_tid != ROOT_TID else stem
            for node in parse_file(md, file_tid, folder_type, folder_tid, problems):
                if node["tid"] in nodes:
                    duplicate(node["tid"], name)
                    continue
                if hidden_file:
                    node["hidden_self"] = True
                nodes[node["tid"]] = node
        for name in dirs:
            sub = d / name
            # `.hidden/` 不建文件夹节点、也不进 rel_parts：里面的文件 TID 与原地时一致。
            # 归档目录里的 `.hidden/` 同样要进（那是这一层自己的文件级归档），否则 TID 会消失。
            if name == ".hidden":
                walk(sub, rel_parts, True)
                continue
            if hidden_file:
                # `.hidden/<名字>/` = 与父目录同级的子目录被整目录归档了：按原路径把
                # 目录节点补回来（TID 不变），子树继续按隐藏解析；重名跳过整棵，免得半截解析。
                sub_tid = _folder_tid(rel_parts + (name,))
                if sub_tid in nodes:
                    duplicate(sub_tid, f"文件夹 {sub}")
                    continue
                folder = _new_node(sub_tid, name, parse.slugify(name), _folder_tid(rel_parts),
                                   float(len(rel_parts) + 1), "", content="", kind="folder")
                folder["hidden_self"] = True
                folder["dir"] = str(sub)
                nodes[sub_tid] = folder
                walk(sub, rel_parts + (name,), True)
                continue
            walk(sub, rel_parts + (name,), hidden_file)

    walk(root, ())
    # 文件级隐藏是「解析后再标记」的，跨文件的父链要在这里统一再解一次
    _resolve_hidden(nodes)
    return nodes


def lib_root_tids(nodes: dict[str, dict]) -> list[str]:
    """一级节点列表（parent 为 None）。"""
    return [n["tid"] for n in sorted(
        (n for n in nodes.values() if n["parent_tid"] is None),
        key=lambda n: n["sort"],
    )]
