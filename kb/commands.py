"""NodeKB 命令逻辑（md 即库，零持久化状态）。

命令：read / search / diag / backlinks / write / rename / init / register / list / dump / vcs。
库 = 技能目录下 `.nodekb/`，实时解析。

本模块是语义层：返回值都是 (text | json, code)，工具层（mcp_server）与 CLI（__main__）
只负责包装。读路径语义与 Node 版 dsh-nodekb/lib/engine/commands.js 逐条对齐。
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Optional

from . import advice as advice_mod
from . import diag as diag_mod
from . import mdlib, parse, render, vcs
from .defs import collect_defs, format_def_read, refs_to_def

# ---------------------------------------------------------------- 库注册表

# 包内注册表（历史落点；含本机绝对路径，不进 git）
REGISTRY_PATH = str(Path(__file__).resolve().parent.parent / "kb_registry.json")
# 项目级注册表（kb_register 的写入落点，与 Node 版一致；随项目走）
PROJECT_REGISTRY = "kb_registry.json"
# DSH 插件的用户级注册表（只读兼容：让 Python MCP 能用 DSH 侧登记过的库）
DSH_REGISTRY = str(Path.home() / ".dsh" / "nodekb" / "registry.json")


def _read_registry_file(path: str) -> dict:
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data.get("libraries", {}) if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def load_registry() -> dict:
    """合并多源注册表（先到先得）：包内 → <cwd>/kb_registry.json →
    <cwd>/.nodekb/kb_registry.json → ~/.dsh/nodekb/registry.json（只读兼容）。"""
    merged: dict = {}
    for path in (REGISTRY_PATH,
                 os.path.join(os.getcwd(), PROJECT_REGISTRY),
                 os.path.join(os.getcwd(), ".nodekb", PROJECT_REGISTRY),
                 DSH_REGISTRY):
        for name, info in _read_registry_file(path).items():
            if name not in merged:
                merged[name] = info
    return merged


def save_registry(reg: dict) -> None:
    """写项目级注册表 <cwd>/kb_registry.json；cwd 不可写时回退包内注册表。"""
    payload = json.dumps({"libraries": reg}, ensure_ascii=False, indent=2)
    try:
        target = os.path.join(os.getcwd(), PROJECT_REGISTRY)
        with open(target, "w", encoding="utf-8") as f:
            f.write(payload)
    except OSError:
        with open(REGISTRY_PATH, "w", encoding="utf-8") as f:
            f.write(payload)


def register_existing(lib_dir: str, name: Optional[str] = None, hidden: bool = False) -> dict:
    """把**已存在**的库登记进项目注册表（只登记，不建库；建库走 kb_init）。"""
    base = Path(lib_dir).resolve()
    nodekb = base / ".nodekb"
    if not nodekb.is_dir():
        raise ValueError(f"{base} 下没有 .nodekb/（先 kb_init 建库，或确认传的是技能目录）")
    reg = load_registry()
    key = name or base.name
    entry = {"path": str(base)}
    if hidden:
        entry["hidden"] = True
    reg[key] = entry
    save_registry(reg)
    return entry


def unregister_db(name: str) -> None:
    reg = load_registry()
    reg.pop(name, None)
    save_registry(reg)


def _resolve_lib_path(p: Path) -> str:
    """技能目录或 .nodekb 路径 → .nodekb 目录（登记表里直接写 .nodekb 路径也认）。"""
    nodekb = p if p.name == ".nodekb" else p / ".nodekb"
    return str(nodekb)


def lib_dir_of(kb: Optional[str], lib: Optional[str]) -> str:
    """定位库根：lib（技能目录或 .nodekb 路径）优先；kb 收**库名或路径**（单一定位参数）。

    kb 像路径（含分隔符/绝对路径/以 .nodekb 结尾）就当路径用，否则查合并注册表。
    找不到时报错同时给出原参数，避免被拼接路径误导。
    """
    if lib:
        nodekb = _resolve_lib_path(Path(lib))
        if not os.path.isdir(nodekb):
            raise ValueError(f"库目录不存在: {nodekb}（你传入: {lib}）")
        return nodekb
    if kb:
        looks_like_path = bool(re.search(r"[\\/]", kb)) or kb.endswith(".nodekb") or os.path.isabs(kb)
        if looks_like_path:
            nodekb = _resolve_lib_path(Path(kb))
            if not os.path.isdir(nodekb):
                raise ValueError(f"库目录不存在: {nodekb}（你传入: {kb}）")
            return nodekb
        info = load_registry().get(kb) or {}
        if not info:
            raise KeyError(f"未注册的库: {kb}（用 kb register <名称> <技能目录> 或传 .nodekb 路径）")
        nodekb = _resolve_lib_path(Path(info["path"]))
        if not os.path.isdir(nodekb):
            raise ValueError(f"库目录不存在: {nodekb}（注册表 {kb} 指向 {info.get('path')}）")
        return nodekb
    raise ValueError("未指定库：用 kb <注册名 / .nodekb 路径> 或 --lib <技能目录>")


_LAST_LIB_ROOT: Optional[str] = None  # load_library 记录最近库根：CLI/webui 包装层默认用它


def load_library(
    kb: Optional[str] = None,
    lib: Optional[str] = None,
    problems: Optional[list] = None,
) -> dict[str, dict]:
    """解析 .nodekb 库为节点映射。problems 传入列表时：重复 TID 降级跳过并记录。

    解析成功后触发自动快照：若 .nodekb 已初始化内嵌 git 仓库且有变更则自动 commit。
    """
    global _LAST_LIB_ROOT
    nodekb = lib_dir_of(kb, lib)
    nodes = mdlib.parse_library(nodekb, problems)
    vcs.maybe_autosnap(nodekb)
    _LAST_LIB_ROOT = nodekb
    return nodes


# ---------------------------------------------------------------- vcs

def cmd_vcs(kb: Optional[str], lib: Optional[str], action: str, msg: Optional[str] = None,
            count: int = 5) -> tuple[str, int]:
    nodekb = lib_dir_of(kb, lib)
    if action == "init":
        return vcs.init(nodekb), 0
    if action == "status":
        return json.dumps(vcs.status(nodekb), ensure_ascii=False, indent=2), 0
    if action == "log":
        return json.dumps(vcs.history(nodekb, count), ensure_ascii=False, indent=2), 0
    if action == "commit":
        return vcs.commit(nodekb, msg or "kb commit"), 0
    return f"未知 vcs 动作: {action}", 2


# ---------------------------------------------------------------- read

# 整支渲染字符上限（0 = 不限）。防止一次调用打爆上下文（root ≈ 23.5 万字符）。
DEFAULT_MAXLEN = 50000

# 按 TID 直接读到归档节点时的脚注：让读者知道「你没看错，这东西平时不出现」
HIDDEN_NOTE = "\n\n（此节点标记为隐藏，按 TID 仍可读，--hidden 可显式展开）"


def clip_text(text: str, max_lines: int = 0, max_chars: int = 0) -> dict:
    """把长文本裁到行边界内：先看字符上限，再看行数上限。

    不静默丢内容——调用方必须把 take（已给到第几行）回给用户当续读坐标。
    """
    lines = text.split("\n")
    take = len(lines)
    chars = 0
    for i, ln in enumerate(lines):
        chars += len(ln) + 1
        if max_chars and chars > max_chars:
            take = i
            break
        if max_lines and i + 1 >= max_lines:
            take = i + 1
            break
    take = max(0, min(take, len(lines)))
    kept = "\n".join(lines[:take])
    return {"text": kept, "take": take, "total": len(lines), "chars": len(kept),
            "total_chars": len(text), "truncated": take < len(lines)}


def make_ctx(nodes: dict, lib_root: Optional[str] = None, defs: Optional[dict] = None) -> dict:
    """渲染上下文：有传入的 defs 就用（宿主侧会缓存），否则现扫一遍定义表。"""
    if defs is None:
        defs = collect_defs(nodes)[0]
    return {"defs": defs, "lib_root": lib_root}


def read(nodes: dict, target: str, opts: Optional[dict] = None) -> dict:
    """读取语义层（对齐 Node cmdRead）：返回 {text, code, ...}。

    opts: node/raw/toc（布尔位）、maxlen、offset、limit、find、depth、defs、lib_root。
    1.5.9 起：
    - offset/limit：mode=node 按「本节点正文行」开窗（1 起），头里有文件行号；
      mode=subtree 按「渲染结果的第几行」开窗（坐标不同，头部会写明）。
    - find：先给命中行（文件行号），再拿 offset 去读那一段。
    - 超 maxlen 不再报错，改成截断 + 续读坐标。
    """
    opts = opts or {}
    node_only = bool(opts.get("node"))
    raw = bool(opts.get("raw"))
    toc = bool(opts.get("toc"))
    maxlen = int(opts.get("maxlen") or 0)
    offset = int(opts.get("offset") or 0)
    limit = int(opts.get("limit") or 0)
    find = str(opts.get("find") or "").strip()
    depth = opts.get("depth")
    include_hidden = bool(opts.get("include_hidden"))
    try:
        tid = render.resolve_path(nodes, target)
    except (ValueError, KeyError) as e:
        return {"text": str(e), "code": 2}
    if tid is None:
        # 不是节点：再看是不是一个 tscl 定义 id（值的老家可能只是一句话）
        defs = opts.get("defs") or collect_defs(nodes)[0]
        defn = defs.get(target)
        if defn:
            return {"text": format_def_read(defn, refs_to_def(nodes, target, defn["ownerTid"])),
                    "code": 0, "def": target}
        cands = sorted(t for t in nodes if t.startswith(target) or t.startswith(target + ":"))[:10]
        msg = f"未找到节点: {target}"
        if cands:
            msg += "；候选: " + "、".join(cands)
        def_suffix = sorted(d for d in defs if target in d)[:5]
        if def_suffix:
            msg += "；同名 tscl 定义候选: " + "、".join(def_suffix)
        return {"text": msg, "code": 2}
    try:
        if toc:
            lines = render.toc_lines(nodes, tid, 0,
                                     depth=int(depth) if depth is not None else None,
                                     include_hidden=include_hidden)
            return {"text": "\n".join(lines), "code": 0, "hidden": bool(nodes[tid].get("hidden"))}
        if raw:
            return {"text": json.dumps(render.node_info(nodes, tid), ensure_ascii=False, indent=2), "code": 0}
        ctx = make_ctx(nodes, opts.get("lib_root"), opts.get("defs"))
        ctx["includeHidden"] = include_hidden
        node_obj = nodes[tid]

        # find：只给命中行，不给正文（省得为了找一个词读整段）
        if find:
            found = find_with_fallback(nodes, tid, find, deep=not node_only,
                                       max_=20, lib_root=ctx.get("lib_root"),
                                       include_hidden=include_hidden)
            hits = found["hits"]
            if not hits:
                return {"text": f"未命中: {find}（{'本节点' if node_only else '本支'}）", "code": 1,
                        "find": find, "hits": 0}
            how = f"（整串没中，改成「每个词都要出现」的退让匹配：{found['used']}）" if found["loose"] else ""
            head = (
                f"找到 {len(hits)} 处（{'本节点' if node_only else '本支'}，最多列 20 处）{how}。"
                f"行号是文件行号；mode=node 时把「节点正文第几行」当 offset，subtree 时按渲染行数。\n"
            )
            return {"text": head + format_find(found["used"], hits), "code": 0,
                    "find": find, "hits": len(hits), "loose": found["loose"]}

        if node_only:
            win = render.render_node_window(nodes, tid, ctx, offset=offset or 1, limit=limit)
            body = win["text"]
            clipped = None
            if maxlen and len(body) > maxlen:
                clipped = clip_text(body, max_chars=maxlen)
                body = clipped["text"]
            file = re.sub(r"#L.*$", "", node_obj.get("source") or "")
            windowed = offset > 1 or limit > 0 or clipped is not None or win["end"] < win["total"] or win["start"] > 1
            text = body
            if windowed:
                loc = (f"[{file}#L{win['first']}-L{win['last']} · "
                       f"本节点第 {win['start']}–{win['end']} 行 / 共 {win['total']} 行]")
                text = f"{loc}\n\n{body}"
                if clipped:
                    text += (
                        f"\n\n（已按 maxlen={maxlen} 截断：本窗口 {len(body)} 字符 / 共 {len(win['text'])} 字符；"
                        f"继续用 offset={win['start'] + clipped['take']}）"
                    )
                elif win["end"] < win["total"]:
                    text += f"\n\n（本节点后面还有 {win['total'] - win['end']} 行，继续用 offset={win['end'] + 1}）"
            kids = [c for c in nodes.values()
                    if c["parent_tid"] == tid and (include_hidden or not c.get("hidden"))]
            if kids:
                # 反直觉提示：带 ## 子节的页面只读 node 只回前言
                text += f"\n\n（本节点含 {len(kids)} 个子节：正文在子节里；看结构用 toc 模式，看整支不要传 node）"
            if node_obj.get("hidden"):
                text += HIDDEN_NOTE
            return {"text": text, "code": 0, "hidden": bool(node_obj.get("hidden"))}

        out = render.render_subtree(nodes, tid, 1, ctx)
        all_lines = out.split("\n")
        total = len(all_lines)
        start = max(1, offset or 1)
        want = limit if limit > 0 else total - start + 1
        take_lines = max(0, min(want, total - start + 1))
        body = "\n".join(all_lines[start - 1:start - 1 + take_lines])
        clipped = None
        if maxlen and len(body) > maxlen:
            clipped = clip_text(body, max_chars=maxlen)
            body = clipped["text"]
        shown = clipped["take"] if clipped else take_lines
        last = start + shown - 1
        windowed = start > 1 or limit > 0 or clipped is not None
        text = body
        if windowed:
            text = f"[整支第 {start}–{max(start, last)} 行 / 共 {total} 行]\n\n{body}"
            nxt = last + 1
            if nxt <= total:
                text += f"\n\n（后面还有 {total - last} 行，继续用 offset={nxt}" + (f"，maxlen={maxlen}" if maxlen else "") + "）"
        if node_obj.get("hidden") and not include_hidden:
            text += HIDDEN_NOTE
        return {"text": text, "code": 0, "hidden": bool(node_obj.get("hidden"))}
    except render.TransclusionError as e:
        return {"text": f"错误: {e}", "code": 2}
    except (KeyError, OSError) as e:
        return {"text": str(e), "code": 2}


def cmd_read(
    nodes: dict[str, dict],
    target: str,
    node: bool = False,
    raw: bool = False,
    as_json: bool = False,
    toc: bool = False,
    maxlen: int = 0,
    **kw,
) -> tuple[str, int]:
    """CLI/WebUI 兼容包装：布尔位参 → read()；as_json 时套 {"tid","text"} 外壳。"""
    opts = {"node": node, "raw": raw, "toc": toc, "maxlen": maxlen,
            "lib_root": kw.pop("lib_root", _LAST_LIB_ROOT), **kw}
    res = read(nodes, target, opts)
    out, code = res["text"], res["code"]
    if as_json and not raw and not toc and code == 0:
        tid = render.resolve_path(nodes, target)
        out = json.dumps({"tid": tid, "text": out}, ensure_ascii=False, indent=2)
    return out, code


# ---------------------------------------------------------------- search

# 中文虚词 2-gram（检索分词时过滤）
_STOP_GRAMS = {
    "怎么", "如何", "是否", "什么", "为什么", "一个", "这种", "那个", "这个",
    "他们", "我们", "你们", "进行", "以及", "还是", "就是", "不是", "没有",
    "可以", "需要", "问题", "情况", "时候", "地方", "东西", "因为", "所以",
    "但是", "然后", "接着", "开始", "最后", "主要", "目前", "已经", "现在",
    "等等", "如果", "那么", "不能", "不会", "应该", "可能",
}

_QUERY_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]+|[a-zA-Z0-9_.-]+")
_INDEX_TOKEN_RE = re.compile(r"[\u4e00-\u9fff]+|[a-z0-9_]+")


def _search_terms(query: str) -> list[str]:
    """query → 检索 term：非中文 token 原样；连续中文按 2-gram 拆分并过滤虚词。"""
    terms: list[str] = []
    for tok in _QUERY_TOKEN_RE.findall(query):
        if re.fullmatch(r"[\u4e00-\u9fff]+", tok):
            if len(tok) <= 2:
                if tok not in _STOP_GRAMS:
                    terms.append(tok)
                continue
            seen: set[str] = set()
            for i in range(len(tok) - 1):
                g = tok[i: i + 2]
                if g not in seen and g not in _STOP_GRAMS:
                    seen.add(g)
                    terms.append(g)
                if len(terms) >= 10:
                    break
        else:
            terms.append(tok)
    return list(dict.fromkeys(terms))


def _stable_tid(nodes: dict[str, dict], tid: str) -> str:
    """位置型段落 TID 提升为稳定句柄：沿 parent 上溯到文件/显式节点/文件夹。"""
    cur = nodes[tid]
    while cur.get("positional") and cur["parent_tid"] in nodes:
        cur = nodes[cur["parent_tid"]]
    return cur["tid"]


def line_hits_of(node: dict, term: str, max_: int = 3) -> list[dict]:
    """节点内的逐行命中：line = 源文件行号（node.lines 提供），content_line = 本节点正文第几行。"""
    q = term.lower()
    all_lines = [] if node["content"] == "" else node["content"].split("\n")
    out = []
    for i, ln in enumerate(all_lines):
        if len(out) >= max_:
            break
        if q not in ln.lower():
            continue
        out.append({
            "contentLine": i + 1,
            "line": (node.get("lines") or [])[i] if i < len(node.get("lines") or []) else 0,
            "text": ln.strip()[:160],
        })
    return out


def _rel_file(source: str, lib_root: Optional[str]) -> str:
    """绝对路径 → 库内相对路径（没有 lib_root 时原样返回，别造一个假的相对路径）。"""
    abs_ = re.sub(r"#L.*$", "", str(source or ""))
    if not lib_root or not abs_:
        return abs_
    try:
        rel = os.path.relpath(abs_, lib_root)
    except ValueError:
        return abs_
    return rel.replace(os.sep, "/") if rel and not rel.startswith("..") else abs_


def find_lines(nodes: dict, tid: str, term: str, max_: int = 20, deep: bool = True,
               lib_root: Optional[str] = None, include_hidden: bool = False) -> list[dict]:
    """在一个节点的子树里找逐行命中（deep=False 只看本节点）。

    行号是「同一次解析快照内的临时坐标」（文件被改动后要重新解析），不写进文档引用。
    """
    tids = sorted(render.subtree_tids(nodes, tid, include_hidden)) if deep else [tid]
    hits: list[dict] = []
    for t in tids:
        node = nodes.get(t)
        if not node or not node["content"]:
            continue
        file = _rel_file(node.get("source"), lib_root)
        for h in line_hits_of(node, term, max_ - len(hits)):
            if len(hits) >= max_:
                break
            hits.append({"tid": t, "file": file, "title": node["title"], **h})
        if len(hits) >= max_:
            break
    return hits


def find_with_fallback(nodes: dict, tid: str, term: str, deep: bool = True, max_: int = 20,
                       lib_root: Optional[str] = None, include_hidden: bool = False) -> dict:
    """kb_read find= 的唯一实现：先整串子串匹配，零命中时按词退让（每个词都要出现、不限顺序）。

    返回 {hits, used, loose}；used 是实际用的检索词（退让时形如 `甲 + 乙`）。
    """
    raw = str(term or "").strip()
    if not raw:
        return {"hits": [], "used": raw, "loose": False}
    hits = find_lines(nodes, tid, raw, max_=max_, deep=deep, lib_root=lib_root, include_hidden=include_hidden)
    if hits:
        return {"hits": hits, "used": raw, "loose": False}
    # 退让：拆词后每个词都要出现。`Fresnel coefficient` 因此能找到 `Fresnel reflection coefficient`
    raw_words = list(dict.fromkeys(w for w in re.split(r"[\s,，、;；]+", raw) if len(w) >= 2))
    words = [w.lower() for w in raw_words]
    if len(words) < 2:
        return {"hits": [], "used": raw, "loose": False}
    key = lambda h: f"{h['tid']}#{h['contentLine']}"  # noqa: E731
    sets = [find_lines(nodes, tid, w, max_=400, deep=deep, lib_root=lib_root,
                       include_hidden=include_hidden) for w in words]
    if not all(sets):
        return {"hits": [], "used": raw, "loose": False}
    common = sets[0]
    for s in sets[1:]:
        keep = {key(h) for h in s}
        common = [h for h in common if key(h) in keep]
    if not common:
        return {"hits": [], "used": raw, "loose": False}
    return {"hits": common[:max_], "used": " + ".join(raw_words), "loose": True}


def format_find(term: str, hits: list[dict]) -> str:
    if not hits:
        return f"没找到: {term}"
    return "\n".join(f"{h['file']}#L{h['line']} · {h['tid']}   {h['text']}" for h in hits)


def search(nodes: dict, query: str, type_: Optional[str] = None, limit: int = 10,
           offset: int = 0, snippet: int = 240, defs: Optional[dict] = None,
           lib_root: Optional[str] = None, lines: bool = False,
           include_hidden: bool = False) -> dict:
    """检索：2-gram 词面倒排 + 多词加权 + LIKE 兜底。返回 {total, count, offset, hits}。"""
    terms = _search_terms(query)
    idx: dict[str, set[str]] = {}
    for node in nodes.values():
        if node.get("hidden") and not include_hidden:
            continue  # 归档节点默认不参与检索
        text = f"{node['title']}\n{node['content']}\n{node['tid']}".lower()
        grams: set[str] = set()
        for tok in _INDEX_TOKEN_RE.findall(text):
            if tok.isascii():
                grams.add(tok)
            else:
                for i in range(len(tok) - 1):
                    grams.add(tok[i: i + 2])
        for g in grams:
            idx.setdefault(g, set()).add(node["tid"])

    scores: dict[str, int] = {}
    for g in terms:
        for tid in idx.get(g, ()):
            scores[tid] = scores.get(tid, 0) + 1
    rows: list = []
    if scores:
        ranked = sorted(scores.items(), key=lambda kv: (-kv[1], len(nodes[kv[0]]["content"])))
        for tid, _score in ranked:
            node = nodes[tid]
            if type_ and node["type"] != type_:
                continue
            rows.append(node)
    if not rows:  # LIKE 兜底：2-gram 未命中（生僻词/整句）时退回子串匹配
        for node in nodes.values():
            if node.get("hidden") and not include_hidden:
                continue
            if type_ and node["type"] != type_:
                continue
            if query not in node["title"] and query not in node["content"] and query not in node["tid"]:
                continue
            rows.append(node)
    total = len(rows)
    hits = []
    for node in rows[offset: offset + limit]:
        try:
            # 片段也要走同一次渲染：[[tscl="x"]] 得嵌成它的值，否则搜到值还得再读一次定义
            text = render.render_node(nodes, node["tid"], {"defs": defs or {}, "lib_root": lib_root})
        except render.TransclusionError:
            text = node["content"]
        idx0 = text.find(terms[0]) if terms else -1
        if idx0 < 0:
            idx0 = 0
        stable = _stable_tid(nodes, node["tid"])
        half = max(40, snippet // 2)
        hit = {
            # tid=稳定句柄（位置型段落上溯到文件/显式节点），ref=实际命中节点，positional 标记
            "tid": stable, "ref": node["tid"], "positional": bool(node.get("positional")),
            "hidden": bool(node.get("hidden")),
            "type": node["type"], "title": node["title"],
            "source": node["source"],
            "snippet": text[max(0, idx0 - half): idx0 + half + 1],  # 保留换行/缩进
        }
        # 可选的逐行命中（每个节点最多 3 条）：临时坐标，拿来喂 kb_read 的 offset
        if lines:
            hit["lines"] = line_hits_of(node, terms[0] or query, 3)
        hits.append(hit)
    return {"total": total, "count": len(hits), "offset": offset, "hits": hits}


def format_search(query: str, result: dict) -> str:
    """命中列表 → 紧凑文本（模型侧默认读这个）。"""
    if not result["hits"]:
        return f"无匹配: {query}"
    out = []
    for h in result["hits"]:
        mark = "（隐藏）" if h.get("hidden") else ""
        one = f"{h['tid']}  [{h['type']}] {h['title']}{mark}\n    …{h['snippet']}…"
        if h.get("lines"):
            file = re.sub(r"#L.*$", "", str(h.get("source") or ""))
            one += "\n" + "\n".join(f"    {file}#L{l['line']}  {l['text']}" for l in h["lines"])
        out.append(one)
    return "\n".join(out)


def cmd_search(
    nodes: dict[str, dict],
    query: str,
    type_: Optional[str] = None,
    limit: int = 10,
    as_json: bool = False,
    offset: int = 0,
    snippet: int = 240,
    lines: bool = False,
    include_hidden: bool = False,
) -> tuple[str, int]:
    """CLI/WebUI 兼容包装。as_json 时回结构化 JSON（hit 里可选带 lines）。"""
    result = search(nodes, query, type_=type_, limit=limit, offset=offset,
                    snippet=snippet, lines=lines, include_hidden=include_hidden,
                    defs=collect_defs(nodes)[0], lib_root=_LAST_LIB_ROOT)
    if as_json:
        return json.dumps(result, ensure_ascii=False, indent=2), 0
    text = format_search(query, result)
    return text, 0 if result["hits"] else 1


# ---------------------------------------------------------------- diag（薄包装）

def cmd_diag(
    nodes: dict[str, dict],
    problems: Optional[list] = None,
    strict: bool = False,
    lib_root=None,
) -> tuple[str, int]:
    """自检（三档）。advice 现算并原样进 report——CLI 与工具层看到同一份建议。"""
    defs, def_problems = collect_defs(nodes)
    adv = advice_mod.compute_advice(nodes, defs, str(lib_root) if lib_root else diag_mod.lib_root_of(nodes))
    report, code = diag_mod.diag(nodes, problems=problems, strict=strict, lib_root=lib_root,
                                 defs=defs, advice=adv, def_problems=def_problems)
    return json.dumps(report, ensure_ascii=False, indent=2), code


# ---------------------------------------------------------------- backlinks

def backlinks(nodes: dict, target: str, defs: Optional[dict] = None) -> dict:
    """谁引用了 target（改前必看）：扫全库三种引用里 kind != tscl 且 id 精确等于它的。

    target 也可以是一个 tscl 定义 id（回定义的被引列表）。返回 {target, count, backlinks[], text}。
    """
    defs = defs if defs is not None else collect_defs(nodes)[0]
    tid = render.resolve_path(nodes, target)
    if tid is None:
        # 与 kb_read 同一口径：节点找不到时再看是不是 <tscl> 定义
        defn = defs.get(target) or defs.get(re.sub(r"^tscl:", "", target))
        if defn:
            refs = refs_to_def(nodes, defn["id"], defn["ownerTid"])
            outside = [r for r in refs if not r["self"]]
            lines = [f"引用定义 <tscl id=\"{defn['id']}\"> 的位置：{len(outside)} 处（定义在 {defn['ownerTid']}）"]
            for r in outside:
                lines.append(f"- {r['tid']} · {r['title']}{'（旧语法）' if r['legacy'] else ''}  {r['source']}")
            if not outside:
                lines.append("（没有任何节点展开它）")
            if len(refs) > len(outside):
                lines.append(f"另有 {len(refs) - len(outside)} 处在定义所在节点内部（不计入）")
            return {
                "target": defn["id"], "kind": "def", "count": len(outside), "backlinks": outside,
                "text": "\n".join(lines),
            }
        raise KeyError(f"未找到节点或定义: {target}")
    rows = []
    for node in nodes.values():
        if node["tid"] == tid:
            continue
        if any(r["kind"] != "tscl" and r["id"] == tid
               for r in parse.extract_refs_struct(node.get("content") or "")):
            rows.append({"tid": node["tid"], "title": node["title"], "type": node["type"], "source": node["source"]})
    lines = [f"引用 {tid} 的节点：{len(rows)} 个"]
    for r in rows:
        lines.append(f"- {r['tid']} [{r['type']}] {r['title']}  {r['source']}")
    if not rows:
        lines.append("（没有任何节点引用它）")
    return {"target": tid, "count": len(rows), "backlinks": rows, "text": "\n".join(lines)}


def cmd_backlinks(nodes: dict[str, dict], target: str, as_json: bool = False) -> tuple[str, int]:
    try:
        result = backlinks(nodes, target)
    except KeyError as e:
        return str(e), 2
    if as_json:
        payload = {k: v for k, v in result.items() if k != "text"}
        return json.dumps(payload, ensure_ascii=False, indent=2), 0
    return result["text"], 0


# ---------------------------------------------------------------- dump

def cmd_dump(nodes: dict[str, dict], out_dir: str) -> tuple[str, int]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    written = []
    for tid in mdlib.lib_root_tids(nodes):
        text = render.render_subtree(nodes, tid)
        path = out / f"{tid}.md"
        path.write_text(text, encoding="utf-8")
        written.append(str(path))
    return json.dumps({"written": written}, ensure_ascii=False, indent=2), 0
