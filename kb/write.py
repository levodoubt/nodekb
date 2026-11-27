"""write —— 往库里写内容（**带校验**）。

这是对「Agent 直接用 write/edit 手搭知识库」的回答：同样是写 md，但写之前校验
TID / 标签独占一行 / 路径在库内，写之后由调用方跑 diag。
手写没有任何一层会拦你，所以规则靠人记；这里的规则是代码。

四道静默损坏拦截（文件写成功了、解析器却看不全或看错）：
1. CRLF 归一成 LF，落盘按原文件 eol 拼回——CRLF 文件里不再写出双回车。
2. `<node>` / `<tscl>` 标签成对且独占一行（校验器用解析器同一套状态机口径）；
   `mode=replace` 整篇重写豁免成对检查。
3. target 必须小写 `.md`、任何一段不能以 `.` 开头——解析器会跳过这类文件（隐形文件）。
4. append 的结尾换行由工具补；回执路径统一 `/`；段写入幂等（连写同一段不累积空行）。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Optional

from .parse import code_regions, is_valid_tid, make_fence_tracker


def _fail(msg: str) -> None:
    raise ValueError(msg)


def _mask_inline_code(line: str) -> str:
    """把行内代码抹成等长空格：`<node>` 写在反引号里是**示例**，不是结构。"""
    regions = code_regions(line)
    if not regions:
        return line
    out = []
    pos = 0
    for s, e in regions:
        out.append(line[pos:s])
        out.append(" " * (e - s))
        pos = e
    out.append(line[pos:])
    return "".join(out)


def _abs_in(nodekb: str, rel: str) -> str:
    """库内相对路径 → 绝对路径；越界直接拒绝。"""
    abs_ = os.path.abspath(os.path.join(nodekb, rel))
    root = os.path.abspath(nodekb)
    a = abs_.lower()
    r = root.lower()
    if a != r and not a.startswith(r + os.sep):
        _fail(f"拒绝写库外路径: {rel}")
    return abs_


def _read_text(abs_path: str) -> Optional[str]:
    """读原文（保留 CRLF：text 模式会把 \\r\\n 翻译成 \\n，写回时换行风格就丢了）。"""
    try:
        return Path(abs_path).read_bytes().decode("utf-8")
    except OSError:
        return None


def _eol_of(raw: str) -> str:
    """原文件用什么换行就继续用什么——按 \\n 硬拼会让 CRLF 文件出现混排。"""
    return "\r\n" if "\r\n" in raw else "\n"


def _split_all(raw: str) -> list[str]:
    """拆行且不留 \\r：写完用 lines.join(eol) 还原，全程单一换行风格。"""
    return re.split(r"\r\n|\n|\r", raw)


def validate_content(text: str, where: str, balance: bool = True) -> bool:
    """校验一段将要落盘的内容：node 标签必须独占一行、名字必须是合法 TID。

    balance=True 时还要求 `<node>` / `<tscl>` 在内容里成对（mode=replace 传 False）。
    行号按「用户看到的正文」算：写入口落盘前会剥掉首尾空行，这里同步剥掉。
    """
    lines = re.sub(r"^\n+", "", text or "").split("\n")
    fence = make_fence_tracker()
    opens = closes = tscl_opens = tscl_closes = 0
    in_tscl = False
    for i, raw_line in enumerate(lines):
        if fence(raw_line) != "outside":
            continue  # 围栏里的示例不算真标签，判定口径与解析器共用一份
        line = raw_line if in_tscl else _mask_inline_code(raw_line)
        # 定义体内部：只有独占一行的 </tscl> 才算闭合（解析器也是这么认的）
        if in_tscl:
            if re.match(r"^\s*</tscl>\s*$", line):
                in_tscl = False
                tscl_closes += 1
            continue
        # 单行 <node …>正文</node>：解析器支持，不算「把节点截断」，放行
        if re.match(r"^\s*<node\b[^>]*>[\s\S]*</node>\s*$", line):
            continue
        m = re.match(r"^\s*<node\b([^>]*)>\s*$", line)
        if m:
            name_m = re.search(r'\bname\s*=\s*"([^"]*)"', m.group(1)) or re.search(r"\bname\s*=\s*'([^']*)'", m.group(1))
            if not name_m:
                _fail(f"{where}:{i + 1} <node> 缺少 name=")
            tid = name_m.group(1)
            if not is_valid_tid(tid):
                _fail(f"{where}:{i + 1} 非法 TID「{tid}」：只能用字母/数字/汉字与 : . _ -")
            opens += 1
            continue
        if re.match(r"^\s*</node>\s*$", line):
            closes += 1
            continue
        if re.match(r"^\s*<tscl\b", line):
            tscl_opens += 1
            after_open = line[line.find(">") + 1:]
            if "</tscl>" in after_open:
                tscl_closes += 1
            else:
                in_tscl = True
            continue
        # 走到这里还带 node 标签的就是「半个」标签：都会让解析器丢内容或截断节点
        if re.search(r"<node\b|</node>", line):
            _fail(
                f"{where}:{i + 1} <node> / </node> 必须独占一行或写成单行 <node …>正文</node>"
                f"（现在是「{raw_line.strip()[:60]}」）"
            )
    if balance:
        if closes > opens:
            _fail(
                f"{where}: 正文里有 {closes} 个 </node> 却只有 {opens} 个 <node> 开标签——"
                f"这个标签是包在**本节点外面**的结构，写进正文会把节点提前截断（后面的内容掉到节点外，"
                f"库里看起来却「写成功了」）。要整篇重写请用相对路径 + mode=replace。"
            )
        if opens > closes:
            _fail(
                f"{where}: 正文里有 {opens} 个 <node> 开标签、只有 {closes} 个 </node>——"
                f"未闭合的标签会吞掉后面的结构（后面的节点/段直接从库里消失）。"
                f"要新建节点请把 </node> 写全，或改用相对路径 + mode=replace。"
            )
        if tscl_opens != tscl_closes:
            _fail(
                f"{where}: 正文里有 {tscl_opens} 个 <tscl …> 开标签、{tscl_closes} 个 </tscl>——"
                f"未闭合的定义会吞掉后面的内容。请写全，或改用相对路径 + mode=replace。"
            )
    return True


def _rel_of(nodekb: str, abs_path: str) -> str:
    return os.path.relpath(abs_path, nodekb).replace(os.sep, "/")


def _write_section(nodekb: str, nodes: dict, node: dict, target: str, content: str) -> dict:
    """改写一个 `## 段` 节点：保留标题行，只换正文。

    段内若有 `<node>` / `<tscl>` 开标签或更深标题，整段替换会连带删掉它们——拒绝并给逃生口。
    """
    abs_ = _abs_in(nodekb, str(node["source"]).split("#")[0])
    rel = _rel_of(nodekb, abs_)
    if not os.path.exists(abs_):
        _fail(f"源文件不存在: {abs_}")
    raw = _read_text(abs_)
    eol = _eol_of(raw)
    lines = _split_all(raw)
    hm = re.search(r"#L(\d+)", node.get("source") or "")
    if not hm:
        _fail(f"{rel} 里的「{node['title']}」没有行号，无法定位；请用相对路径 + mode=replace")
    from_ = int(hm.group(1)) - 1
    head = lines[from_] if from_ < len(lines) else ""
    if not re.match(r"^#{1,2}\s", head) or re.sub(r"^#{1,2}\s+", "", head).strip() != str(node["title"]).strip():
        _fail(
            f"「{node['title']}」现在不在第 {from_ + 1} 行了（那一行是「{head.strip()[:40]}」）。"
            f"文件可能刚被改过：先 kb_read 重看，或用相对路径 + mode=replace 整篇重写。"
        )
    # 段的边界 = 下一个 H1/H2 之前（文件末尾也算）；围栏内的 `# 注释` 不算标题
    end = from_ + 1
    fence_at = make_fence_tracker()
    while end < len(lines):
        if fence_at(lines[end]) != "outside":
            end += 1
            continue
        if re.match(r"^#{1,2}\s", lines[end]):
            break
        end += 1
    body_end = end
    while body_end > from_ + 1 and lines[body_end - 1].strip() == "":
        body_end -= 1
    risky = []
    fence_inside = make_fence_tracker()
    for i in range(from_ + 1, body_end):
        if fence_inside(lines[i]) != "outside":
            continue  # 围栏里的标签/标题是示例，不算结构
        if re.match(r"^\s*(<node\b|<tscl\b)", lines[i]):
            risky.append(f"{i + 1}: {lines[i].strip()[:50]}")
        elif re.match(r"^#{1,6}\s", lines[i]):
            # 更深的标题也是结构：替换整段会把它和它下面的内容一起删掉，且事后 diag 查不出来
            risky.append(f"{i + 1}: {lines[i].strip()[:50]}")
    if risky:
        _fail(
            f"「{node['title']}」这一段里有 {len(risky)} 处会被整段替换删掉的结构（更深的标题或 <node>/<tscl> 标签）——已拒绝。\n"
            + "\n".join("  " + s for s in risky[:3])
            + f"\n要改这一整段，请用相对路径 {rel} + mode=replace（整篇）；只想改这段正文就先把这些子节/节点移出去。"
        )
    validate_content(content, rel)
    # 段语义：默认只换正文、保留本段标题；首行给了**同级或更浅**的标题时连标题一起换；
    # 首行恰好是本段标题时剥掉（kb_read 渲染出来就带标题，贴回来别插第二个同名段）
    section_level = len((re.match(r"^(#+)", head) or ["", "##"])[1])
    body_text = re.sub(r"^\n+|\n+$", "", content)
    first_line = body_text.split("\n")[0] if body_text else ""
    new_head = ""
    fm = re.match(r"^(#{1,6})\s+(.*)$", first_line)
    if fm:
        lvl = len(fm.group(1))
        if fm.group(2).strip() == str(node["title"]).strip():
            body_text = re.sub(r"^\n+|\n+$", "", "\n".join(body_text.split("\n")[1:]))
        elif lvl <= section_level:
            new_head = first_line.rstrip()  # 连标题一起换
            body_text = re.sub(r"^\n+|\n+$", "", "\n".join(body_text.split("\n")[1:]))
        else:
            _fail(
                f"首行标题「{first_line.strip()[:40]}」比本段（{'#' * section_level} {node['title']}）更深——"
                f"段正文里插更深标题会新开一个子节，事后 diag 看不出来。要拆子节请用相对路径 {rel} + mode=replace。"
            )
    # 剩下的标题行是真的结构：写进正文会新开一个段，把本段劈成两半
    heading_check = make_fence_tracker()
    for line in body_text.split("\n"):
        if heading_check(line) != "outside":
            continue
        if re.match(r"^#{1,6}\s", line):
            _fail(
                f"要写的正文里有标题行「{line.strip()[:40]}」——段正文里插标题会新开一个段（静默把本段劈成两半）。"
                f"\n要拆段请用相对路径 {rel} + mode=replace 整篇重写。"
            )
    # 写成「标题 / 空行 / 正文 / 空行」；替换区间取**未 trim 的 end**（幂等：不累积空行）
    region = ["", *body_text.split("\n"), ""] if body_text else [""]
    # 连标题一起换时，区间从标题那一行开始
    start = from_ if new_head else from_ + 1
    lines[start:end] = ([new_head, *region] if new_head else region)
    Path(abs_).write_text(eol.join(lines), encoding="utf-8", newline="")
    return {
        "rel": rel, "abs": abs_, "bytes": len(content.encode("utf-8")),
        "mode": "node", "created": False, "tid": target, "kind": "section",
        "lines": f"{from_ + 2}–{from_ + len(region)}",
    }


def write_into(nodekb: str, nodes: dict, target: str, content: str, mode: str = "",
               allow_hidden: bool = False) -> dict:
    """写库入口（对齐 Node writeInto）。返回 {rel, abs, bytes, mode, created, tid?, lines?}。"""
    target = str(target or "").strip()
    # 内容先归一成 LF：CRLF 抄回来再按文件 eol 拼回，不会出现 \r\r\n
    content = re.sub(r"\r\n?", "\n", str(content or ""))
    mode = str(mode or "").strip()
    if not target:
        _fail("target 必填：库内相对路径（如 doc/03-build.md）或显式节点 TID（如 fact:abi）")
    if not content:
        _fail("content 必填：本次要写入的内容")

    looks_path = bool(re.search(r"\.md$", target, re.I)) or "/" in target or "\\" in target
    # 显式节点的 TID 不一定含冒号，所以**先查库里有没有这个 TID**，查不到才退回启发式，最后当路径
    is_known_tid = target in nodes
    tid_like = is_known_tid or (not looks_path and ":" in target)

    if mode == "node" and not tid_like:
        _fail(
            f"mode=node 只能改节点 TID（如 doc:03-x，或 <node name=\"abi\"> 的 abi）；"
            f"「{target}」是文件路径，请用 append / replace / create。"
        )

    if tid_like:
        mode = mode or "node"
        if mode != "node":
            _fail(f"target「{target}」是 TID，只能配 mode=node（或改用相对路径 + append/replace/create）")
        node = nodes.get(target)
        if not node:
            _fail(f"库里没有显式节点「{target}」。要新建文件请用相对路径（如 lessons/003.md）")
        # 归档节点默认只读：留档的目的是「别再长」，顺手写回去等于归档白做
        if node.get("hidden") and not allow_hidden:
            _fail(
                f"「{target}」是归档（隐藏）节点，默认不写。确认要改归档内容就传 allow_hidden=True"
                f"（写归档通常意味着它不该再归档，考虑先取消隐藏）"
            )
        if node.get("kind") == "section":
            return _write_section(nodekb, nodes, node, target, content)
        if node.get("kind") != "node":
            _fail(f"「{target}」是 {node['kind']} 节点，不是 <node> 块也不能整段替换；请用相对路径 + mode=replace")
        src_abs = str(node["source"]).split("#")[0]
        abs_ = os.path.normpath(src_abs) if os.path.isabs(src_abs) else _abs_in(nodekb, src_abs)
        rel = _rel_of(nodekb, abs_)
        if not os.path.exists(abs_):
            _fail(f"源文件不存在: {abs_}")
        raw = _read_text(abs_)
        # 用 source 里的行号定位开标签，再**向后扫**找最近的 </node>
        hm = re.search(r"#L(\d+)(?:-L(\d+))?", node.get("source") or "")
        if not hm:
            _fail("这个节点没有行号信息，无法就地改写；请用相对路径 + mode=replace 整篇重写")
        from_ = int(hm.group(1)) - 1
        eol = _eol_of(raw)
        lines = _split_all(raw)
        open_at = close_at = -1
        # 围栏里的 <node>…</node> 是示例，扫标签时必须跳过
        fence = make_fence_tracker()
        for i in range(from_, len(lines)):
            if fence(lines[i]) != "outside":
                continue
            if open_at < 0:
                if re.match(r"^\s*<node\b", lines[i]):
                    open_at = i
                    if "</node>" in lines[i]:  # 单行形式 <node …>正文</node>
                        close_at = i
                        break
                continue
            if re.match(r"^\s*</node>\s*$", lines[i]):
                close_at = i
                break
        if open_at < 0:
            _fail(f"无法在 {rel} 第 {from_ + 1} 行起找到 <node> 开标签；内容可能已被改动，先 kb_read 重看")
        if close_at < 0:
            _fail(
                f"无法在 {rel} 定位 </node>：开标签在第 {open_at + 1} 行，"
                f"向后扫到文件末（第 {len(lines)} 行）都没有独占一行的 </node>。"
                f"请补上闭合标签，或用相对路径 + mode=replace 整篇重写"
            )
        validate_content(content, os.path.basename(abs_))
        body_lines = re.sub(r"^\n+|\n+$", "", content).split("\n")
        if open_at == close_at:
            # 单行 <node …>旧正文</node> → 就地换掉中间那段
            line = lines[open_at]
            gt = line.find(">")
            head = line[:gt + 1]
            lines[open_at] = f"{head}{' '.join(body_lines)}</node>"
        else:
            lines[open_at + 1:close_at] = body_lines
        Path(abs_).write_text(eol.join(lines), encoding="utf-8", newline="")
        return {
            "rel": rel, "abs": abs_, "bytes": len(content.encode("utf-8")),
            "mode": mode, "created": False, "tid": target,
            "lines": f"{open_at + 1}–{close_at + 1}",
        }

    # 既不是已知 TID、也不像路径：别在库根造出解析器看不见的垃圾文件
    if not looks_path and ":" not in target:
        _fail(
            f"没有名为「{target}」的节点，它也不像库内路径。"
            f"要新建文件请写带 .md 的相对路径（如 notes/{target}.md）；要改已有节点请用它的 TID（kb_read toc 模式可查）。"
        )
    if not re.search(r"\.md$", target):
        suggest = re.sub(r"\.md$", ".md", target, flags=re.I) if re.search(r"\.md$", target, re.I) else target + ".md"
        _fail(f"库文件必须是 .md（小写扩展名）：把 target 写成「{suggest}」")
    mode = mode or "append"
    if mode not in ("append", "replace", "create"):
        _fail(f"未知 mode: {mode}（可用 append / replace / create / node）")
    abs_ = _abs_in(nodekb, target)
    rel = _rel_of(nodekb, abs_) or target
    # 点开头的目录/文件会被解析器跳过：写进去等于写了个看不见的文件。
    # 唯一例外：`.hidden/` 是「文件级归档」的约定目录（里面的 md 仍被解析，只是标记为隐藏）。
    dot_segs = [s for s in rel.split("/") if s.startswith(".")]
    stray = next((s for s in dot_segs if s != ".hidden"), None)
    if stray is not None:
        _fail(
            f"路径里有点开头的目录/文件（「{stray}」在 {rel} 里）：解析器会跳过它们，写进去等于写了个看不见的文件。"
            f"换成不以点开头的名字（要归档请放进 .hidden/ 目录），或先确认这份内容属于库外。"
        )
    if dot_segs and not allow_hidden:
        _fail(f"「{rel}」在归档目录 .hidden/ 里，默认不写。确认要改归档内容就传 allow_hidden=True")
    existing = _read_text(abs_)
    if mode == "create" and existing is not None:
        _fail(f"{rel} 已存在。要追加用 mode=append，要整篇覆盖用 mode=replace")
    # 整篇重写是作者说了算，其余模式要求标签成对
    validate_content(content, rel, balance=mode != "replace")

    if mode == "replace" or existing is None:
        nxt = content if content.endswith("\n") else content + "\n"
    else:
        # 追加也跟随原文件换行；末尾统一由这里补一个 eol（内容自带结尾换行剥掉）
        eol = _eol_of(existing)
        sep = eol if existing.endswith("\n") else eol + eol
        body = re.sub(r"^\n+|\n+$", "", content)
        if not body.strip():
            _fail("content 里只有空行，没有实际内容")
        nxt = existing + sep + body + eol
    os.makedirs(os.path.dirname(abs_), exist_ok=True)
    Path(abs_).write_text(nxt, encoding="utf-8", newline="")
    return {"rel": rel, "abs": abs_, "bytes": len(content.encode("utf-8")),
            "mode": mode, "created": existing is None}
