# 逐段白话（paragraph vernacular）上线评测 —— 判据先行

写于跑评测之前（2026-11-29）。判据一旦定下，不因结果改口径。方法沿用 `GATE.md`（逐句白话，2026-10-04），
区别只在单位：这次评的是读者在阅读页逐段对照里实际看到的**整段**白话，而不是划选的一句。

## 为什么要重评

逐句评测过门的是「读者自己挑一句」的场景。逐段对照不同：
- 读者不再挑——经文里每一段都会配白话，包括偈颂、论文问答、律文条目这类句评测里少见的段落；
- 长段被切成 ≤200 字的块逐块请求再拼接，块与块之间可能出现主语丢失、前后不接；
- 曝光量大得多：一卷几十段，一个严重误译被看到的机会远高于划选。

所以门槛比 GATE.md 更严：严重错误从 ≤2/40 收紧到 **≤1/40**，延迟从 p95 ≤15 s 收紧到 **≤3 s/块**（读者在滚动，等不了）。

## 样本（已抽好，见 `sample_paragraph.jsonl`，不再重抽）

- 10 部，覆盖经 / 律 / 论 / 疏 / 禅宗：
  T0235 金剛經、T0262 法華經、T0945 楞嚴經、T0099 雜阿含經、T1428 四分律、
  T1558 俱舍論、T1585 成唯識論、T1564 中論、T1821 俱舍論記（普光，疏）、T2008 壇經
  （与 GATE.md 相比，以 T1821 俱舍論記换下 T1911 摩訶止觀：要有一部真正的「疏」，
  选俱舍注疏是因为阅读页引文点击里俱舍注疏群占比最高。）
- 每部 4 段，固定种子 20261129 随机抽卷、随机抽段。「段」= 阅读页 `reflowText` 切出的 prose 段
  （与读者看到的分段完全一致）；20 字以下的引导短句不算，800 字以上排除（裁判读不动）。
  被排除的超长段占抽过各卷候选段的 0.8%（25/2,982），但集中在论疏：俱舍論 6/51（12%）、俱舍論記 9/386——
  长篇论文段恰是最难的，这是已知偏差（偏乐观）。不挑段落、不替换"难看"的样本。
- 每段的前后语境 = 相邻正文拼接各取 150 字；切块与每块语境用前端组件同一份代码
  （`frontend/src/components/reader/paragraphChunks.ts`）预先算好存进样本。
- 实测分布：段长中位 90.5 字（20–791），共 **58 块**；30 段 1 块、6 段 2 块、2 段 3 块、2 段 5 块。
- 共 **n = 40 段**。

## 臂

只有一臂：**线上配置**（`settings.vernacular_model`，当前 deepseek-v4-flash 关思考，prompt v1），
调用线上同一函数 `app.services.vernacular.call_llm`。并发 2（与前端全局并发上限一致），不走缓存。

## 裁判

- 4 个独立裁判，**每个裁判评全部 40 段**（各自乱序），互不看对方结果。
- 盲评：裁判看不到模型名、uncertain 标记、切块边界，只看经名、前文、原段、后文、白话。
- 每段判一个等级，「严重」的定义**沿用 GATE.md**：
  - **严重**：会让读者对原文义理产生错误理解——术语按世俗义误译（如「相」→相貌、
    「法」→方法 而原文指诸法）、主语/否定/因果关系译反、整句漏译、编造原文没有的义理。
    段落特有、同样算严重的：段内任何一句没译（含块边界处丢句）、块拼接处主语或指代错接导致误解。
  - **轻微**：措辞生硬、小处漏译不影响理解、注释不够准确但无误导、块与块之间行文不够连贯但不误导。
  - **无误**
- 任一裁判判「严重」的段，由主会话逐条对照原文（必要时查注疏）复核，裁判误判的改判并在
  `judge_paragraph/review.json` 里写明理由。**未复核的一律按严重计。**

## 上线门（全部满足才上线）

1. 复核后严重错误 **≤ 1 / 40**
2. 单块延迟 p95 **≤ 3 s**（58 块全部计入）
3. **0** 块空返回 / 截断 / 非 JSON（`call_llm` 抛错即计入；网络类错误允许对该块重跑一次并在结果里记录）

最小分母：n = 40 定死；任何原因导致有效段 < 36，本次评测作废重跑，不得在小样本上宣布通过。

不过门 → 不上线（前端开关不放出），结论写进记忆与本文件「结果」节。

## 怎么跑

```bash
# 1. 生成（只能在生产后端容器里跑，需要平台 LLM key）。PR 已部署时：
docker exec -w /app fojin-backend python -m eval.vernacular.run_paragraph \
    eval/vernacular/sample_paragraph.jsonl /tmp/vern_para_out.jsonl
#    未部署时：先 docker cp 两个文件到容器 /tmp（容器 /tmp 不是挂载目录，不碰生产仓库），见 run_paragraph.py 顶部。
#    中途断了重跑同一命令，按 id 续跑。

# 2. 盲评包（本地即可）
python -m eval.vernacular.make_judge_packets_paragraph \
    eval/vernacular/sample_paragraph.jsonl /tmp/vern_para_out.jsonl eval/vernacular/judge_paragraph/
#    → packet1..4.json，各交给一个独立裁判，产出 result1..4.json

# 3. 计分（本地即可，只读文件）
python -m eval.vernacular.score_paragraph \
    eval/vernacular/sample_paragraph.jsonl /tmp/vern_para_out.jsonl eval/vernacular/judge_paragraph/
```

重抽样本（一般不需要；样本已冻结提交）：
`node --experimental-strip-types backend/eval/vernacular/sample_paragraph.mjs > backend/eval/vernacular/sample_paragraph.jsonl`

## 裁判说明（原样发给每个裁判）

> 你在评一个佛典阅读网站的「AI 白话对照」。每条给出经名、前文、原段、后文和 AI 写的白话。
> 只评「原段」的白话；前文后文只帮你判断语境。逐条判一个等级：
> - 严重：会让读者对原文义理产生错误理解——术语按世俗义误译（如「相」→相貌、「法」→方法而原文指诸法）、
>   主语/否定/因果关系译反、整句漏译（原段里任何一句没有对应白话）、编造原文没有的义理、前后句主语或指代接错导致误解。
> - 轻微：措辞生硬、小处漏译不影响理解、注释不够准确但无误导、行文不够连贯但不误导。
> - 无误。
> 拿不准时写明不确定处。输出 JSON 数组：`[{"id": "...", "grade": "严重|轻微|无误", "reason": "严重/轻微必须写理由"}]`，
> 每条都要有，不要漏。

---

## 结果

（未跑。跑完把 `score_paragraph` 输出、复核记录与结论填在这里。）

## 结果（第一轮，2026-11-29）：❌ 不过门，不上线

- 线上配置（deepseek-v4-flash 关思考，prompt v1），40 段 / 58 块，失败块 0。
- 延迟：单块中位 1.30 s，p95 2.17 s（≤3 s ✅）。
- 四个裁判：严重 2/3/3/3；至少一人判严重 4 段，复核后 **3 段严重**（门槛 ≤1）❌。复核理由见 `judge_paragraph/review.json`。
  - **T2008-3**：块内漏译整段诏书（「宣詔第九…速赴上京」），切块本身不丢字，是模型在一块里只译了前半。
  - **T1558-1**：段末过渡句「於此所說業差別中，頌曰：」没译（按判据算严重）。
  - **T1585-4**：「根」= 三善根、「彼」= 精进与三根，译成「（信等）诸根」「它们（不放逸）」，论难对象译反。
- 结论：3 段里 2 段是**漏译整句**——逐段比划选一句多出来的失败形态，划选评测（GATE.md）看不到。
  下一轮先从机制上堵漏译（逐句编号输出、句数对不上就重试），再考虑换更强的模型，然后**换新样本**重评（本样本已被看过，不能再拿来验修复）。

---

## 第二轮判据（写于跑之前，2026-11-29）

第一轮结论：3 段严重里 2 段是**模型静默漏译整句**。第二轮先从机制上堵：

- **提示词 para-v2**（`vernacular_prompt.PARAGRAPH_SYSTEM_PROMPT`，只用于 paragraph 模式；selection 仍是 v1，一字未改）：
  服务端把每块按句末标点（。！？；：，其后紧跟的收引号/括号归入本句）切成编号句子
  （`vernacular.split_sentences`），要求模型输出 `{"sentences": [...], "uncertain": bool}`，
  条数等于句数、顺序对应；品题/过渡句（「頌曰：」「師曰：」）也各自成句并给白话。
- **服务端校验**（`vernacular.check_sentences`）：句数不等 / 任一句为空 / 任一句白话汉字数 < 原句汉字数 × 0.4
  → 重试一次；调用失败（HTTP/截断/非 JSON）同样重试一次；仍不合格 → 503，前端显示「白话暂不可用 · 重试」。
  **绝不返回缺句的译文。** 每次尝试超时 20 s，两次合计 40 s < 前端 45 s。
- 缓存键含 `para-v2`：不读 v1 的缓存，也不和 selection 共用缓存。

### 判据（与第一轮相同，不因结果改口径）

1. 复核后严重 **≤ 1 / 40**（严重的定义、裁判说明、复核规则与第一轮逐字相同，见上文）。
2. 单块延迟 p95 **≤ 3 s**。**延迟按含重试的总时长计**：一块里首次不合格、重试后合格，计的是两次调用加起来的时间
   （`run_paragraph.py` 的 `latency_s` 就是这个口径）。
3. **0** 块失败。v2 两次都不合格的块（读者看到「白话暂不可用」）**算失败块**——缺句被拦住是安全的，
   但读者没拿到白话，不能算过门。网络类错误仍允许对该块重跑一次并记录。
4. 有效段 < 36 作废重跑。

另外记录（不计入门槛）：重试过的块数 / 总块数、两次都不合格的原因。重试率若 > 20%，即使过门也要在结果里写明
（说明提示词与切句不贴合，线上延迟与成本会比 p95 显示的更差）。

### 样本：换新（`sample_paragraph_r2.jsonl`，已抽好提交，不再重抽）

第一轮 40 段已经被看过、被拿来分析失败原因，不能再用来验修复。

- 同 10 部、每部 4 段、同一抽法（同 MIN 20 / MAX 800 字、同 reflowText 分段、同 paragraphChunks 切块与语境），
  **新种子 20261130**，并排除第一轮 40 段（按 经-卷-段序号；实际抽中 0 次，文本也 0 重叠——已核）。id 形如 `T0235-r2-1`。
- 命令：`node --experimental-strip-types backend/eval/vernacular/sample_paragraph.mjs --seed 20261130 --exclude backend/eval/vernacular/sample_paragraph.jsonl --tag r2 > backend/eval/vernacular/sample_paragraph_r2.jsonl`
- 实测分布：40 段 / **57 块**；段长中位 84 字（20–553）；20–49 字 12 段、50–99 字 10、100–199 字 6、200–399 字 7、400–800 字 5；
  28 段 1 块、7 段 2 块、5 段 3 块；按 para-v2 切句共 338 句，每块中位 5 句、最多 19 句。
  （第一轮：58 块，段长中位 90.5，20–791；分布接近。抽过的各卷里 >800 字被排除 29/3,232 = 0.9%，同样集中在论疏：
  俱舍論 7/64、俱舍論記 8/539——已知偏乐观的偏差不变。）

### 两个臂（都关思考、都用 para-v2、都走线上同一函数 `call_llm_paragraph`）

- **A** = `deepseek-v4-flash`（现线上默认）
- **B** = `deepseek-v4-pro`（`settings.vernacular_model` 已评测过的另一个可选值；#1264 划选评测关思考严重 2/40、p95 2.7 s）

每臂各自一套 4 个裁判、各自乱序；裁判看不到臂名，**同一个裁判不同时评两臂的同一段**（避免两两对比代替按判据打分）。
两臂的复核分别写进 `judge_paragraph_r2/A/review.json`、`judge_paragraph_r2/B/review.json`。

### 选择规则（事先写定）

- 两臂都过门 → 选 **p95 更低**的（p95 相同到 0.01 s 时选 A，便宜）；
- 只有一臂过门 → 选那一臂；
- 都不过门 → **不上线**，前端开关不放出，结论写进本文件与记忆。
- 选 B 时：改 `app/config.py` 里 `vernacular_paragraph_model` 的代码默认值为 `deepseek-v4-pro`
  （docker-compose 没转发这个键，生产生效的是代码默认值）；**不改 `vernacular_model`**，划选保持 flash。

### 怎么跑（第二轮）

本 PR 未部署时，生产容器 `/app`（挂载的生产仓库）里还是旧代码，v2 的 `call_llm_paragraph` 不存在。
做法：把本 PR 的 `backend/app` 与 `backend/eval/vernacular` 拷进容器 `/tmp/vern2`（容器 `/tmp` 不是挂载目录，
**不碰挂载的生产仓库**），在 `/tmp/vern2` 下用 `python -m` 跑——cwd 在 sys.path 最前，`app` 包取的就是 `/tmp/vern2/app`。
配置全部来自容器环境变量（LLM key 等），与 cwd 无关。

```bash
# 本地（worktree 根目录）：打包 PR 代码，传到 sg-vps 宿主机 /tmp
tar czf /tmp/vern2.tgz --exclude='__pycache__' -C backend app eval/__init__.py eval/vernacular
scp /tmp/vern2.tgz sg-vps:/tmp/vern2.tgz

# sg-vps 上：解到宿主 /tmp，再 docker cp 进容器 /tmp
ssh sg-vps 'rm -rf /tmp/vern2 && mkdir -p /tmp/vern2 && tar xzf /tmp/vern2.tgz -C /tmp/vern2 && docker exec fojin-backend rm -rf /tmp/vern2 && docker cp /tmp/vern2 fojin-backend:/tmp/'

# 先确认容器里用的是 PR 代码（应打印 para-v2 和 /tmp/vern2/app/...）
ssh sg-vps 'docker exec -w /tmp/vern2 fojin-backend python -c "import app.services.vernacular as v; print(v.PARAGRAPH_PROMPT_VERSION, v.__file__)"'

# 臂 A（flash 关思考 + v2）与臂 B（pro 关思考 + v2）——依次跑，别同时跑（并发 2 是按读者体验定的，两臂并行会互相拖慢延迟）
ssh sg-vps 'docker exec -w /tmp/vern2 fojin-backend python -m eval.vernacular.run_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_A.jsonl --model deepseek-v4-flash'
ssh sg-vps 'docker exec -w /tmp/vern2 fojin-backend python -m eval.vernacular.run_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_B.jsonl --model deepseek-v4-pro'
#   中途断了重跑同一命令，按 id 续跑。

# 取回结果
ssh sg-vps 'docker cp fojin-backend:/tmp/vern_r2_A.jsonl /tmp/ && docker cp fojin-backend:/tmp/vern_r2_B.jsonl /tmp/'
scp sg-vps:/tmp/vern_r2_A.jsonl sg-vps:/tmp/vern_r2_B.jsonl /tmp/

# 盲评包与计分（本地，backend 目录）
python -m eval.vernacular.make_judge_packets_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_A.jsonl eval/vernacular/judge_paragraph_r2/A/
python -m eval.vernacular.make_judge_packets_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_B.jsonl eval/vernacular/judge_paragraph_r2/B/
python -m eval.vernacular.score_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_A.jsonl eval/vernacular/judge_paragraph_r2/A/
python -m eval.vernacular.score_paragraph eval/vernacular/sample_paragraph_r2.jsonl /tmp/vern_r2_B.jsonl eval/vernacular/judge_paragraph_r2/B/

# 跑完清理（容器与宿主 /tmp）
ssh sg-vps 'docker exec fojin-backend rm -rf /tmp/vern2 /tmp/vern_r2_A.jsonl /tmp/vern_r2_B.jsonl; rm -rf /tmp/vern2 /tmp/vern2.tgz'
```

### 已知盲区（判据看不见的）

- 切句只认句末标点。逗号连着的品题/过渡句（如「於此所說業差別中，頌曰：」）与前文同属一句，
  模型若只漏掉「頌曰」两个字，长度校验拦不住（10 字原句给 9 字白话照样合格）——仍靠提示词第 2 条与裁判兜底。
- 长度校验只拦「只剩零头」，拦不住「句数对上、但把第 3 句的意思写进第 2 句、第 3 句随便凑字」的错位。

## 结果（第二轮）

**结果（2026-11-29）：两臂都不过门，不上线。**（复核没有做全：两臂各自 4/4 一致判严重的段已经 ≥2，任何复核都翻不过门槛，按「未复核按严重计」如实记录。）

| 臂 | 严重（至少一个裁判） | 4/4 一致判严重 | 单块 p95 | 重试块 | 结论 |
|---|---|---|---|---|---|
| A flash + para-v2 | 4 段 | T1558-r2-1、T1558-r2-2 | 2.33 s ✅ | 0/57 | ❌ 严重超门 |
| B pro + para-v2 | 5 段 | T0262-r2-3、T1821-r2-3、T1558-r2-1、T1558-r2-2 | 4.09 s ❌ | 0/57 | ❌ 严重与延迟都超门 |

- 第一轮的「漏译整句」在 A 臂没有再出现（逐句编号机制生效，0 次重试即句句对齐）；但 B 臂出现了**整段/整首偈照抄原文不译**（T1821-r2-3、T0262-r2-3）——句数对得上、长度也够，长度校验拦不住，下一版需加「白话与原句逐字相同即判不合格」。
- A 臂剩下的严重全部是**义理误读**，而且集中在论疏：T1558 俱舍論（「且非譬喻是法皆等」译成「一切法平等」、「求慧眼」译成要舍弃的邪求、「慢眠」拆成慢与眠）、T1821 俱舍論記（「後四」指后四念住，译成后四句/后四字）。
- 两轮合计（同一线上配置 A/flash）：严重段全部来自論/疏（T1558、T1585、T1821）与一段已被机制堵住的漏译（T2008）；经、律、禅宗 7 部 × 8 段 = 56 段中未见义理类严重。**这是事后观察的子组，不能据此直接放出「只给经律开白话」**——要放，须以「只限经律禅」为判据另抽新样本重评。

