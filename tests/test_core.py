"""NodeKB 核心回归测试（md 即库：.nodekb 递归解析 → 节点树 → 命令）。

与 Node 版 dsh-nodekb 1.5.19 语义对齐：三语法引用、parent 三规则、
diag 三档、写路径四道拦截、改名引用重写。
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path

from kb import commands, defs as defs_mod, diag as diag_mod, hide as hide_mod, mdlib, parse, render, rename as rename_mod, vcs, write as write_mod
from kb import __main__ as kb_main
from kb import mcp_server


def make_lib(files: dict[str, str], sub: str = "doc") -> str:
    """建临时技能目录（.nodekb/<sub>/…），返回技能目录路径。"""
    tmp = Path(tempfile.mkdtemp())
    nodekb = tmp / ".nodekb"
    (nodekb / sub).mkdir(parents=True)
    for name, text in files.items():
        (nodekb / sub / name).write_text(text, encoding="utf-8")
    return str(tmp)


def parse(tmp: str) -> dict:
    return mdlib.parse_library(str(Path(tmp) / ".nodekb"))


def ctx_of(tmp: str, nodes: dict) -> dict:
    return {"defs": defs_mod.collect_defs(nodes)[0], "lib_root": str(Path(tmp) / ".nodekb")}


class TestParse(unittest.TestCase):
    def test_folder_and_file_nodes(self):
        tmp = make_lib({"01-概述.md": "# 概述\n\n## 1.1 目标\n\n正文A。\n"})
        nodes = parse(tmp)
        self.assertIn("root", nodes)
        self.assertIn("doc", nodes)  # 文件夹节点
        self.assertEqual(nodes["doc"]["type"], "doc")
        self.assertIn("doc:01-概述", nodes)  # 文件节点
        self.assertEqual(nodes["doc:01-概述"]["parent_tid"], "doc")
        self.assertIn("doc:01-概述:1.1", nodes)
        self.assertEqual(nodes["doc:01-概述:1.1"]["content"], "正文A。")

    def test_custom_folder_type(self):
        # ModelInfo 自定义文件夹 → type=modelinfo
        tmp = make_lib({"readme.md": "# 模型信息\n"}, sub="ModelInfo")
        nodes = parse(tmp)
        self.assertIn("modelinfo", nodes)
        self.assertEqual(nodes["modelinfo"]["type"], "modelinfo")
        self.assertIn("modelinfo:readme", nodes)
        self.assertEqual(nodes["modelinfo:readme"]["type"], "modelinfo")

    def test_explicit_node_nested_defaults_to_outer(self):
        # 嵌套显式节点缺省挂**外层节点**
        tmp = make_lib({"02.md": "<node name=\"a\">根\n<node name=\"b\">子</node>\n</node>\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["a"]["parent_tid"], "doc:02")
        self.assertEqual(nodes["b"]["parent_tid"], "a")
        self.assertEqual(nodes["b"]["content"], "子")

    def test_top_level_nodes_are_siblings(self):
        # 1.5.8：顶层平铺的显式节点并列挂**文件节点**（不再链到第一个 <node>）
        tmp = make_lib({"02.md": "<node name=\"a\">一</node>\n<node name=\"b\">二</node>\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["a"]["parent_tid"], "doc:02")
        self.assertEqual(nodes["b"]["parent_tid"], "doc:02")

    def test_section_parent_is_file_node(self):
        # 1.5.7：## 段的父节点**恒为文件节点**（不挂显式节点）
        tmp = make_lib({"01.md": "<node name=\"a\">一</node>\n\n## 1.1\n\n段正文\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["doc:01:1.1"]["parent_tid"], "doc:01")

    def test_no_node_parent_to_file(self):
        # 无 <node> 的文件：H2 段 parent = 文件节点
        tmp = make_lib({"01.md": "## 1.1\n\n正文。\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["doc:01:1.1"]["parent_tid"], "doc:01")

    def test_explicit_node_full_attrs(self):
        tmp = make_lib({"03.md": "<node name=\"a\" parent=\"b\" type=\"fact\">值</node>\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["a"]["parent_tid"], "b")
        self.assertEqual(nodes["a"]["type"], "fact")

    def test_attrs_single_quote_and_aliases(self):
        # 单双引号等价；tid= 是 name= 的别名；title= 给显示名
        tmp = make_lib({"01.md": "<node name='a' title='显示名'>正文</node>\n<node tid=\"b\">另一节</node>\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["a"]["title"], "显示名")
        self.assertIn("b", nodes)
        self.assertEqual(nodes["b"]["parent_tid"], "doc:01")

    def test_h3_does_not_split(self):
        # 段边界只认 #/##：### 及更深不建节点、不切段
        tmp = make_lib({"01.md": "## 1.1\n\n正文\n\n### 1.1.1\n\n深正文\n"})
        nodes = parse(tmp)
        self.assertIn("doc:01:1.1", nodes)
        self.assertNotIn("doc:01:1.1.1", nodes)
        self.assertIn("深正文", nodes["doc:01:1.1"]["content"])

    def test_lines_track_source(self):
        # lines 与 content 逐行对齐（H1/标签行被剔除后行号仍指源文件）
        tmp = make_lib({"01.md": "# 标\n\n## 1.1\n\n第一行\n第二行\n"})
        nodes = parse(tmp)
        sec = nodes["doc:01:1.1"]
        self.assertEqual(sec["content"], "第一行\n第二行")
        self.assertEqual(sec["lines"], [5, 6])
        self.assertEqual(sec["content_line"], 5)

    def test_unclosed_node_is_problem(self):
        # 未闭合 <node>：解析收尾兜底报问题（diag 定级 error）
        probs: list = []
        tmp = make_lib({"01.md": "<node name=\"a\">没闭合\n\n## 1.1\n\n被吞\n"})
        nodes = mdlib.parse_library(str(Path(tmp) / ".nodekb"), probs)
        self.assertTrue(any("未闭合的 <node>" in p for p in probs))
        self.assertNotIn("doc:01:1.1", nodes)  # 段被吞进节点正文
        report, code = diag_mod.diag(nodes, problems=probs)
        self.assertEqual(code, 2)
        self.assertTrue(any("未闭合的 <node>" in e for e in report["errors"]))

    def test_unclosed_tscl_is_problem(self):
        probs: list = []
        tmp = make_lib({"01.md": "<tscl id=\"v\">1\n\n## 1.1\n\n被吞\n"})
        nodes = mdlib.parse_library(str(Path(tmp) / ".nodekb"), probs)
        self.assertTrue(any("未闭合的 <tscl>" in p for p in probs))

    def test_tscl_body_is_verbatim(self):
        # 宏体内 ## 与 </node> 一律原文（tscl_open 状态机）
        tmp = make_lib({"01.md": "## 1\n\n<tscl id=\"v\">\n## 不是标题\n</node> 也不是\n</tscl>\n\n## 2\n\n真段\n"})
        nodes = parse(tmp)
        self.assertEqual(nodes["doc:01:1"]["content"].count("## 不是标题"), 1)
        self.assertIn("doc:01:2", nodes)

    def test_fence_tilde(self):
        # ~~~ 围栏与 ``` 同等：内部 ## 不切分
        tmp = make_lib({"01.md": "# F\n\n~~~\n## not a heading\n~~~\n\n## Real\n正文\n"})
        nodes = parse(tmp)
        self.assertNotIn("doc:01:not a heading", nodes)
        self.assertIn("doc:01:1", nodes)
        self.assertEqual(nodes["doc:01:1"]["title"], "Real")

    def test_duplicate_tid_raises(self):
        tmp = make_lib({"01.md": "<node name=\"x\">1</node>\n", "02.md": "<node name=\"x\">2</node>\n"})
        with self.assertRaises(ValueError):
            parse(tmp)


class TestRender(unittest.TestCase):
    def test_tscl_ref_expands_value(self):
        tmp = make_lib({"02.md": "## 2.1\n\n版本是 [[tscl=\"fact:ver\"]]。\n"})
        nodekb = Path(tmp) / ".nodekb" / "doc"
        (nodekb / "00.md").write_text("<tscl id=\"fact:ver\">20261003.0.0</tscl>\n", encoding="utf-8")
        nodes = parse(tmp)
        text = render.render_node(nodes, "doc:02:2.1", ctx_of(tmp, nodes))
        self.assertIn("版本是 20261003.0.0。", text)
        self.assertNotIn("[[tscl=", text)

    def test_legacy_def_ref_still_expands(self):
        # 旧语法指向定义：先查定义再查节点（1.x 兼容）
        tmp = make_lib({"02.md": "## 2.1\n\n版本是 [[fact:ver]]。\n"})
        nodekb = Path(tmp) / ".nodekb" / "doc"
        (nodekb / "00.md").write_text("<tscl id=\"fact:ver\">20261003.0.0</tscl>\n", encoding="utf-8")
        nodes = parse(tmp)
        text = render.render_node(nodes, "doc:02:2.1", ctx_of(tmp, nodes))
        self.assertIn("20261003.0.0", text)

    def test_node_ref_renders_link_not_value(self):
        # 1.1 起 [[node="x"]] 只渲染链接，不复制正文
        tmp = make_lib({"02.md": "# Alpha\n\n## A\n\nAAA\n"})
        nodekb = Path(tmp) / ".nodekb" / "doc"
        (nodekb / "entry.md").write_text("# 入口\n\n[[node=\"doc:02\"]]\n", encoding="utf-8")
        nodes = parse(tmp)
        text = render.render_node(nodes, "doc:entry", ctx_of(tmp, nodes))
        self.assertIn("[Alpha]", text)
        self.assertIn("doc/02.md", text)
        self.assertNotIn("AAA", text)

    def test_subtree_two_pass_no_def_dup(self):
        # 两遍渲染：定义体只出现一次（不在输出中出现两遍）
        tmp = make_lib({"01.md": "# 文件\n\n<tscl id=\"v\">V1</tscl>\n\n<node name=\"a\">值是 [[tscl=\"v\"]]</node>\n"})
        nodes = parse(tmp)
        text = render.render_subtree(nodes, "doc:01", 1, ctx_of(tmp, nodes))
        self.assertEqual(text.count("V1"), 1)

    def test_cycle_detected(self):
        # tscl 定义互引成环
        tmp = make_lib({"a.md": "<tscl id=\"x\">见 [[tscl=\"y\"]]</tscl>\n",
                        "b.md": "<tscl id=\"y\">见 [[tscl=\"x\"]]</tscl>\n"})
        nodes = parse(tmp)
        defs = defs_mod.collect_defs(nodes)[0]
        with self.assertRaises(render.TransclusionError) as cm:
            render.expand("见 [[tscl=\"x\"]]", nodes, [], {"defs": defs})
        self.assertIn("循环引用", str(cm.exception))

    def test_dangling_ref_diag(self):
        tmp = make_lib({"01.md": "见 [[node=\"nope\"]]。\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 2)
        self.assertIn("悬空引用", out)

    def test_render_subtree(self):
        tmp = make_lib({"01.md": "# 标题\n\n## 1.1\n\n正文。\n"})
        nodes = parse(tmp)
        text = render.render_subtree(nodes, "doc:01")
        self.assertIn("# 标题", text)
        self.assertIn("## 1.1", text)

    def test_resolve_path_root_forms(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodes = parse(tmp)
        self.assertEqual(render.resolve_path(nodes, ""), "root")
        self.assertEqual(render.resolve_path(nodes, "."), "root")
        self.assertEqual(render.resolve_path(nodes, "./"), "root")


class TestCommands(unittest.TestCase):
    def test_read_node_and_toc(self):
        tmp = make_lib({"01.md": "# 概述\n\n## 1.1\n\n正文A。\n"})
        nodes = parse(tmp)
        text, code = commands.cmd_read(nodes, "doc:01:1.1", node=True)
        self.assertEqual(code, 0)
        self.assertEqual(text, "正文A。")
        toc, _ = commands.cmd_read(nodes, "doc", toc=True)
        self.assertIn("doc:01", toc)

    def test_read_window_and_offsets(self):
        # 1.5.9：offset/limit 行窗 + 两套坐标
        body = "\n".join(f"第{i}行" for i in range(1, 31))
        tmp = make_lib({"01.md": "# 大\n\n" + body + "\n"})
        nodes = parse(tmp)
        res = commands.read(nodes, "doc:01", {"offset": 3, "limit": 5})
        self.assertEqual(res["code"], 0)
        self.assertIn("[整支第 3–7 行 / 共 ", res["text"])
        self.assertIn("继续用 offset=8", res["text"])

    def test_read_find_with_fallback(self):
        tmp = make_lib({"01.md": "# F\n\n## 1.1\n\nFresnel reflection coefficient 是 0.3。\n"})
        nodes = parse(tmp)
        res = commands.read(nodes, "doc:01", {"find": "Fresnel coefficient"})
        self.assertEqual(res["code"], 0)
        self.assertTrue(res.get("loose"))  # 整串没中 → 按词退让
        self.assertIn("找到 1 处", res["text"])
        self.assertIn("#L", res["text"])

    def test_read_target_is_def_id(self):
        # target 是 tscl 定义 id → 回定义体 + 被引列表
        tmp = make_lib({"01.md": "<tscl id=\"fact:ver\">1.5.19</tscl>\n\n<node name=\"a\">版本 [[tscl=\"fact:ver\"]]</node>\n"})
        nodes = parse(tmp)
        res = commands.read(nodes, "fact:ver", {})
        self.assertEqual(res["code"], 0)
        self.assertIn("定义体 <tscl id=\"fact:ver\">", res["text"])
        self.assertIn("被引用 1 处", res["text"])

    def test_toc_depth(self):
        tmp = make_lib({"01.md": "# 概述\n\n## 1.1\n\nA\n"})
        nodes = parse(tmp)
        text, _ = commands.cmd_read(nodes, "root", toc=True, depth=0)
        self.assertIn("个子节未展开", text)

    def test_search_chinese(self):
        tmp = make_lib({"01.md": "## 1.1\n\n出图后脸崩了应该修脸。\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_search(nodes, "脸崩", as_json=True)
        self.assertEqual(code, 0)
        self.assertIn("doc:01:1.1", out)

    def test_search_multiword(self):
        tmp = make_lib({
            "01.md": "## 1.1\n\n白模测试 denoise 参数。\n",
            "02.md": "## 2.1\n\n白模控制。\n",
        })
        nodes = parse(tmp)
        out, code = commands.cmd_search(nodes, "白模 denoise", as_json=True)
        hits = json.loads(out)["hits"]
        self.assertEqual(hits[0]["ref"], "doc:01:1.1")  # 命中节点
        self.assertEqual(hits[0]["tid"], "doc:01")      # 稳定句柄（位置型段落上溯到文件）
        self.assertTrue(hits[0]["positional"])

    def test_search_lines(self):
        tmp = make_lib({"01.md": "## 1\n\nreconcile 出现。\n"})
        nodes = parse(tmp)
        out, _ = commands.cmd_search(nodes, "reconcile", as_json=True, lines=True)
        hit = json.loads(out)["hits"][0]
        self.assertEqual(hit["lines"][0]["line"], 3)  # 文件行号（## 1=1、空=2、正文=3）

    def test_backlinks_node_and_def(self):
        tmp = make_lib({
            "01.md": "<tscl id=\"fact:v\">V</tscl>\n\n<node name=\"a\">用 [[tscl=\"fact:v\"]] 与 [[node=\"doc:02\"]]</node>\n",
            "02.md": "# 二号\n",
        })
        nodes = parse(tmp)
        res = commands.backlinks(nodes, "fact:v")
        self.assertEqual(res["count"], 1)
        self.assertEqual(res["backlinks"][0]["tid"], "a")
        res2 = commands.backlinks(nodes, "doc:02")
        self.assertEqual(res2["count"], 1)
        self.assertEqual(res2["backlinks"][0]["tid"], "a")

    def test_register_requires_existing_nodekb(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        with self.assertRaises(ValueError):
            commands.register_existing(str(tmp))  # 没有 .nodekb → 拒绝
        (tmp / ".nodekb").mkdir()
        old_cwd = os.getcwd()
        os.chdir(tmp)
        try:
            entry = commands.register_existing(str(tmp))
            self.assertEqual(entry["path"], str(tmp.resolve()))
            reg = commands.load_registry()
            self.assertEqual(reg[tmp.name]["path"], str(tmp.resolve()))
        finally:
            os.chdir(old_cwd)

    def test_kb_init_scaffold(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        from kb import scaffold as scaffold_mod, vcs
        res = scaffold_mod.scaffold(str(tmp / ".nodekb"))
        self.assertIn("README.md", res["created"])
        self.assertIn("index/entry.md", res["created"])
        self.assertIn("doc/00-overview.md", res["created"])
        # 幂等：再铺一次全部跳过
        res2 = scaffold_mod.scaffold(str(tmp / ".nodekb"))
        self.assertEqual(res2["created"], [])
        # 误传上级目录（有 README.md/doc 但没有 .nodekb）→ 拒
        parent = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(parent, ignore_errors=True))
        (parent / "README.md").write_text("# 项目\n", encoding="utf-8")
        self.assertTrue(scaffold_mod.looks_like_existing_project(str(parent)))


class TestWrite(unittest.TestCase):
    def test_create_and_append(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        nodes = parse(tmp)
        res = write_mod.write_into(nodekb, nodes, "notes/x.md", "第一行\n", "create")
        self.assertTrue(res["created"])
        self.assertEqual(res["rel"], "notes/x.md")
        # create 已存在 → 拒
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "notes/x.md", "再建", "create")
        # append 由工具补结尾换行
        write_mod.write_into(nodekb, parse(tmp), "notes/x.md", "第二行", "append")
        text = (Path(nodekb) / "notes" / "x.md").read_text(encoding="utf-8")
        self.assertEqual(text, "第一行\n\n第二行\n")
        # 不带 .md 的路径拒（与 Node 一致：库文件必须小写 .md）
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "notes/y", "内容", "create")

    def test_crlf_normalized(self):
        # 四道拦截①：CRLF 归一 LF，落盘按原文件 eol 拼回
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        f = Path(nodekb) / "doc" / "crlf.md"
        f.write_bytes("# CRLF 文件\r\n\r\n原文\r\n".encode("utf-8"))
        write_mod.write_into(nodekb, parse(tmp), "doc/crlf.md", "追加内容\r\n", "append")
        raw = f.read_bytes().decode("utf-8")
        self.assertNotIn("\r\r", raw)
        self.assertTrue(raw.endswith("\r\n"))

    def test_unbalanced_tags_rejected(self):
        # 四道拦截②：闭标签多于开标签 → 拒（截断节点）
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "doc/01.md", "正文\n</node>\n", "append")

    def test_dot_segment_rejected(self):
        # 四道拦截③：点开头路径 = 隐形文件
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), ".draft/x.md", "内容", "create")

    def test_uppercase_md_rejected(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "doc/X.MD", "内容", "create")

    def test_bare_target_does_not_create_file(self):
        # TID 判定顺序：既非已有 TID 也非路径 → 报错，不在库根造文件
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "readme", "内容", "append")
        self.assertFalse((Path(nodekb) / "readme.md").exists())

    def test_node_mode_in_place(self):
        tmp = make_lib({"01.md": "<node name=\"a\">旧正文</node>\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        write_mod.write_into(nodekb, parse(tmp), "a", "新正文", "node")
        self.assertIn("新正文", (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8"))
        # file 节点的 TID 拒 mode=node
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "doc:01", "整篇", "node")

    def test_section_write_idempotent(self):
        # 段写入幂等：连写同一段不累积空行
        tmp = make_lib({"01.md": "# A\n\n## 1.1\n\n旧正文\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        write_mod.write_into(nodekb, parse(tmp), "doc:01:1.1", "新正文", "node")
        write_mod.write_into(nodekb, parse(tmp), "doc:01:1.1", "再改", "node")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("## 1.1\n\n再改\n", text)
        self.assertNotIn("旧正文", text)
        self.assertNotIn("\n\n\n", text)

    def test_section_heading_rules(self):
        tmp = make_lib({"01.md": "# A\n\n## 1.1 旧名\n\n正文\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        # 首行 = 本段标题 → 剥掉（kb_read 回贴不插第二段）
        write_mod.write_into(nodekb, parse(tmp), "doc:01:1.1", "## 1.1 旧名\n\n新正文", "node")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertEqual(text.count("## 1.1 旧名"), 1)
        # 首行同级标题 → 连标题一起换
        write_mod.write_into(nodekb, parse(tmp), "doc:01:1.1", "## 1.1 新名\n\n更新", "node")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("## 1.1 新名", text)
        self.assertNotIn("## 1.1 旧名", text)
        # 首行更深标题 → 拒
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, parse(tmp), "doc:01:1.1", "### 更深\n\nx", "node")


class TestRename(unittest.TestCase):
    def test_rename_rewrites_refs(self):
        tmp = make_lib({
            "01.md": "<node name=\"a\">见 [[node=\"doc:02\"]] 与 [[node=\"doc:02:1\"]] 与旧写法 [[doc:02]]</node>\n",
            "02.md": "# 二号\n\n<node name=\"b\" parent=\"doc:02\">子</node>\n",
        })
        nodekb = str(Path(tmp) / ".nodekb")
        report = rename_mod.rename_file_node(nodekb, parse(tmp), "doc:02", "03-新名")
        self.assertTrue(report["renamed"])
        self.assertEqual(report["new_tid"], "doc:03-新名")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("[[node=\"doc:03-新名\"]]", text)
        self.assertIn("[[node=\"doc:03-新名:1\"]]", text)
        self.assertIn("[[doc:03-新名]]", text)
        self.assertNotIn("doc:02", text)
        # 子节点的 parent= 也跟着走
        text2 = (Path(nodekb) / "doc" / "03-新名.md").read_text(encoding="utf-8")
        self.assertIn("parent=\"doc:03-新名\"", text2)

    def test_rename_fence_untouched(self):
        tmp = make_lib({"01.md": "# 一\n\n```\n[[node=\"doc:02\"]] 是示例\n```\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        (Path(nodekb) / "doc" / "02.md").write_text("# 二\n", encoding="utf-8")
        rename_mod.rename_file_node(nodekb, parse(tmp), "doc:02", "03-x")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("[[node=\"doc:02\"]]", text)  # 围栏内示例不动

    def test_rename_slug_collision_rejected(self):
        tmp = make_lib({"01.md": "# 一\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        (Path(nodekb) / "doc" / "02.md").write_text("# 二\n", encoding="utf-8")
        (Path(nodekb) / "doc" / "02 a.md").write_text("# 二空格\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            rename_mod.rename_file_node(nodekb, parse(tmp), "doc:02", "02 a")

    def test_rename_case_only(self):
        tmp = make_lib({"01.md": "# 一\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        (Path(nodekb) / "doc" / "Readme.md").write_text("# R\n", encoding="utf-8")
        nodes = parse(tmp)
        tid = "doc:readme"
        report = rename_mod.rename_file_node(nodekb, nodes, tid, "README")
        self.assertTrue(report.get("case_only"))
        self.assertEqual(report["new_tid"], report["tid"])
        self.assertTrue((Path(nodekb) / "doc" / "README.md").exists())

    def test_rename_dry_run(self):
        tmp = make_lib({"01.md": "<node name=\"a\">[[node=\"doc:02\"]]</node>\n", "02.md": "# 二\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        report = rename_mod.rename_file_node(nodekb, parse(tmp), "doc:02", "03-x", dry_run=True)
        self.assertFalse(report["renamed"])
        self.assertEqual(len(report["rewritten"]), 1)
        self.assertTrue((Path(nodekb) / "doc" / "02.md").exists())  # 未动文件


class TestDiag(unittest.TestCase):
    def test_diag_legacy_warnings(self):
        # 旧语法迁移提示：实为宏 → [[tscl=]]；实为节点 → [[node=]]
        tmp = make_lib({"01.md": "<tscl id=\"v\">V</tscl>\n\n<node name=\"a\">[[v]] 与 [[b]]</node>\n",
                        "02.md": "<node name=\"b\">B</node>\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 0)  # 旧语法只是 warning
        report = json.loads(out)
        warns = "\n".join(report["warnings"])
        self.assertIn("旧语法（实为宏）", warns)
        self.assertIn("旧语法:", warns)
        self.assertIn('[[tscl="v"]]', warns)

    def test_diag_positional_ref_downgraded(self):
        # 1.1 起 node 引用只是链接 → 位置型引用降为 warning
        tmp = make_lib({"01.md": "## 3.1\n\n见 [[node=\"doc:01:3.1\"]]。\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 0)
        self.assertIn("位置型 TID 链接", out)
        out, code = commands.cmd_diag(nodes, strict=True)
        self.assertEqual(code, 2)

    def test_diag_dup_def_and_namespace(self):
        tmp = make_lib({"01.md": "<tscl id=\"v\">1</tscl>\n", "02.md": "<tscl id=\"v\">2</tscl>\n"})
        out, code = commands.cmd_diag(parse(tmp))
        self.assertEqual(code, 2)
        self.assertIn("重复定义", out)
        # 定义与节点 TID 撞名
        tmp2 = make_lib({"01.md": "<node name=\"fact:a\">A</node>\n",
                         "02.md": "<tscl id=\"fact:a\">撞名</tscl>\n"})
        out, code = commands.cmd_diag(parse(tmp2))
        self.assertEqual(code, 2)
        self.assertIn("命名空间冲突", out)

    def test_diag_unreferenced_def_and_dangling_tscl(self):
        tmp = make_lib({"01.md": "<tscl id=\"v\">V</tscl>\n\n<node name=\"a\">用 [[tscl=\"nosuch\"]]</node>\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 2)
        self.assertIn("悬空 tscl 引用", out)
        self.assertIn("未被引用的定义", out)

    def test_diag_advice_in_report(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertIn('"advice"', out)
        self.assertIn("missing-entry", out)  # 库根没有 index/entry.md
        self.assertIn('"def_count"', out)

    def test_diag_tidref_prose(self):
        tmp = make_lib({"01.md": "# A\n\n参见 doc:01x:1.1 的说明。\n"})
        nodes = parse(tmp)
        out, _ = commands.cmd_diag(nodes)
        self.assertIn("不可解析的 TID 文本", out)

    def test_diag_ignore_warnings_group(self):
        # 1.5.17：warnings 组按整条文案豁免
        tmp = make_lib({"01.md": "<node name=\"a\">[[b]]</node>\n", "02.md": "<node name=\"b\">B</node>\n"})
        Path(tmp, ".nodekb", "diag_ignore.json").write_text(
            json.dumps({"warnings": ["旧语法"]}, ensure_ascii=False), encoding="utf-8")
        nodes = parse(tmp)
        out, _code = commands.cmd_diag(nodes)
        self.assertNotIn("旧语法", out)

    def test_diag_ignore_advice_group(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodes = parse(tmp)
        Path(tmp, ".nodekb", "diag_ignore.json").write_text(
            json.dumps({"advice": [{"code": "missing-entry"}]}, ensure_ascii=False), encoding="utf-8")
        out, _code = commands.cmd_diag(nodes)
        self.assertNotIn("missing-entry", out)

    def test_diag_duplicate_blocks(self):
        blk = "这是完全相同的长文本块用于漂移检测，必须超过四十个字符才会被记录并上报，请勿删改。"
        tmp = make_lib({"01.md": "## 1\n\n" + blk + "\n", "02.md": "## 2\n\n" + blk + "\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 0)
        self.assertIn("内容重复", out)
        out, code = commands.cmd_diag(nodes, strict=True)
        self.assertEqual(code, 2)

    def test_diag_ignores_shared_boilerplate(self):
        nav = "> 上级索引：[README.md](../README.md) ｜ 简介原文：[intro.md](intro.md)"
        params = "- KSampler: sampler=['36', 0] scheduler=sgm_uniform steps=50 cfg=6.0"
        tmp = make_lib({
            "01.md": "## 1\n\n" + nav + "\n\n" + params + "\n\n真正的正文第一段，足够长以便对比。\n",
            "02.md": "## 2\n\n" + nav + "\n\n" + params + "\n\n另一段正文。\n",
        })
        out, code = commands.cmd_diag(parse(tmp))
        self.assertEqual(code, 0)
        self.assertNotIn("内容重复", out)
        self.assertIn('"status": "ok"', out)

    def test_diag_ignore_file(self):
        blk = "这段文字在两个节点里都一样，但属于有意复制的共用说明，需要本地豁免才不报警，长度够四十字符。"
        tmp = make_lib({"01.md": "## 1\n\n" + blk + "\n", "02.md": "## 2\n\n" + blk + "\n"})
        Path(tmp, ".nodekb", "diag_ignore.json").write_text(
            json.dumps({"blocks": ["属于有意复制的共用说明"]}, ensure_ascii=False), encoding="utf-8")
        out, code = commands.cmd_diag(parse(tmp), strict=True)
        self.assertEqual(code, 0)
        self.assertNotIn("内容重复", out)

    def test_duplicate_degrade_with_problems(self):
        tmp = make_lib({"01.md": "<node name=\"x\">1</node>\n", "02.md": "<node name=\"x\">2</node>\n"})
        probs = []
        nodes = commands.load_library(lib=str(tmp), problems=probs)
        self.assertEqual(nodes["x"]["content"], "1")  # 首见者生效
        self.assertTrue(any("重复 TID: x" in p for p in probs))
        out, code = commands.cmd_diag(nodes, probs)
        self.assertEqual(code, 2)
        self.assertIn("重复 TID: x", out)

    def test_cycle_error_has_source(self):
        tmp = make_lib({"a.md": "<tscl id=\"x\">见 [[tscl=\"y\"]]</tscl>\n",
                        "b.md": "<tscl id=\"y\">见 [[tscl=\"x\"]]</tscl>\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 2)
        self.assertIn("循环引用", out)

    def test_ambiguous_prefix_lists_candidates(self):
        def n(tid):
            return {"tid": tid, "title": tid, "type": "doc", "parent_tid": "root",
                    "sort": 0.0, "content": "", "source": "x.md#L1"}
        nodes = {t: n(t) for t in ("root", "a:1", "a:2", "b:1")}
        text, code = commands.cmd_read(nodes, "a", maxlen=0)  # 前缀同时命中 a:1 / a:2
        self.assertEqual(code, 2)
        self.assertIn("候选", text)
        self.assertIn("a:1", text)
        self.assertIn("a:2", text)

    def test_resolve_fuzzy_unique(self):
        tmp = make_lib({"01.md": "<node name=\"fact:modid\">1</node>\n"})
        nodes = parse(tmp)
        text, code = commands.cmd_read(nodes, "fact:mod", node=True, maxlen=0)
        self.assertEqual(code, 0)
        self.assertEqual(text, "1")  # 唯一模糊命中直接解析

    def test_prefix_fallback_hits_container(self):
        # 1.4.2 前缀兜底：doc:01 唯一命中文件节点 doc:01-xx
        tmp = make_lib({"01-概述.md": "# 概述\n\n正文\n"})
        nodes = parse(tmp)
        text, code = commands.cmd_read(nodes, "doc:01", maxlen=0)
        self.assertEqual(code, 0)
        self.assertIn("# 概述", text)

    def test_diag_intra_node_dup_lines(self):
        ln = "这条命令行内容足够长，超过四十个字符，用于测试节点内部重复行的漂移检测必须达标。"
        tmp = make_lib({"01.md": "## 1\n\n" + ln + "\n" + ln + "\n"})
        nodes = parse(tmp)
        out, code = commands.cmd_diag(nodes)
        self.assertEqual(code, 0)
        self.assertIn("节点内重复行", out)
        out, code = commands.cmd_diag(nodes, strict=True)
        self.assertEqual(code, 2)
        self.assertIn("节点内重复行", out)

    def test_parse_skips_dot_dirs(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = Path(tmp) / ".nodekb"
        (nodekb / ".git").mkdir()
        (nodekb / ".git" / "x.md").write_text("# 不该出现\n", encoding="utf-8")
        nodes = parse(tmp)
        self.assertNotIn("git", nodes)
        self.assertNotIn("git:x", nodes)

    def test_rules_json_checks(self):
        tmp = make_lib({"01.md": "# A\n\n[[node=\"doc:01\"]]自引\n", "02.md": "# B\n"})
        Path(tmp, ".nodekb", "rules.json").write_text(
            json.dumps({"refStyle": {"default": "plain"}}), encoding="utf-8")
        out, _code = commands.cmd_diag(parse(tmp))
        self.assertIn("rules.json", out)
        self.assertIn("纯文本引用", out)

    def test_read_maxlen_truncates(self):
        # 1.5.9：超 maxlen 不再报错，改截断 + 续读坐标
        body = "\n\n".join(f"## 1.{i}\n\n{'正文' * 30}" for i in range(1, 41))
        tmp = make_lib({"01.md": "# 大\n\n" + body + "\n"})
        nodes = parse(tmp)
        text, code = commands.cmd_read(nodes, "doc:01", maxlen=1000)
        self.assertEqual(code, 0)
        self.assertIn("继续用 offset=", text)
        text, code = commands.cmd_read(nodes, "doc:01", maxlen=0)
        self.assertEqual(code, 0)
        self.assertIn("## 1.1", text)


class TestVcs(unittest.TestCase):
    """版本控制：.nodekb 内嵌 git + 自动快照 + 护栏。"""

    @unittest.skipUnless(shutil.which("git"), "git 不可用")
    def test_autosnap_commits_change(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        vcs.init(nodekb)
        (Path(tmp) / ".nodekb" / "doc" / "01.md").write_text("# A\n\n## 2\n\n新增。\n", encoding="utf-8")
        nodes = commands.load_library(lib=str(tmp))  # 触发自动快照
        self.assertIn("doc:01:2", nodes)
        st = vcs.status(nodekb)
        self.assertTrue(st["repo"])
        self.assertFalse(st["dirty"])  # 已自动提交
        self.assertIn("autosnap", st["last_commit"])

    @unittest.skipUnless(shutil.which("git"), "git 不可用")
    def test_autosnap_guard_non_nodekb(self):
        # 护栏：目录不叫 .nodekb 时不自动提交（防止把项目仓库当知识库）
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(tmp, ignore_errors=True))
        (tmp / "kb").mkdir()
        subprocess = None
        import subprocess as sp
        sp.run(["git", "-C", str(tmp / "kb"), "init", "-q"], check=True)
        (tmp / "kb" / "a.md").write_text("x", encoding="utf-8")
        self.assertIsNone(vcs.maybe_autosnap(str(tmp / "kb")))
        msg = vcs.init(str(tmp / "kb"))
        self.assertIn("拒绝", msg)

    def test_vcs_status_and_commit(self):
        tmp = make_lib({"01.md": "# A\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        vcs.init(nodekb)
        text, code = commands.cmd_vcs(None, str(tmp), "status")
        self.assertEqual(code, 0)
        self.assertIn("last_commit", text)
        text, code = commands.cmd_vcs(None, str(tmp), "commit", msg="手动提交")
        self.assertEqual(code, 0)
        self.assertIn("无变更", text)


class TestHide(unittest.TestCase):
    def test_file_archive_and_restore(self):
        tmp = make_lib({"a.md": "# A\n", "b.md": "# B\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "doc:a", True)
        self.assertTrue(res["hidden"])
        self.assertEqual(res["kind"], "file")
        self.assertIn("moved", res)
        hd = Path(nodekb) / "doc" / ".hidden"
        self.assertTrue((hd / "a.md").exists())
        self.assertFalse((Path(nodekb) / "doc" / "a.md").exists())
        self.assertTrue(parse(tmp)["doc:a"]["hidden_self"])
        res2 = hide_mod.set_hidden(nodekb, parse(tmp), "doc:a", False)
        self.assertFalse(res2["hidden"])
        self.assertTrue((Path(nodekb) / "doc" / "a.md").exists())
        self.assertFalse((hd / "a.md").exists())

    def test_section_archive_restore_anchor(self):
        tmp = make_lib({"01.md": "# F\n\n## 1.1 甲\n\n正文甲。\n\n## 1.2 乙\n\n正文乙。\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1.1", True)
        self.assertEqual(res["tid"], "doc:01:1.1")  # 编号标题 TID 不漂移
        self.assertTrue(res["created"])
        # 原文搬走、归档落 .hidden/ 显式节点容器
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertNotIn("正文甲", text)
        doc = next((Path(nodekb) / "doc" / ".hidden").glob("*.md")).read_text(encoding="utf-8")
        self.assertIn('<node name="doc:01:1.1"', doc)
        self.assertIn('hidden="true"', doc)
        self.assertIn("正文甲", doc)
        idx = json.loads((Path(nodekb) / "doc" / ".hidden" / ".archive.json").read_text(encoding="utf-8"))
        entry = idx["entries"]["doc:01:1.1"]
        self.assertEqual(entry["file"], "doc/01.md")
        self.assertEqual(entry["kind"], "section")
        self.assertIsNone(entry["after"])
        self.assertEqual(entry["before"]["kind"], "section")
        # 归档段默认不进目录，include_hidden 才出现
        nodes_h = parse(tmp)
        self.assertTrue(nodes_h["doc:01:1.1"]["hidden"])
        self.assertNotIn("甲", "\n".join(render.toc_lines(nodes_h, "doc:01")))
        self.assertIn("甲", "\n".join(render.toc_lines(nodes_h, "doc:01", include_hidden=True)))
        # 恢复：按锚点插回「1.2 乙」前面
        res2 = hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1.1", False)
        self.assertFalse(res2["hidden"])
        text2 = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertLess(text2.index("正文甲"), text2.index("正文乙"))
        self.assertFalse((Path(nodekb) / "doc" / ".hidden" / ".archive.json").exists())

    def test_unnumbered_section_renamed_and_reparented(self):
        tmp = make_lib({"01.md": "# F\n\n## 走你\n\n正文一。\n\n<node name=\"kid\" parent=\"doc:01:1\">子内容</node>\n\n## 落定\n\n正文二。\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1", True)
        # 段标题没编号 → 位置序号会与后移的段撞 TID，改用 :archived-1
        self.assertEqual(res["tid"], "doc:01:archived-1")
        self.assertEqual(res["renamed"]["from"], "doc:01:1")
        doc = next((Path(nodekb) / "doc" / ".hidden").glob("*.md")).read_text(encoding="utf-8")
        self.assertIn('parent="doc:01:archived-1"', doc)  # 子节点跟着改挂
        # 恢复后 parent 改回新的稳定 TID
        hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:archived-1", False)
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("正文一", text)
        self.assertIn('parent="doc:01:1"', text)

    def test_explicit_node_span_with_children(self):
        tmp = make_lib({"01.md": "# F\n\n<node name=\"a\">甲\n<node name=\"b\" parent=\"a\">乙</node>\n尾行\n</node>\n\n<node name=\"c\">丙</node>\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "a", True)
        self.assertEqual(res["tid"], "a")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertNotIn("尾行", text)  # 带子节点整支搬走（含配对 </node>）
        self.assertIn("丙", text)
        doc = next((Path(nodekb) / "doc" / ".hidden").glob("*.md")).read_text(encoding="utf-8")
        self.assertIn("乙", doc)
        # 恢复插回「c」前面
        hide_mod.set_hidden(nodekb, parse(tmp), "a", False)
        text2 = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertLess(text2.index("尾行"), text2.index("丙"))

    def test_unhide_handwritten_markers(self):
        tmp = make_lib({"01.md": "# F\n\n## 隐藏段 {hidden}\n\n秘密。\n\n<node name=\"n\" hidden=\"true\">藏</node>\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        nodes = parse(tmp)
        sec = next(n for n in nodes.values() if n["kind"] == "section" and n["hidden_self"])
        res = hide_mod.set_hidden(nodekb, nodes, sec["tid"], False)
        self.assertEqual(res["kind"], "section")
        nodes2 = parse(tmp)
        res2 = hide_mod.set_hidden(nodekb, nodes2, "n", False)
        self.assertEqual(res2["kind"], "node")
        text = (Path(nodekb) / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertNotIn("{hidden}", text)
        self.assertNotIn("hidden=", text)
        self.assertIn("秘密。", text)
        self.assertIn("藏", text)
        self.assertFalse((Path(nodekb) / "doc" / ".hidden").exists())  # 手写标记不动文件

    def test_oversize_single_piece(self):
        tmp = make_lib({"01.md": "# F\n\n## 1 大\n\n" + "长正文。" * 40 + "\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        (Path(nodekb) / "rules.json").write_text(
            json.dumps({"limits": {"bytes": {"doc": 100}}}), encoding="utf-8")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1", True)
        self.assertIsNotNone(res["oversize"])  # 单条超上限仍归档、回执带 oversize
        self.assertEqual(res["oversize"]["limit"], 100)
        self.assertGreater(res["oversize"]["bytes"], 100)

    def test_error_messages(self):
        tmp = make_lib({"01.md": "# F\n\n## 1 甲\n\n正文。\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        with self.assertRaisesRegex(ValueError, "target 必填"):
            hide_mod.set_hidden(nodekb, parse(tmp), "", True)
        with self.assertRaisesRegex(ValueError, "不在 .hidden/ 里"):
            hide_mod.set_hidden(nodekb, parse(tmp), "doc:01", False)  # 文件节点
        with self.assertRaisesRegex(ValueError, "本来就不是隐藏节点"):
            hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1", False)  # 段节点
        with self.assertRaisesRegex(ValueError, "库里没有节点"):
            hide_mod.set_hidden(nodekb, parse(tmp), "doc:zzz", True)

    def test_search_include_hidden_and_write_guard(self):
        tmp = make_lib({"01.md": "# F\n\n## 1 甲\n\n正文甲。\n"})
        nodekb = str(Path(tmp) / ".nodekb")
        hide_mod.set_hidden(nodekb, parse(tmp), "doc:01:1", True)
        nodes = parse(tmp)
        text, _c = commands.cmd_search(nodes, "正文甲", as_json=True)
        self.assertNotIn("正文甲", text)  # 默认不搜归档
        text2, _c = commands.cmd_search(nodes, "正文甲", as_json=True, include_hidden=True)
        self.assertIn("正文甲", text2)
        # 归档节点默认拒写
        with self.assertRaises(ValueError):
            write_mod.write_into(nodekb, nodes, "doc:01:1", "改", "node")
        res = write_mod.write_into(nodekb, parse(tmp), "doc:01:1", "改", "node", allow_hidden=True)
        self.assertEqual(res["tid"], "doc:01:1")


class TestHideFolder(unittest.TestCase):
    """目录级归档：整个子目录搬进 .hidden/<目录名>/，TID 与引用都不变。"""

    def _lib(self) -> str:
        tmp = Path(tempfile.mkdtemp())
        h = tmp / ".nodekb" / "handover"
        (h / "sub" / ".hidden").mkdir(parents=True)
        (h / "sub" / "plans" / "2025").mkdir(parents=True)
        (h / "README.md").write_text("# 交接\n\n导航。\n", encoding="utf-8")
        (h / "sub" / "00-main.md").write_text("# 主\n\n甲。\n", encoding="utf-8")
        (h / "sub" / ".hidden" / "old.md").write_text("# 旧\n\n乙。\n", encoding="utf-8")
        (h / "sub" / "plans" / "2025" / "x.md").write_text("# X\n\n丙。\n", encoding="utf-8")
        return str(tmp)

    def test_archive_keeps_tids_and_restores(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        before = set(parse(tmp))
        self.assertIn("handover:sub:old", before)  # 目录里自带的文件级归档
        res = hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub", True)
        self.assertEqual(res["kind"], "folder")
        self.assertTrue(res["hidden"])
        self.assertTrue((Path(nodekb) / "handover" / ".hidden" / "sub" / "00-main.md").exists())
        nodes = parse(tmp)
        self.assertEqual(set(nodes), before)  # TID 一个不少
        for tid in ("handover:sub", "handover:sub:00-main", "handover:sub:old",
                    "handover:sub:plans", "handover:sub:plans:2025", "handover:sub:plans:2025:x"):
            self.assertTrue(nodes[tid]["hidden_self"], tid)
            self.assertTrue(nodes[tid]["hidden"], tid)
        para = mdlib.parse_library(nodekb, [])
        self.assertEqual(sum(1 for n in para.values() if n.get("hidden")), 6)
        toc = "\n".join(render.toc_lines(para, "handover"))
        self.assertNotIn("sub", toc)
        toc_h = "\n".join(render.toc_lines(para, "handover", include_hidden=True))
        self.assertIn("handover:sub", toc_h)
        res2 = hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub", False)
        self.assertFalse(res2["hidden"])
        self.assertTrue((Path(nodekb) / "handover" / "sub" / "00-main.md").exists())
        self.assertTrue((Path(nodekb) / "handover" / "sub" / ".hidden" / "old.md").exists())  # 内部归档原样
        nodes2 = parse(tmp)
        self.assertEqual(sum(1 for n in nodes2.values() if n.get("hidden")), 1)

    def test_path_target_and_inner_restore_rejected(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "handover/sub", True)  # 路径也能定位文件夹
        self.assertEqual(res["kind"], "folder")
        with self.assertRaisesRegex(ValueError, "在归档目录内部"):
            hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans", False)
        with self.assertRaisesRegex(ValueError, "已经属于归档内容"):
            hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans", True)

    def test_nested_folder_archive(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        res = hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans:2025", True)
        self.assertTrue(res["hidden"])
        self.assertTrue((Path(nodekb) / "handover" / "sub" / "plans" / ".hidden" / "2025" / "x.md").exists())
        nodes = parse(tmp)
        self.assertIn("handover:sub:plans:2025:x", nodes)
        self.assertTrue(nodes["handover:sub:plans:2025"]["hidden_self"])
        self.assertFalse(nodes["handover:sub"]["hidden"])
        hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans:2025", False)
        self.assertTrue((Path(nodekb) / "handover" / "sub" / "plans" / "2025" / "x.md").exists())

    def test_restore_by_original_path(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub", True)
        res = hide_mod.set_hidden(nodekb, parse(tmp), "handover/sub", False)  # 直觉路径也能恢复
        self.assertEqual(res["kind"], "folder")
        self.assertFalse(res["hidden"])
        self.assertTrue((Path(nodekb) / "handover" / "sub" / "00-main.md").exists())

    def test_nested_hidden_restore_rejected(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans:2025", True)
        hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans", True)  # 外层再归档，内层被套两层
        self.assertTrue(
            (Path(nodekb) / "handover" / "sub" / ".hidden" / "plans" / ".hidden" / "2025" / "x.md").exists()
        )
        with self.assertRaisesRegex(ValueError, "在归档目录内部"):
            hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub:plans:2025", False)

    def test_same_name_collision_rejected(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        # 归档目录里已经有同名的非 md 条目（解析器不认，但搬过去会撞名）
        hd = Path(nodekb) / "handover" / ".hidden"
        hd.mkdir(parents=True)
        (hd / "sub").write_text("x", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "同名目录"):
            hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub", True)

    def test_write_into_archive_needs_allow_hidden(self):
        tmp = self._lib()
        nodekb = str(Path(tmp) / ".nodekb")
        hide_mod.set_hidden(nodekb, parse(tmp), "handover:sub", True)
        with self.assertRaisesRegex(ValueError, "allow_hidden"):
            write_mod.write_into(nodekb, parse(tmp), "handover/.hidden/sub/00-main.md", "补一句。", "append")
        res = write_mod.write_into(nodekb, parse(tmp), "handover/.hidden/sub/00-main.md", "补一句。", "append",
                                   allow_hidden=True)
        self.assertEqual(res["mode"], "append")


class TestHideTool(unittest.TestCase):
    def test_kb_hide_mutual_exclusion(self):
        tmp = make_lib({"01.md": "# F\n"})
        r = mcp_server._call_tool({"name": "kb_hide", "arguments": {"target": "doc:01", "unhide": "doc:01", "kb": tmp}})
        self.assertTrue(r.get("isError"))
        self.assertIn("只能给一个", r["content"][0]["text"])
        r2 = mcp_server._call_tool({"name": "kb_hide", "arguments": {"kb": tmp}})
        self.assertTrue(r2.get("isError"))
        self.assertIn("没有参数", r2["content"][0]["text"])

    def test_kb_hide_receipt_and_read_hidden(self):
        tmp = make_lib({"01.md": "# F\n\n## 1 甲\n\n正文甲。\n\n## 2 乙\n\n正文乙。\n"})
        r = mcp_server._call_kb_hide({"target": "doc:01:1", "kb": tmp, "format": "json"})
        self.assertFalse(r.get("isError"))
        body = json.loads(r["content"][0]["text"])
        self.assertTrue(body["hidden"])
        self.assertEqual(body["tid"], "doc:01:1")
        r2 = mcp_server._call_kb_hide({"target": "doc:01:2", "kb": tmp})
        self.assertIn("已归档", r2["content"][0]["text"])
        self.assertIn("库状态", r2["content"][0]["text"])
        # 读/检索入口与 CLI 一致：默认不含归档节点，include_hidden 才出现
        t1 = mcp_server._call_tool({"name": "kb_read", "arguments": {"target": "doc:01", "mode": "toc", "kb": tmp}})
        self.assertNotIn("甲", t1["content"][0]["text"])
        t2 = mcp_server._call_tool({"name": "kb_read", "arguments": {"target": "doc:01", "mode": "toc", "kb": tmp, "include_hidden": True}})
        self.assertIn("甲", t2["content"][0]["text"])
        s1 = mcp_server._call_tool({"name": "kb_search", "arguments": {"query": "正文甲", "kb": tmp}})
        self.assertIn("无匹配", s1["content"][0]["text"])
        s2 = mcp_server._call_tool({"name": "kb_search", "arguments": {"query": "正文甲", "kb": tmp, "include_hidden": True}})
        self.assertIn("正文甲", s2["content"][0]["text"])


class TestRenameBatch(unittest.TestCase):
    def test_plan_formats(self):
        import tempfile as _tf
        d = Path(_tf.mkdtemp())
        self.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
        p1 = d / "p1.json"
        p1.write_text(json.dumps([{"target": "doc:a", "new_name": "b"}]), encoding="utf-8")
        self.assertEqual(kb_main._read_rename_plan(str(p1)),
                         [{"target": "doc:a", "new_name": "b"}])
        p2 = d / "p2.json"
        p2.write_text(json.dumps({"renames": [["doc/a.md", "b"]]}), encoding="utf-8")
        self.assertEqual(kb_main._read_rename_plan(str(p2)),
                         [{"target": "doc/a.md", "new_name": "b"}])
        p3 = d / "p3.json"
        p3.write_text(json.dumps([{"target": "doc:a"}]), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "计划第 1 项缺"):
            kb_main._read_rename_plan(str(p3))
        p4 = d / "p4.json"
        p4.write_text("{}", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "计划文件必须是数组"):
            kb_main._read_rename_plan(str(p4))

    def test_batch_rename_json(self):
        import io
        from contextlib import redirect_stdout
        tmp = make_lib({"01.md": "<node name=\"a\">[[node=\"doc:02\"]]</node>\n",
                        "02.md": "# 二\n", "04.md": "# 四\n"})
        plan = Path(tmp) / "plan.json"
        plan.write_text(json.dumps([{"target": "doc:02", "new_name": "03-x"},
                                    {"target": "doc:04", "new_name": "05-y"}]), encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            code = kb_main.main(["rename", "--batch", str(plan), "--lib", str(tmp), "--json"])
        self.assertEqual(code, 0)
        data = json.loads(buf.getvalue())
        self.assertEqual(data["count"], 2)
        self.assertFalse(data["dry_run"])
        self.assertTrue(data["reports"][0]["renamed"])
        self.assertTrue((Path(tmp) / ".nodekb" / "doc" / "03-x.md").exists())
        text = (Path(tmp) / ".nodekb" / "doc" / "01.md").read_text(encoding="utf-8")
        self.assertIn("doc:03-x", text)  # 引用也改了

    def test_batch_stops_on_error(self):
        import io
        from contextlib import redirect_stdout, redirect_stderr
        tmp = make_lib({"01.md": "# 一\n", "02.md": "# 二\n"})
        plan = Path(tmp) / "plan.json"
        plan.write_text(json.dumps([{"target": "doc:01", "new_name": "03-x"},
                                    {"target": "doc:zzz", "new_name": "06-z"}]), encoding="utf-8")
        err = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(err):
            code = kb_main.main(["rename", "--batch", str(plan), "--lib", str(tmp)])
        self.assertEqual(code, 2)
        msg = err.getvalue()
        self.assertIn("执行到第 2 / 2 条失败", msg)
        self.assertIn("前 1 条已落盘", msg)
        self.assertIn("doc/01.md→doc/03-x.md", msg)
        # 第一条已落盘、第二条没动
        self.assertTrue((Path(tmp) / ".nodekb" / "doc" / "03-x.md").exists())
        self.assertFalse((Path(tmp) / ".nodekb" / "doc" / "06-z.md").exists())


if __name__ == "__main__":
    unittest.main()
