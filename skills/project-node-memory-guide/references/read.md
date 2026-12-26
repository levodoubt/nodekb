# 检索、定位与续读

## 从问题找到节点

```text
kb_search query="打包失败" profile=ranked scope=lessons
kb_read target=<ref> mode=auto
```

已知子树才传 scope，跨目录问题先全库搜。type 按节点类型筛选。默认不搜归档，查旧记录加 include_hidden=true。无结果时先检查库和过滤条件，再缩短关键词。

| profile | 排序 | 默认条数 / 片段字符数 |
| --- | --- | --- |
| ranked | 相关性排序，支持 scope 和库内搜索规则 | 3 / 100 |
| compact | 原排序，紧凑展示 | 3 / 100 |
| legacy（省略时） | 兼容旧输出 | 10 / 240 |

搜索的 offset 是跳过的结果数，按返回的 offset 翻页。ranked 和 compact 的文本结果显示实际命中的 ref。需要持久引用时用 format=json 查看 hits，positional 为真时，tid 指向稳定上级，直接读 tid 可能扩大范围。

## 用合适的视图

- 日常阅读显式传 mode=auto。默认预算 1200 字符，小分支可一次返回。大分支可能只给简介和一级目录，目录预算最多 800 字符。要读当前节点的完整正文用 mode=node。
- 只浏览结构用 mode=toc depth=1。根节点 target=.，depth=0 只看自身。
- 需要展开整支才用 mode=subtree（省略 mode 时的默认值）。默认上限 50000 字符，maxlen=0 解除字符上限。
- 核对元信息和原始标记用 mode=raw。改写整篇前另读磁盘源文件，节点视图可能只覆盖文件的一部分。
- 已知归档 TID 可直接读取。浏览归档分支时加 include_hidden=true。

## 行号与续读

搜索时用 lines=true 查看每个节点最多三条命中行。已知目标时用 kb_read 的 find 定位，整串无结果可能按词退让。要看上下文，去掉 find 再按正文行读取。

```text
kb_search query="超时" profile=ranked lines=true format=json
kb_read target=<ref> mode=node offset=35 limit=12
```

若命中显示 L64 [正文第40行]，上例从正文第 35 行开始。JSON 中 line 是源文件行号，contentLine 是节点正文行号。node 和 auto 的 offset 按正文行，subtree 按渲染行，均从 1 起。行号只对当前快照有效。

auto 返回 cursor 时仅追加或替换 cursor，保留原 target、mode、筛选与窗口参数。坐标失效时重新定位。其他模式按截断提示使用 offset。阅读诊断的 cursor 只能交回 kb_diag。
