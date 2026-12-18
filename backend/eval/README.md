# AI Chat 评测 (answer-quality eval)

> 跨藏**对齐质量**（alignment_pairs / mitra_alignments / text_relations 的精确率、校准与回归门）
> 是独立的一套，见 [`ALIGNMENT_EVAL.md`](ALIGNMENT_EVAL.md)。本文件只讲答案质量评测。

把"答案质量"从凭感觉变成可度量、可回归。两层评分：

| 层 | 是什么 | 需要什么 | 跑在哪 |
|----|--------|----------|--------|
| **确定性检索指标** | Recall@K / Hit@K / MRR / Precision@K，对照每题黄金来源，繁简折叠匹配经名（+可选卷号） | 只需语料库 DB（不需 LLM） | prod / cron，可做回归门 |
| **确定性引用忠实度** | 「每一句都能点回原典」的可度量版：重放线上引用守卫 + 引文核验 + 可信状态管线，算 `citation_grounding_rate` / `verified_rate_of_cited` + 可信状态分布 | DB + LLM key（需生成回答） | prod / cron，可做回归门 |
| **生产答案回放** | 线上已服务答案的真实忠实度：serve 时诊断（原始答案真值）+ 回放补测卷号准确率与覆盖缺口 | 只需业务 DB（**不需 LLM**） | prod，按月或改动前后 |
| **LLM-as-judge** | 检索相关性 / 引用准确性 / 回答完整性 / 无编造（语义打分） | DB + LLM key | prod / 人工 |
| **指标逻辑单测** | `retrieval_metrics.py` / `faithfulness.py` 的纯函数单测 | 无（纯逻辑） | **CI 自动跑**（`tests/test_retrieval_metrics.py` / `tests/test_faithfulness.py`） |

> 全量 eval 需要 678K 向量的语料库 DB，**无法在 GitHub CI 里跑**。所以：度量工具本身的逻辑由 CI 单测护住；全量 eval + 回归门跑在能连到 prod DB 的地方（cron 最合适）。

## 运行

```bash
cd backend

# 只测检索（不烧 LLM token）——确定性指标只需 DB
python -m eval.run_eval --no-llm

# 全量（含 LLM judge）
python -m eval.run_eval --tag nightly

# 子集 / 单类
python -m eval.run_eval --category source_lookup --limit 5
```

报告写到 `eval/reports/eval-<时间戳>-<tag>.md`（+ 同名 `.json` 原始结果，含每题 `retrieval_metrics`）。

## 回归门（用在 cron）

门逻辑版本化在 **`eval/run_regression.sh`**（别再把它只写在 VPS crontab 里——
改 `run_eval` 的 flag/签名时，review 里就能看到这个依赖）。它对照基线、检索指标
跌超过容差就**非零退出**：

```bash
# 在 backend 容器内（cwd /app），对照 eval/reports/baseline.json：
eval/run_regression.sh
# 自定义基线 / 绝对下限 / 容差：
BASELINE=eval/reports/baseline-v2.json MIN_RECALL5=0.30 TOLERANCE=0.03 eval/run_regression.sh
```

prod cron 调用方式（薄包装，Telegram 凭据留在 VPS 不进 repo）：

```bash
cd /home/admin/fojin && docker compose exec -T backend eval/run_regression.sh \
  || curl -s "https://api.telegram.org/bot${TG_TOKEN}/sendMessage" --data-urlencode chat_id="${TG_CHAT}" \
       --data-urlencode text="FoJin 答案质量回归门告警"
```

> 全量 eval 需要 678K 向量的语料库 DB，**CI 跑不了**；门只在能连 prod DB 处跑，
> 而门用到的**指标逻辑**由 CI 单测护住（`test_retrieval_metrics.py` / `test_rag_rerank_merge.py`）。
> 有意提升质量后，用 `python -m eval.run_eval --no-llm --tag baseline` 重新生成基线并存为新 `BASELINE`。

## 引用忠实度门（`citation_grounding_rate` / `verified_rate_of_cited`）

fojin 的品牌承诺是「每一句都能点回原典」。这层把它从口号变成一个**确定性、可回归**的数字：
对每道生成回答，重放**线上完全相同**的信任管线 —— `enforce_citation_whitelist`（剥掉检索不到的
`【《经名》第N卷】`）→ `verify_quoted_content`（标出不是检索片段子串的引文）→ `build_trust_status`
（收敛成用户在消息上看到的 `ChatTrustState`）—— 然后聚合成：

- **`citation_grounding_rate`**：全部引用中，经守卫核验未被改写的比例（按引用数加权，非按题平均）。
- **`verified_rate_of_cited`**：**有引用**的回答里，完全核验的比例。分母是有引用的回答；**引用了来源却一个字都不引原文的回答记 0，不记 1** —— 它什么都没核验。
- **`verbatim_quote_rate`**：**真的引用了原文**的回答里，每条引文都逐字对上的比例 —— 「模型把原典放进引号里时，有多少次是逐字的」。
- 可信状态分布（已核验 / 引用被纠正 / 引文未核实 / 有来源未引用 / 无来源）。

后两个指标**分母不同、独立移动**，必须一起看。只看 `verified_rate_of_cited` 会奖励模型**少引用原典**（不引用 → 无引文可失败）；只看 `verbatim_quote_rate` 会忽略「压根不引用」这一整类失败。

> **注意分母只覆盖到哪里。** `verify_quoted_content` 目前在答案不含 `【《…》】` 标记时**整条跳过核验**
> （见其首行早退）。生产实测 544 条答案中 237 条（43.6%）无此标记 → 上述所有比率都只统计了另外
> 56%。修好之前，别把这些数字当成"全部答案"的质量。

在**原始模型输出**（守卫处理前）上度量：数字变差 = 底层模型 grounding 退化的**早期信号**，线上守卫随后在服务时补救此处计到的问题。

```bash
# 需要生成回答（不能 --no-llm）。⚠️ 必须 --temperature 0：
# 默认 0.7 下 n=1 的前后对比，~10 个百分点的摆动约等于 2 个标准误，是噪声不是信号。
python -m eval.run_eval --tag nightly --temperature 0

# 作为门：低于下限即非零退出（仅 LLM-on 运行有意义）
python -m eval.run_eval --temperature 0 --min-citation-grounding 0.95 --min-verified-rate 0.40 --tag gate
```

### 当前基线（2026-07-09，90 题，`--temperature 0`）

| 指标 | 值 | 分母 |
|------|-----|------|
| `citation_grounding_rate` | 97.8% | 314 条引用 |
| `verified_rate_of_cited` | 48.4% | 62 条有引用回答 |
| `verbatim_quote_rate` | **56.6%** | 53 条含可核验引文的回答 |

原始 JSON：`eval/reports/eval-20260709-045853-baseline-temp0.json`（宿主机 `backend/eval/reports/`，bind mount 进容器）。
把它传给 `--baseline` 才能比较忠实度；`baseline.json` 是 `--no-llm` 检索基线，**不含 faithfulness 行**，只能门检索指标。

同一套指标在 537 条**真实生产答案**上回放得到 `verbatim_quote_rate = 38.1%` —— **题库比生产宽容约 20 个百分点**，不要拿 eval 数字代表线上质量。

> 报告写入 `eval/reports/`。容器以 `app(999)` 运行而该目录属主是 `admin(1000)`，若权限不对，
> run_eval 会退到 **ephemeral 的 `/tmp`**（重启即丢）并打印警告。修复：
> `chgrp 999 backend/eval/reports && chmod g+w backend/eval/reports`

> 现有 `run_regression.sh` 用 `--no-llm`（只测检索、省 token），**不含**忠实度门。忠实度需要生成回答，
> 建议单独排一个**低频 LLM-on** 的 cron 跑上面的门（成本更高），与高频的 `--no-llm` 检索门分开。
> 对照 `--baseline` 时，若基线与本次**都**生成了回答，忠实度回归也会一并检查。

## 黄金来源 schema（`test_set.json`）

每题可选两种标注，`gold_sources` 优先：

```jsonc
{
  "reference_sources": ["般若波罗蜜多心经"],          // title 级，卷号=任意（LLM judge 也读它）
  "gold_sources": [                                  // 确定性 juan 级，更精确
    {"title": "般若波罗蜜多心经", "juan": 1, "relevance": 3}
  ]
}
```

- 匹配规则：经名经 NFKC + 繁→简 + 去标点 折叠后**相等**（不做包含/别名）；`juan` 为 `null`/缺省时只比经名。
- **加 juan 级黄金前务必核对真实卷数**（多卷经典别猜卷号，留 title 级即可），否则会把回归门搞坏。当前只对单卷经典（心经/金刚经/阿弥陀经/坛经）标了 juan。
- `out_of_scope` 等无黄金来源的题：检索指标记为 `None`，自动从均值里排除。

> ⚠️ **建立首个 baseline 前必须在 prod 核对经名能匹配上**：黄金经名是简体，要和 prod `buddhist_texts.title_zh`（CBETA 繁体规范名）折叠后**精确相等**才算命中。先跑
> `python -m eval.run_eval --no-llm --category source_lookup`，确认有 `gold_sources` 的题 `retrieval_metrics.recall@5 > 0`（**不是 0**）。若为 0，多半是黄金经名与 DB 规范名用词不一致（如缺「佛說」前缀、译本不同），改对再把该次结果存为 baseline——否则会把"标题对不上"的隐性 0 命中固化成基准，回归门形同虚设。

### 等价来源（`relevance: 1`）补录规则（v1.4 起）

v1.3 的宽松 miss 里，相当一部分是检索找到了站得住的出处、只是 gold 没收（如慧能生平→《指月錄》、
四念处→《雜阿含經》）。v1.4 读了召回段落的**正文**后补录 43 条，全部 relevance=1，规则如下：

- **补**：① 经、律、论本典中直接讲该主题的（印度论师的释论收在论藏，算「论」，如《大智度論》《攝大乘論釋》）；
  ② 专门论著（独立成书，不是随文作注，如《法界次第初門》《北山錄》）；
  ③ 史实题的僧传、灯录、编年史（如《五燈會元》《佛祖統紀》）。
- **不补**：汉地的随文注疏（疏、鈔、記、註、解、玄贊、科註……），即使那一段讲得很对；冷僻晚出的汇编也不补。
  注疏偏置是检索器的已知病（正藏先验 `ENABLE_CANONICAL_PRIOR` 就是治它的），把注疏收成等价来源，
  宽松指标就既看不见病、也看不见疗效。
- **判法**：必须读召回段落的正文，不能只看经名。
- **只加 relevance=1**：v1.4 的严格口径与 v1.3 逐题相同，严格数字可以跨版本直接对照。

> ⚠️ **这把尺子偏向现状，评估检索改动时必须对称裁决。** 这 37 条是从「当前检索器漏判的题」里挖出来的：
> 在发现批次上它们必然命中（宽松 Hit@5 0.466→0.753 是补录构造出来的，不是检索变好了）。
> 更要紧的是，现状召回到的合法替代源有分，别的检索方案召回到的另一些合法来源却没分。
> 所以评估任何检索改动时，要把**实验臂新出现、又不在 gold 里的经名**按上面的规则裁决一遍，
> 合法的补进 gold 后两臂重算。只看宽松数字的升降，会系统性地偏袒现状。
>
> v1.4 本身就是这样做的两轮：第一轮从现状（正藏先验关）的 39 道宽松 miss 题里补了 37 条；
> 第二轮从正藏先验**开启**臂新冒出来的经名里，用同一规则补了 6 条（如结集题的《根本說一切有部毘奈耶雜事》）。
> 只做第一轮时，先验在宽松口径上显示为 −2.7pp；两轮补齐后才是公平的对照。

## 反馈闭环：让线上失败自动变成评测候选

`test_set.json` 是手工静态集，没有任何东西把线上真实失败喂回来——同一个错误可以一直回归而门测不到。`from_feedback.py` 把两个已入库的失败信号

1. 用户点踩（`chat_messages.feedback == 'down'`），
2. 后台答案质量队列里被判 `bad` 的（`answer_reviews.verdict == 'bad'`，带 `failure_category`）

配上产生该回答的用户问题（复用 `answer_quality._attach_questions` 的同事务同 `created_at` 配对逻辑），产出**候选**：

```bash
# 需要 prod 语料库 DB（chat_messages / answer_reviews 在那里）
python -m eval.from_feedback --window-days 90 --limit 200
# → eval/reports/feedback-candidates-<时间戳>.json
```

**为什么是候选而不是直接进 test_set**：黄金条目需要 `reference_sources` / `reference_answer_points`——即*正确*答案的出处，而一个坏答案按定义不含它。工具只负责浮出"值得加进去的问题"和"观察到的失败证据"，`curate` 块留空由人来填。填之前务必按上面 ⚠️ 的规则核对经名能和 `buddhist_texts.title_zh` 折叠匹配，否则回归门形同虚设。

> 建议做法：这一步跑在能连 prod DB 的地方（cron 或手动），产出的候选文件人工过一遍、补全 `curate`，再挑值得的并进 `test_set.json`。这样 90→200+ 的扩集是"由真实失败驱动"而非凭空想题。

## 真实提问评测集（`real_set.py`，2026-12-03 起）

手工题（`test_set.json`）全是单轮百科式问答；生产真实提问约 63% 是带上文的追问、19% 贴原文、18% 会话首问。
12-03 详细回答在手工题上逐字/卷号都过门，换真实提问才发现追问类原始逐字 98→91%。**改问答链路必须两套都跑。**

```bash
# 生产机一次性容器内（读者内容只落 /data/eval-real，700 权限；脚本只打印汇总）
python -u -m eval.real_set sample 120                 # 已存在则拒绝覆盖：换 REAL_SET_DIR / SAMPLE_SALT
PAIR_SET=/data/eval-real/cases.jsonl PAIR_EVAL_DIR=/data/eval-real PAIR_MODE=base \
  python -m eval.model_pair_eval run r-old deepseek-v4-pro &     # 两臂同时跑
PAIR_SET=... PAIR_EVAL_DIR=/data/eval-real python -m eval.model_pair_eval report r-old r-new
PAIR_EVAL_DIR=/data/eval-real python -m eval.pair_judge r-old r-new   # 判官只用平台上游（DeepSeek）
```

- 抽样：近 90 天登录普通用户；**排除自带 API Key 的读者**（他们的提问原本只发给自己选的服务商）与管理员；每人最多 3 题；另加「下一句在纠错」的难题。
- 门槛：线上口径逐字（`prod_verify`，回查整卷；12-13 起含引用补救，与线上同序，旧结果不含——新旧数字别直接比）与卷号准确率各降 ≤ 3pp，盲评净胜 ≥ 0；分题型看（追问单独看）。
- ⚠️ `eval.faithfulness` 只比检索片段，补读原文的臂会被误判逐字暴跌；以 `report` 里「线上口径逐字」为准。
- DeepSeek 判官与 Sonnet / Gemini 一致率约 66–70%（90 手工题实测）——只看大方向。
- 换判官：`python -m eval.pair_judge a b deepseek-flash` 结果另存 `judge-a-vs-b-deepseek-flash.jsonl`。12-13 Pro vs Flash：两位 DeepSeek 判官各偏自家，手写题另请 Sonnet 裁决。⚠️ 判官费用与生成答案相当（12-13 两套题两位判官约占总花费一半），预估要算进去；评测总并发 ≤ 8（每题检索开 4 个数据库会话，且与线上共用向量/重排接口的限流）。
- ⚠️**噪声（2026-12-18 实测）**：同一份现行代码在真实题库上跑两次，整体逐字 96.3% vs 94.5%、卷号 94.0% vs 92.3%；**分题型差到 6 个点**（贴原文逐字 97.7% vs 91.8%，每类只有 23–77 题）。所以：对照臂**跑两次**、门槛对两次都比；分题型差距 < 约 6 个点不算真实效果；逐题配对检验（report 里的 p 值）> 0.2 的差异不下「变差 / 变好」的结论。
- 每月 3 日到期表提醒刷新（`fojin-reminders` 的 real-set-*）：近 30 天新增 ≥500 条可用提问就换盐重抽一套留出集。

## 文件

- `retrieval_metrics.py` — 确定性检索指标纯函数（CI 单测覆盖）
- `faithfulness.py` — 确定性引用忠实度：重放线上信任管线算 grounding 率 + 状态分布（CI 单测 `tests/test_faithfulness.py`）
- `run_eval.py` — RAG→(LLM)→打分→报告→回归门
- `scorer.py` — LLM-as-judge + out-of-scope 规则评分
- `from_feedback.py` — 线上点踩/后台判坏 → 评测候选（CI 单测 `tests/test_from_feedback.py`）
- `test_set.json` — 黄金评测集
- `ALIGNMENT_EVAL.md` + `alignment_metrics.py` / `build_alignment_gold.py` / `run_alignment_eval.py` /
  `run_alignment_regression.sh` / `alignment_gold.sample.jsonl` — 跨藏对齐质量评测（独立黄金集与回归门）

## 生产答案回放（`replay_production.py`）——不烧 token 的那把尺子

题库量的是 90 道精选题；这个量的是**用户真正拿到的答案**。零 LLM 调用，因为答案早已生成并
连同当时的 `sources` 存在 `chat_messages` 里。

```bash
# 最近 30 天线上真实忠实度（1,427 条约 106 秒）
python -m eval.replay_production --window-days 30 --tag monthly

# 改护栏前后的受控对照：同一批答案跑两遍
python -m eval.replay_production --window-days 30 --tag before
#   ...改 citation_guard / quote_verifier...
python -m eval.replay_production --ids-from eval/reports/replay-<ts>-before.json \
    --baseline eval/reports/replay-<ts>-before.json --tag after
```

### ⚠️ 为什么忠实度**不能**靠回放算

`chat_messages.content` 存的是护栏**处理后**的答案。`verify_quoted_content` 把不逐字的引文
降级成散文（去掉引号），它自己的 docstring 写明这是幂等的——「a downgraded passage carries
no quote marks, so a second pass is a no-op」。所以回放存文必然报 100% 干净，无论模型当时多糟。

**2026-09-01 实测 300 条：回放报 0 次引文降级、0 次引用纠正；serve 时诊断表记录的是 203 次和 43 次。**

原始答案的质量只能读 `chat_answer_diagnostics`（护栏在改写**之前**把要改什么写下来了）。
本工具因此分成两节：A 节读诊断表，B/C 节才是回放——回放只负责护栏从没碰过的东西。

### ⛔ 它不是每日门

生产日均约 47.5 条答案，`verbatim_quote_rate` 的分母更窄（约 25 条/天）。p≈0.8 时日粒度标准误
约 8 个百分点，周粒度约 3，月粒度约 1.5。**日序列全是噪声，设阈值会天天误报。**
按月跑，或在改动前后成对跑。每日的确定性检索门（`run_regression.sh`）照旧，两者不合并。

### 基线（2026-09-01，最近 30 天，1,427 条）

| 指标 | 值 | 分母 | 来源 |
|------|-----|------|------|
| `citation_grounding_rate` | 98.9% | 2,810 条引用 | serve 诊断 |
| `verified_rate_of_cited` | 61.7% | 962 条有引用回答 | serve 诊断 |
| `verbatim_quote_rate` | **79.9%** | 757 条含可核验引文回答 | serve 诊断 |
| `fascicle_accuracy_rate` | **96.0%** | 1,695 条可解析卷号引文 | **回放**（护栏盲区） |
| 核验覆盖率 | **67.8%** | 967 / 1,427 | 回放 |

> 对照 2026-07-09 题库基线的 `verbatim_quote_rate` 56.6% —— **口径不同，不可直接比**：
> 那是 90 题题库、这是生产全量，且中间护栏行为从「加警告」改成了「降级引文」。

> **覆盖率 67.8% 是所有 A 节比率的真实分母上限。** 另外 460 条（32.2%）答案不含 `【《` 标记，
> `verify_quoted_content` 首行早退、整条不核验——它们不是「核验通过」，是「从没被看过」。
> 这批答案的存文因此是**原始**的，是唯一能靠回放查清的一批。

## 找回丢失的出处（`recover_citations.py`）——离线，判断该不该上线

问题：模型有时凭参数记忆引出真经文，而检索没召回它，于是这句服务出去时**没有任何可点开的出处**。
30 天实测：461 条无标记答案里，**229 处引文是真经文、涉及 109 篇答案（约 7.6%）**，
且按定义都不在该次召回片段里。

```bash
python -m eval.recover_citations --window-days 30 --control 120
```

### 结论（2026-09-02）：**不要整体自动补引用**

| 测量 | 值 | 含义 |
|---|---|---|
| 回收率（能定出出处） | **26.7%** | 四分之三仍然无法归属 |
| 其中只对应唯一一部经 | 49.8% | 中位命中 2 部经 |
| 精度 · **唯一解析** | **96.3%** | 唯一可上线的子集 |
| 精度 · 多经命中 | 40.0% | 不可用 |

⚠️ **池化精度读作 81%，它不描述上面任何一个总体。** 只报池化会掩盖唯一决定该不该上线的事实。
多经命中那一档的失败是**系统性**的：解析器偏向根本经，而模型标的是同样含这句话的注疏
（《地藏本願經科註》vs《地藏菩薩本願經》）。解析器往往更对，但它在推翻一个**运行时护栏已核验过**
的归属——这不是能悄悄做的交易。

**可上线的窄子集存在且事先可判定**（`unique_text`），约每月 114 处、精度 96.3%。
但这些答案目前是**完全没有引用**的，而准则明写「宁可显示未核实，也不要给一个看起来可点、
实则错位的引用」——1/27 的错误率意味着应该以「疑似出自…」的线索形式呈现，而不是当作已核验的引用。

### 方法：ES 只做召回，判定用 `normalise_for_match`

对照臂（把护栏已判逐字正确的引文遮住引用标记，看能否还原）是这个模块的地基。
三次方法都是被对照臂否掉的：

| 尝试 | 对照臂 | 判决 |
|---|---|---|
| 只找 `「」` 就算引文 | — | ⛔ 复活了 PR #952 修掉的「强调号当引用」假阳性 |
| `text_contents LIKE` | — | ⛔ 简体探针查繁体语料，且省略号必然失配 |
| ES `match_phrase` 直接判 | **30.0%** | ⛔ CJK 分词在标点处断，真经文被判缺失 |
| **ES 召回 + `normalise_for_match` 判定** | **98.8%** | ✅ 采用 |
