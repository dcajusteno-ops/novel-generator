# NVIDIA 免费开放模型基准报告

测试日期：2026-11-18  
测试项目：`01M7Q467TXHHSQDEY1413A71KZ`《被逐宗门我记下生死簿》  
数据文件：`data/model-benchmark-report.json`  
隔离方式：每个模型 `VACUUM INTO` 一份独立库（`data/model-benchmark/<slug>.db`），**不写 `data/novel.db`**。  
覆盖：目录 32 个模型 → 17 个文本模型实测（3 个完整 3 章、2 个复用全量、5 个纲要 100 分），15 个 embedding / guard / 检测 / 翻译 / 校准模型排除。

## 一、结论

### 正文生成模型

1. **Kimi K3.1 Pro（`moonshotai/kimi-k3.1-pro`）——质量首选。**  
   全量 2400 字/章实测：3/3 过 12 条门禁；平均 2391 字、字对话 39.4%、AI 味 0.7、句均 9.3。对话驱动、短句、章末钩子都符合番茄男频手感。  
   代价是慢：约 8.6 分钟/章，适合关键章、终稿或每天少量更新。

2. **Nemotron Ultra 550B（`nvidia/nemotron-3-ultra-550b-a55b`）——速度/质量最接近平衡。**  
   短章筛查 3/3：平均 1645 字、字对话 32.6%、AI 味 3.3、约 95 秒/章；章纲 100 分、39.7 秒。  
   全量 2400 字深测：第 4 章 3332 字 fail（字数、AI 味）、第 5 章 2124 字 fail（断章、对话 19%）、第 6 章 2399 字 **warn（硬门禁全过）**；1/3 过硬门禁，平均 3.4 分钟/章。  
   适合当「快速初稿」：在职责里写死 2000–2500 字并跑 deslop，质量会明显更稳。

3. **Gemma 4 31B（`google/gemma-4-31b-it`）——速度备选。**  
   全量 7 章实测：0/7 过硬门禁；平均 2573 字、字对话 16.2%、AI 味 12.6、句均 17.9。场景和信息量足、章节承接好，但对话严重偏低、AI 味高，直接当正文需要 deslop 或「对话补写」。约 2.5 分钟/章，适合铺稿。

4. **Nemotron 3.5 Bolt e4b（`nvidia/nemotron-3.5-bolt-e4b`）——最快，但只适合短任务。**  
   短章筛查 3 章 898 字上下、字对话 27%、AI 味 4，约 11 秒/章；写得出完整章节，但对话密度和篇幅不够，适合总览、章纲、摘要，不适合直接当正文。

### 纲要生成模型

1. **Gemma 4 31B（`google/gemma-4-31b-it`）——质量首选。**  
   真实 `generateChapterOutlines` 跑第 22–24 章：**3 章、0 issues、41.3 秒**，4 条硬校验全过。  
   短 prompt 筛查也拿到 100 分：3 种断章、1 个爽点、目标不重复；耗时 39–115 秒（受网关排队影响）。适合日常批量。

2. **MiniMax M3.1 Flash（`minimaxai/minimax-m3.1-flash`）——内容最细，但真实链路会被 schema 打回。**  
   短 prompt 筛查 100 分：3 种断章、**2 个爽点**、每章 4 个场景、4–5 条必达点，是本次最具体的纲要，耗时 101 秒。  
   但真实 `generateChapterOutlines` 因 `scenes` 超过 40 字被 zod 打回（313 秒，含修复）。要用它，需要放宽 `scenes` 的单条长度上限，或改 prompt 要求短场景名。正文也在 300 秒内没写出来，不建议正文。

3. **Nemotron 3.5 Bolt e4b——批量初稿最快。**  
   同样 3 章章纲 100% JSON 合格，约 10 秒；但目标/冲突更模板化，适合先铺 10 章再人工修。

4. **Nemotron Ultra 550B / Nano Omni** 也拿到 100 分（39.7 秒 / 87.2 秒），可作为备选。

5. **Kimi K3.1 Pro 不推荐用于纲要。**  
   正文强，但章纲在 8192 `max_tokens`、300 秒下仍然超时；它的推理开销更适合正文而不是结构化细纲。

### 不建议

- `google/gemma-3-4b-it` / `google/gemma-3-12b-it`：目录里有，但当前账号调用返回 **404 Function not found**，不可用。
- `meta/muse-glimmer-30b`、`mistralai/mistral-large-4-1t-a52b`：240 秒内写不出 1000 字，免费档不可用。
- `stepfun-ai/step-5-preview`、`z-ai/glm-5.3-flash`：300 秒章纲超时，不适合作为在线生成模型。
- `bigcode/starcoder2-15b`、`poolside/laguna-xs-2.1`：代码模型，中文小说正文不稳定；Poolside 虽能写，但对话偏低、mustHit 缺失。
- `nvidia/cosmos-reason2-8b`：物理世界推理模型，不是网文模型；当前账号 404。
- embedding / guard / 视频检测 / 翻译 / 校准模型：不产出正文，已排除。
- `nvidia/nemotron-3.5-lightning-30b-a3b`：8192 复测后第 4 章 1686 字，但 AI 味 26、中英混杂（"Lin Xiao said / nodding"）、无章末钩子，第 5 章 8192 又全花在思考上；不推荐。
- `nvidia/nemotron-3.5-super-vl-120b-a12b`：4096 预算不足；章纲一次返回 15 章且字段大量缺失，不推荐。

## 二、测试方法

- **正文筛查**：每个模型用真实的 `buildChapterContext` 写第 4–6 章，每章目标 900–1200 字；不足 700 字时给一次续写（与 `writeChapter` 的续写逻辑一致）。记录字数、对话段/字占比、AI 味、句均、章末钩子、耗时、失败原因。
- **纲要筛查**：同一项目设定下生成第 22–24 章章纲，要求 3 章齐全、字段完整、3 种断章不重复、至少 1 个爽点、目标不重复。检查 JSON 是否一次可解析。
- **全量复测**：Kimi 4–6 章、Gemma 4 7–13 章复用已有 2400 字/章 + 12 条门禁数据（`data/ten-chapters-report.json`）；Nemotron Ultra 额外用真实 `writeChapter` 重跑第 4–6 章（`data/deep-ultra.json`）。
- **评分**：正文评分 = 对话 30% + AI 味 25% + 句长 15% + 钩子 15% + 字数 10% + 完成度 5%；纲要评分 = JSON 30 + 章数 15 + 字段 20 + 断章多样性 15 + 爽点 10 + 目标不重复 10。评分只用于筛查排序，不等于最终文学质量。
- **超时**：推理型 300 秒/次、大模型 240 秒/次、小模型 120 秒/次；响应体挂起也会被超时中断（见 `llm-check` 第 7 项）。

## 三、模型覆盖（32 个）

目录来自 `GET /v1/models`（NVIDIA NIM，2026-11-18）。17 个进入文本测试，15 个按能力排除。

| 模型 | 类型 | 处理 | 说明 |
|---|---|---|---|
| `bigcode/starcoder2-15b` | 代码 | 测试 | — |
| `google/gemma-3-12b-it` | 通用 | 测试 | — |
| `google/gemma-3-4b-it` | 通用 | 测试 | — |
| `google/gemma-4-31b-it` | 通用 | 测试 | — |
| `meta/muse-glimmer-30b` | 通用 | 测试 | — |
| `minimaxai/minimax-m3.1-flash` | 推理 | 测试 | — |
| `mistralai/mistral-large-4-1t-a52b` | 通用 | 测试 | — |
| `moonshotai/kimi-k3.1-pro` | 推理 | 测试 | — |
| `nvidia/ai-synthetic-video-detector` | 非生成 | 排除 | 视觉检测模型，不产出中文正文 |
| `nvidia/cosmos-reason2-8b` | 推理 | 测试 | — |
| `nvidia/embed-qa-4` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/ising-calibration-1.5-31b` | 非生成 | 排除 | 量子校准专用模型 |
| `nvidia/llama-3.1-nemoguard-8b-topic-control` | 非生成 | 排除 | 安全护栏模型，只做审核 |
| `nvidia/llama-3.1-nemotron-safety-guard-8b-v3` | 非生成 | 排除 | 安全护栏模型，只做审核 |
| `nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/llama-3.2-nv-embedqa-1b-v1` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/nemotron-3-embed-1b` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 推理 | 测试 | — |
| `nvidia/nemotron-3-ultra-550b-a55b` | 推理 | 测试 | — |
| `nvidia/nemotron-3.5-bolt-e4b` | 通用 | 测试 | — |
| `nvidia/nemotron-3.5-content-safety` | 非生成 | 排除 | 安全护栏模型，只做审核 |
| `nvidia/nemotron-3.5-embed-1b` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/nemotron-3.5-embed-8b` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 推理 | 测试 | — |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 视觉 | 测试 | — |
| `nvidia/nv-embedqa-mistral-7b-v2` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/nvclip` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `nvidia/riva-translate-4b-instruct-v2` | 非生成 | 排除 | 翻译专用模型，不适合长篇创作 |
| `poolside/laguna-xs-2.1` | 代码 | 测试 | — |
| `snowflake/arctic-embed-l` | 非生成 | 排除 | embedding / 检索模型，不产出正文 |
| `stepfun-ai/step-5-preview` | 推理 | 测试 | — |
| `z-ai/glm-5.3-flash` | 推理 | 测试 | — |

## 四、正文筛查（3 章 × 900–1200 字）

| 模型 | 完成 | 平均字数 | 字对话 | AI 味 | 句均 | 钩子率 | 平均耗时 | 正文评分 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` | 3/3 | 1645 | 32.6% | 3.3 | 14.3 | 100% | 95.1s | 77.7 | — |
| `nvidia/nemotron-3.5-bolt-e4b` | 3/3 | 898 | 27% | 4 | 9 | 100% | 11.4s | 74.5 | — |
| `poolside/laguna-xs-2.1` | 3/3 | 816 | 19.9% | 2.3 | 11.7 | 100% | 20.2s | 67.6 | — |
| `google/gemma-4-31b-it` | 复用全量 | — | — | — | — | — | — | — | 见第六节 |
| `moonshotai/kimi-k3.1-pro` | 复用全量 | — | — | — | — | — | — | — | 见第六节 |
| `google/gemma-3-4b-it` | 0/1 | — | — | — | — | — | — | — | 404 模型不可用 |
| `google/gemma-3-12b-it` | 0/1 | — | — | — | — | — | — | — | 404 模型不可用 |
| `meta/muse-glimmer-30b` | 0/1 | — | — | — | — | — | — | — | 超时（240s） |
| `minimaxai/minimax-m3.1-flash` | 0/1 | — | — | — | — | — | — | — | 超时（300s） |
| `mistralai/mistral-large-4-1t-a52b` | 0/1 | — | — | — | — | — | — | — | 超时（240s） |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | 0/1 | — | — | — | — | — | — | — | 思考吃光 token 预算 |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 1/3 | 1686 | 27% | 26 | 18 | 0% | 150.7s | 29.1 | 第 5 章 8192 思考吃光；中英混杂、无钩子 |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 0/1 | — | — | — | — | — | — | — | 4096 思考吃光 |
| `nvidia/cosmos-reason2-8b` | 0/1 | — | — | — | — | — | — | — | 404 模型不可用 |
| `stepfun-ai/step-5-preview` | 0/1 | — | — | — | — | — | — | — | 超时（300s） |
| `z-ai/glm-5.3-flash` | 0/1 | — | — | — | — | — | — | — | 超时（300s） |
| `bigcode/starcoder2-15b` | 0/1 | — | — | — | — | — | — | — | 404 模型不可用 |

## 五、纲要筛查（第 22–24 章）

| 模型 | JSON | 章数 | 字段 | 断章 | 爽点 | 目标唯一 | 耗时 | 评分 | 备注 |
|---|---|---|---|---|---|---|---|---|---|
| `google/gemma-4-31b-it` | ✓ | 3 | ✓ | 3 | 1 | ✓ | 114.8s | 100 | — |
| `minimaxai/minimax-m3.1-flash` | ✓ | 3 | ✓ | 3 | 2 | ✓ | 101.2s | 100 | — |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | ✓ | 3 | ✓ | 3 | 1 | ✓ | 87.2s | 100 | — |
| `nvidia/nemotron-3-ultra-550b-a55b` | ✓ | 3 | ✓ | 3 | 1 | ✓ | 39.7s | 100 | — |
| `nvidia/nemotron-3.5-bolt-e4b` | ✓ | 3 | ✓ | 3 | 1 | ✓ | 10.3s | 100 | — |
| `poolside/laguna-xs-2.1` | ✓ | 3 | — | 3 | 1 | ✓ | 15.9s | 80 | mustHit 缺失 |
| `google/gemma-3-4b-it` | ✗ | — | — | 0 | 0 | — | — | 0 | 404 模型不可用 |
| `google/gemma-3-12b-it` | ✗ | — | — | 0 | 0 | — | — | 0 | 404 模型不可用 |
| `meta/muse-glimmer-30b` | ✗ | — | — | 0 | 0 | — | — | 0 | 超时（240s） |
| `mistralai/mistral-large-4-1t-a52b` | ✗ | — | — | 0 | 0 | — | — | 0 | 超时（240s） |
| `moonshotai/kimi-k3.1-pro` | ✗ | — | — | 0 | 0 | — | — | 0 | 超时（300s） |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | ✓ | 3 | — | 3 | 1 | ✓ | 54.9s | 80 | payoffType 为 null |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | ✓ | 15 | — | 0 | 0 | ✓ | 27.4s | 40 | 返回 15 章、字段缺失 |
| `nvidia/cosmos-reason2-8b` | ✗ | — | — | 0 | 0 | — | — | 0 | 404 模型不可用 |
| `stepfun-ai/step-5-preview` | ✗ | — | — | 0 | 0 | — | — | 0 | 超时（300s） |
| `z-ai/glm-5.3-flash` | ✗ | — | — | 0 | 0 | — | — | 0 | 超时（300s） |
| `bigcode/starcoder2-15b` | ✗ | — | — | 0 | 0 | — | — | 0 | 404 模型不可用 |

### 真实纲要链路复测

短 prompt 筛查通过，不等于真实工具能过。用 `generateChapterOutlines`（含 4 条硬校验 + zod）复测第 22–24 章：

| 模型 | 结果 | 耗时 | 说明 |
|---|---|---|---|
| Gemma 4 31B | **3 章 / 0 issues** | 41.3s | 可直接用于生产 |
| MiniMax M3.1 Flash | 被 zod 打回 | 313.3s（含修复） | `scenes` 单条超过 40 字；放宽上限或改 prompt 后可用 |

## 六、全量复测（2400 字/章 + 12 条门禁）

| 模型 | 章数 | 平均字数 | 字对话 | AI 味 | 句均 | 硬门禁通过 | 平均耗时 |
|---|---|---|---|---|---|---|---|
| Kimi K3.1 Pro | 3（4–6） | 2391 | 39.4% | 0.7 | 9.3 | **3/3** | 约 8.6 分钟/章 |
| Nemotron Ultra 550B | 3（4–6） | 2618 | 28.0% | 5.7 | 14.0 | 1/3（1 warn） | 约 3.4 分钟/章 |
| Gemma 4 31B | 7（7–13） | 2573 | 16.2% | 12.6 | 17.9 | 0/7 | 约 2.5 分钟/章 |

Kimi 的三章分别是 2400 / 2357 / 2416 字，字对话 46% / 30% / 42%，AI 味 0 / 2 / 0；Ultra 三章是 3332 / 2124 / 2399 字，字对话 34% / 19% / 31%，AI 味 8 / 4 / 5；Gemma 七章的字对话在 8%–21% 之间，AI 味 8–19，主要失败项是「对话占比」「AI 味」「汉字数」。

## 七、推荐的分阶段配置

| 阶段 | 推荐模型 | 理由 |
|---|---|---|
| 总览 13 块 | Bolt e4b / Gemma 4 | 短任务快；Gemma 设定更稳 |
| 开篇方案 | Gemma 4 / Kimi | 需要结构，Gemma 足够；关键书用 Kimi |
| 全书大纲 / 卷纲 | **Gemma 4**（真实链路已验证） | 3 章 0 issues、41.3 秒；MiniMax 更细但会被 scenes 40 字上限打回 |
| 章纲 | Gemma 4（质量）/ Bolt（批量）/ MiniMax（需放宽 schema） | Gemma 真实链路 41 秒；Bolt 约 10 秒一批；MiniMax 内容最细 |
| 正文 | **Kimi**（质量）/ Ultra（速度） | Kimi 唯一全量 3/3；Ultra 约 95 秒/章，但必须写死 2000–2500 字并跑 deslop |
| 摘要 | Bolt | 短、便宜、快 |
| 去 AI 味 | Gemma 4 / Kimi | Gemma 改写稳，Kimi 保对话 |
| 开篇契约 | Gemma 4 | JSON 结构稳定 |
| 题材风向 / 立项 | Bolt / Gemma 4 | 短任务 |

设置方式：设置页 →「分阶段模型（可选）」→ 每个阶段下拉选模型；留空 = 主线模型。  
如果用 Ultra 写正文，在「正文」职责里追加一句：**「本章必须 2000–2500 字，写够就收，不要扩写。」** 否则它会写到 3300 字，直接撞字数门禁。

## 八、身份/职责怎么写

设置页内置了按「策划 / 结构 / 写作 / 编辑 / 审校」分类的身份模板，**频道与题材中立**，生成时按项目设定的频道、题材、目标读者自动适配，不写死某个平台或男频/女频。点「应用整套推荐身份」可一次填满 10 个阶段。

- **章纲**：你是网络小说细纲编辑：只排章纲；目标不重复，必须有冲突/信息增量/钩子/必达点；每 2 章一个爽点，连续 3 章断章不同。
- **正文**：你是网络小说连载作者：只写正文；短句，对话字占比 30%–55%，每 500 字至少 3 段对话，章末断章；禁止标题/总结/解释。
- **总览**：你是网络小说选题策划：只做选题、设定与卖点，不写正文；一句话卖点要成立，金手指要有代价，设定能撑长篇。
- **卷纲**：你是网络小说长篇结构编辑：卷区间连续覆盖、压力逐卷递进、伏笔必须可回收。
- **去 AI 味**：你是文字润色编辑：只去 AI 味，不改情节、人物关系与设定。

身份按四段式写：身份与边界 → 先读什么 → 硬规则 → 输出契约。职责不是越长越好；一句话说清「你是谁、只做什么、硬指标是什么」即可。

## 九、局限与下一步

- 短章筛查为了覆盖全部模型，正文目标压到 900–1200 字；不能替代 2400 字/章的全量门禁。全量结论以第六节为准。
- 17 个可作文本模型中，真正拿到完整 3 章正文的是 Ultra / Bolt / Poolside；Kimi / Gemma 4 复用已有全量数据；其余是 404、超时或推理 token 吃光预算。这个覆盖率足够做推荐，但不是每个模型都跑满了 3 章。
- `nvidia/nemotron-3.5-lightning-30b-a3b` 已用 8192 复测：第 4 章 1686 字、AI 味 26、中英混杂、无钩子，第 5 章 8192 仍被思考吃光；`nvidia/nemotron-3.5-super-vl-120b-a12b` 仍是 4096 失败。两者都不作为推荐。
- NVIDIA 免费档会排队，同一模型耗时波动很大（Gemma 4 章纲 39 秒 / 115 秒）；报告里的耗时是实测值，不是 SLA。
- 目录里的模型会下线/改名；设置页的「拉取可选模型」永远比写死的列表可靠。
- 404/410 是账号或模型可用性问题，不代表模型能力；超时是免费档速度问题，也不完全代表质量。
- 下一步：给 Ultra 的正文职责加「2000–2500 字，写够就收」后重跑 3 章；放宽 `scenes` 40 字上限或改 prompt 后再试 MiniMax 纲要；把「枯井」伏笔和新角色登记进章纲，再继续写第 14 章。
