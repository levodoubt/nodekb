"""rules —— 库自己的规矩（`.nodekb/rules.json`）。

每个项目对知识库都有一套「我们这儿这么写」的约定。写进库里的规则文件之后，`kb_diag` 就能照着查。

设计原则：
- 没有 rules.json 的库行为完全不变（默认零配置、零告警）；
- 只做「声明式检查」，不做自动改写：违规报 warning 附文件行号，改不改由人和模型决定；
- 关键词只有两个：`refStyle`（引用风格）与 `limits.bytes`（文件体积）。

```json
{
  "refStyle": { "default": "plain", "doc": "expand", "lessons": "expand" },
  "limits": { "bytes": { "default": 12288, "lessons": 4096 } }
}
```

refStyle 取值：
- `expand`：允许 `[[node="…"]]`；`[[tscl="…"]]` 只允许指向 `fact:` 开头的定义。
- `plain`：不许写 `[[…]]` 引用，要写就写反引号里的纯文本。

目录键：文件相对库根的第一段目录名（`doc`、`lessons`、…）；库根下的散文件用 `.`。
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Optional

from . import parse

RULES_FILE = "rules.json"
REF_STYLES = ("plain", "expand")

_NODE_REF_RE = re.compile(r'\[\[node\s*=\s*"([^"]+)"\]\]')
_TSCL_REF_RE = re.compile(r'\[\[tscl\s*=\s*"([^"]+)"\]\]')


def rules_dir_key(rel: str) -> str:
    """文件相对路径 → 规则里的目录键（第一段目录；库根文件是 `.`）。"""
    p = str(rel or "").replace(os.sep, "/")
    i = p.find("/")
    return "." if i < 0 else p[:i]


def _bad(code: str, message: str) -> dict:
    return {"code": code, "message": message}


def load_rules(lib_root: Optional[Path]) -> dict:
    """读库的规则文件。不存在 → {rules: None}（零配置）；写坏了 → problems 里带一条，不抛异常。"""
    out: dict = {"file": None, "rules": None, "problems": []}
    if not lib_root:
        return out
    file = Path(lib_root) / RULES_FILE
    if not file.is_file():
        return out
    out["file"] = str(file)
    try:
        raw = json.loads(file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        out["problems"].append(_bad("rules-invalid", f"{RULES_FILE} 不是合法 JSON，本库的规矩未生效：{e}"))
        return out
    if not isinstance(raw, dict):
        out["problems"].append(_bad("rules-invalid", f'{RULES_FILE} 顶层必须是对象（形如 {{"refStyle":{{…}},"limits":{{…}}}}）'))
        return out

    problems: list = []
    rules: dict = {}
    for key in raw:
        if key not in ("refStyle", "limits"):
            problems.append(_bad("rules-unknown", f'{RULES_FILE} 里的未知字段「{key}」被忽略（只认 refStyle / limits）'))

    if "refStyle" in raw:
        rs = raw["refStyle"]
        if not isinstance(rs, dict):
            problems.append(_bad("rules-invalid", f'{RULES_FILE} 的 refStyle 必须是对象：{{"default":"plain","doc":"expand"}}'))
        else:
            style: dict = {}
            for dir_, val in rs.items():
                if val not in REF_STYLES:
                    problems.append(_bad(
                        "rules-invalid",
                        f"{RULES_FILE} 的 refStyle.{dir_} 只能是 {' / '.join(REF_STYLES)}：「{val}」",
                    ))
                    continue
                style["." if dir_ == "" else dir_] = val
            rules["refStyle"] = style

    if "limits" in raw:
        limits_raw = raw["limits"]
        if isinstance(limits_raw, dict) and any(k != "bytes" for k in limits_raw):
            problems.append(_bad("rules-unknown", f"{RULES_FILE} 的 limits 只认 bytes，其余字段被忽略"))
        bytes_ = limits_raw.get("bytes") if isinstance(limits_raw, dict) else None
        if limits_raw is not None and bytes_ is not None:
            if not isinstance(bytes_, dict):
                problems.append(_bad("rules-invalid", f'{RULES_FILE} 的 limits.bytes 必须是对象：{{"default":12288,"doc":4096}}'))
            else:
                lim: dict = {}
                for dir_, val in bytes_.items():
                    if not isinstance(val, (int, float)) or isinstance(val, bool) or val <= 0:
                        problems.append(_bad("rules-invalid", f"{RULES_FILE} 的 limits.bytes.{dir_} 必须是正数：「{val}」"))
                        continue
                    lim["." if dir_ == "" else dir_] = val
                rules["limits"] = {"bytes": lim}

    out["problems"].extend(problems)
    out["rules"] = rules if rules else None
    return out


def _style_for(rules: Optional[dict], dir_key: str) -> Optional[str]:
    style = (rules or {}).get("refStyle")
    if not style:
        return None
    if dir_key in style:
        return style[dir_key]
    return style.get("default")


def _bytes_for(rules: Optional[dict], dir_key: str) -> Optional[int]:
    bytes_ = (rules or {}).get("limits", {}).get("bytes")
    if not bytes_:
        return None
    if dir_key in bytes_:
        return bytes_[dir_key]
    if "." in bytes_:
        return bytes_["."]
    return bytes_.get("default")


def _blank_inline(line: str) -> str:
    """把一行的行内代码抹成等长空格（围栏由调用方跳过）。"""
    regions = parse.code_regions(line)
    if not regions:
        return line
    out = []
    cursor = 0
    for a, b in regions:
        if a < cursor or a >= len(line):
            continue
        out.append(line[cursor:a])
        out.append(" " * (min(b, len(line)) - a))
        cursor = min(b, len(line))
    out.append(line[cursor:])
    return "".join(out)


def check_rules(nodes: dict, rules: Optional[dict], lib_root) -> list[dict]:
    """按 rules.json 检查引用风格与文件体积。返回 [{code, message}]，只有 warnings。"""
    warnings: list[dict] = []
    if not rules or not lib_root:
        return warnings
    lib_root = str(lib_root)
    for node in nodes.values():
        if node.get("kind") != "file":
            continue
        abs_path = str(node.get("source") or "").split("#")[0]
        if not abs_path:
            continue
        rel = os.path.relpath(abs_path, lib_root)
        if rel.startswith(".."):
            continue
        dir_key = rules_dir_key(rel)
        rel_posix = rel.replace(os.sep, "/")

        style = _style_for(rules, dir_key)
        if style:
            try:
                text = Path(abs_path).read_text(encoding="utf-8", errors="replace")
            except OSError:
                text = ""
            fence = parse.make_fence_tracker()
            for i, line in enumerate(text.split("\n")):
                if fence(line) != "outside":
                    continue
                masked = _blank_inline(line)
                if "[[" not in masked:
                    continue
                for m in _NODE_REF_RE.finditer(masked):
                    if style == "plain":
                        warnings.append({
                            "code": "rules-ref-style",
                            "message": f'{rel_posix} 第 {i + 1} 行：本目录（{dir_key}）按 rules.json 要求写纯文本引用，不能用 [[node="…"]]（{m.group(1)}）',
                        })
                for m in _TSCL_REF_RE.finditer(masked):
                    if style == "plain":
                        warnings.append({
                            "code": "rules-ref-style",
                            "message": f'{rel_posix} 第 {i + 1} 行：本目录（{dir_key}）按 rules.json 要求写纯文本引用，不能用 [[tscl="…"]]（{m.group(1)}）',
                        })
                    elif style == "expand" and not m.group(1).startswith("fact:"):
                        warnings.append({
                            "code": "rules-ref-style",
                            "message": f'{rel_posix} 第 {i + 1} 行：rules.json 规定本目录只能展开 fact:* 定义，[[tscl="{m.group(1)}"]] 不是',
                        })

        limit = _bytes_for(rules, dir_key)
        if limit:
            try:
                size = os.path.getsize(abs_path)
            except OSError:
                size = 0
            if size > limit:
                warnings.append({
                    "code": "rules-file-size",
                    "message": (
                        f"{rel_posix} {size / 1024:.1f} KB，超过 rules.json 给本目录（{dir_key}）定的 "
                        f"{limit / 1024:.1f} KB——拆成几个文件，或把这条规则改掉"
                    ),
                })
    return warnings
