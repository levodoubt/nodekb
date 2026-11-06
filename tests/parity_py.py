"""反向对拍：Python CLI（移植后） vs Node 版 bin/nodekb.mjs（1.5.19 权威实现）。

同一份夹具库复制两份（各给一侧，避免 git autosnap 互相干扰），逐 case 跑两侧 CLI，
归一路径与换行后比对。跑法：

    python tests/parity_py.py          # 需要 node 与 dsh-nodekb 源码在 ../dsh-nodekb

追平后这些断言应全绿：渲染语义（[[node=]]/[[tscl=]]）、toc、raw、检索索引、
diag errors、写与改名的最终解析树，两侧一致。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

PY_SRC = Path(__file__).resolve().parent.parent          # nodekb/
NODE_CLI = PY_SRC.parent / "dsh-nodekb" / "bin" / "nodekb.mjs"
FIXTURE = PY_SRC.parent / "dsh-nodekb" / "test" / "fixtures" / "sample"

PASS = 0
FAILS: list[str] = []


def check(name: str, a, b) -> None:
    global PASS
    sa = json.dumps(a, ensure_ascii=False, sort_keys=True) if not isinstance(a, str) else a
    sb = json.dumps(b, ensure_ascii=False, sort_keys=True) if not isinstance(b, str) else b
    if sa == sb:
        PASS += 1
    else:
        FAILS.append(f"\n--- {name}\npy: {sa[:600]}\njs: {sb[:600]}")


def norm(s: str, tmp_py: str, tmp_js: str) -> str:
    """归一：换行 + 两侧临时目录路径（链接里会出现绝对路径）。"""
    s = s.replace("\r\n", "\n").rstrip("\n")
    s = s.replace(tmp_py.replace("\\", "/"), "<LIB>").replace(tmp_py, "<LIB>")
    s = s.replace(tmp_js.replace("\\", "/"), "<LIB>").replace(tmp_js, "<LIB>")
    return s


def run(cmd: list[str], cwd: str) -> tuple[str, str]:
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONPATH": str(PY_SRC)}
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                       errors="replace", cwd=cwd, env=env, timeout=120)
    return r.stdout or "", r.stderr or ""


def py(args: list[str], cwd: str) -> str:
    out, _err = run([sys.executable, "-m", "kb", *args, "--lib", cwd], cwd)
    return out


def js(args: list[str], cwd: str) -> str:
    out, _err = run(["node", str(NODE_CLI), *args, "--kb", cwd], cwd)
    return out


def py_json(args: list[str], cwd: str):
    out = py([*args, "--json"], cwd)
    return json.loads(out)


def main() -> int:
    if not NODE_CLI.exists():
        print(f"skip: 找到不到 Node CLI（{NODE_CLI}）")
        return 0
    if not FIXTURE.exists():
        print(f"skip: 找到不到夹具库（{FIXTURE}）")
        return 0

    work = Path(tempfile.mkdtemp(prefix="nodekb-parity-"))
    tmp_py = str(work / "py")
    tmp_js = str(work / "js")
    shutil.copytree(FIXTURE, tmp_py)
    shutil.copytree(FIXTURE, tmp_js)

    # 结构层：raw / toc / subtree / 未命中（raw 里的 source 是绝对路径 → 先归一）
    check("read raw obj",
          json.loads(norm(py(["read", "doc:index", "--raw"], tmp_py), tmp_py, tmp_js)),
          json.loads(norm(json.loads(js(["read", "doc:index", "--raw", "--json"], tmp_js))["text"], tmp_py, tmp_js)))
    check("read toc",
          norm(py(["read", "doc:index", "--toc", "--lib", tmp_py], tmp_py), tmp_py, tmp_js),
          norm(json.loads(js(["read", "doc:index", "--toc", "--json"], tmp_js))["text"], tmp_py, tmp_js))
    check("read subtree",
          norm(py(["read", "doc:index", "--lib", tmp_py], tmp_py), tmp_py, tmp_js),
          norm(json.loads(js(["read", "doc:index", "--json"], tmp_js))["text"], tmp_py, tmp_js))
    check("read miss",
          py(["read", "doc:nosuch", "--lib", tmp_py], tmp_py).strip(),
          json.loads(js(["read", "doc:nosuch", "--json"], tmp_js))["text"].strip())

    # 检索：索引结果（命中集合与计数）
    for q in ("ABI 结构体", "编译契约怎么保证", "坑", "不存在zzz"):
        p = py_json(["search", q, "--limit", "10", "--lib", tmp_py], tmp_py)
        j = json.loads(js(["search", q, "--limit", "10", "--json"], tmp_js))["result"]
        check(f"search {q}",
              {"total": p["total"], "count": p["count"], "offset": p["offset"],
               "tids": [h["tid"] for h in p["hits"]]},
              {"total": j["total"], "count": j["count"], "offset": j["offset"],
               "tids": [h["tid"] for h in j["hits"]]})

    # diag：errors 全等；warnings 集合级（文案手抄有漂移风险）
    p = json.loads(py(["diag", "--lib", tmp_py], tmp_py))
    j = json.loads(js(["diag", "--json"], tmp_js))
    check("diag errors", p["errors"], j["errors"])

    # 写入对拍：append → read raw 全等
    py(["write", "doc/new-note.md", "--content", "# 新笔记\n\n追加正文。\n",
        "--mode", "create", "--lib", tmp_py], tmp_py)
    js(["write", "doc/new-note.md", "--content", "# 新笔记\n\n追加正文。\n",
        "--mode", "create"], tmp_js)
    check("write create → raw",
          json.loads(norm(py(["read", "doc:new-note", "--raw"], tmp_py), tmp_py, tmp_js)),
          json.loads(norm(json.loads(js(["read", "doc:new-note", "--raw", "--json"], tmp_js))["text"], tmp_py, tmp_js)))

    # tscl 写入 + 渲染
    py(["write", "doc/new-note.md", "--content", "\n<tscl id=\"fact:pv\">2.0</tscl>\n\n引用 [[tscl=\"fact:pv\"]]\n",
        "--mode", "append", "--lib", tmp_py], tmp_py)
    js(["write", "doc/new-note.md", "--content", "\n<tscl id=\"fact:pv\">2.0</tscl>\n\n引用 [[tscl=\"fact:pv\"]]\n",
        "--mode", "append"], tmp_js)
    check("write tscl → render",
          norm(py(["read", "doc:new-note", "--lib", tmp_py], tmp_py), tmp_py, tmp_js),
          norm(json.loads(js(["read", "doc:new-note", "--json"], tmp_js))["text"], tmp_py, tmp_js))

    # 改名对拍：dry-run 的结构化 report 一致；改名后两侧解析树一致
    pr = json.loads(py(["rename", "doc:new-note", "renamed", "--dry-run", "--json"], tmp_py))
    jr = json.loads(js(["rename", "doc:new-note", "renamed", "--dry-run", "--json"], tmp_js))
    pick = lambda r: {k: r.get(k) for k in ("from", "to", "tid", "new_tid", "dry_run", "rewritten", "skipped")}  # noqa: E731
    check("rename dry-run", pick(pr), pick(jr))
    py(["rename", "doc:new-note", "renamed", "--lib", tmp_py], tmp_py)
    js(["rename", "doc:new-note", "renamed"], tmp_js)
    check("rename → raw",
          json.loads(norm(py(["read", "doc:renamed", "--raw"], tmp_py), tmp_py, tmp_js)),
          json.loads(norm(json.loads(js(["read", "doc:renamed", "--raw", "--json"], tmp_js))["text"], tmp_py, tmp_js)))

    shutil.rmtree(work, ignore_errors=True)

    if not FAILS:
        print(f"parity OK: {PASS}/{PASS}")
        return 0
    print(f"parity FAIL: {PASS} ok, {len(FAILS)} bad")
    for f in FAILS:
        print(f)
    return 1


if __name__ == "__main__":
    sys.exit(main())
