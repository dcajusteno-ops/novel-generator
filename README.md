# 长篇生成器 · Novel Generator

从零生成整本中文长篇小说：立项 → 13 块总览 → 开篇方案 → 黄金三章 → 全书大纲 → 卷纲 → 章纲 → 正文，全程有质量门禁把关，也可以把能力通过 MCP 交给外部 agent。

单机本地运行，数据全在本地 SQLite，不经过任何中转。

当前版本：**v0.0.2.1**

---

## v0.0.2.1 更新内容

- **补丁定位更稳**：模型把引号/空格写错时，`find` 会先做「去空白 + 引号归一」再定位；同一章补丁范围重叠直接整章拒收，避免互相覆盖。
- **复检不过就回滚**：补丁改完但定向复检没通过时，整组恢复原文并标失败，不再把未验证的修改留在正文里（否则该问题的证据会失效、以后永远被跳过）。
- **台账不再放大误差**：余额句以正文写明的余额重设基线，避免一次漏抽让后面所有章节越算越偏；负数余额与「中间漏抽收支」的条目不参与自动改数；修复脚本的台账阶段默认只读，显式 `APPLY=1` 才改正文。
- **修复脚本**：`scripts/repair-run.mjs`（state / audit / fix / rewrite / ledger / report / chain 分阶段，可断点续跑、可随时停）、`scripts/rollback-ledger.mjs`（按 `chapter_version` 回滚台账改数）。
- **正式库执行记录**：见 `docs/repair-residual.md`，含已完成的自动修复与剩余人工待办清单。

## v0.0.2 更新内容

- **定点修补取代整章重写**：一键修复改为逐条生成「find → replace」最小补丁，只替换逐字存在的片段；补丁必须唯一命中，整组校验失败就不落库；改后写 `chapter_version`，复检若发现补丁引入新矛盾会整组回滚。整章重写降级为人工确认按钮。
- **状态卡（连续性事实层）**：每写完一章自动抽取数值/物品/阶位/位置/倒计时/悬念，落 `chapter_state` + `chapter_fact`；下一章生成时注入「当前状态」权威基线 + 近六章脉络，正文铁律要求变化写明原因。可在台账页「重建状态卡」回填旧章。
- **伏笔状态按章纲同步**：按 `foreshadow_ops_json` 回放 plant / advance / payoff，回收后自动 `paid_off`；检测页新增「重算本地检查」，几秒重算缺章/章纲/卷结构/到期伏笔，不调模型。伏笔也能手动标记已回收/放弃。
- **检测更少误杀**：多章问题只要有一章原文能对上就保留，并标「证据部分」；问题获得稳定 id，报告对比按 id 配对，保留最近 5 轮「解决/新增」历史；可把问题标记为「已人工处理」不再显示。
- **进度与字数护栏**：检测进度总量一次定死、不再回退；新增字数上限门禁（>1.35× 警告、>1.6× 错误）；修订提示改为保持原文 85%–115% 篇幅，超 1.2× 自动压一次。
- **可运维**：`npm run backup` / 设置页「立即备份」（自动保留最近 10 份）；写完自动抽台账可开关；删除项目会清掉残留的取消标记。
- **测试**：`npm test`（Node 原生 test runner，14 个用例覆盖补丁/证据/状态合并），`scripts/fix-check.mjs` 用假模型跑通「修复成功」和「引入新矛盾回滚」两条链路。

## v0.0.1.1 更新内容

- **全文检测改为“正文证据制”**：分段审校读正文节选，跨段线索先筛后回正文核对；每条问题必须给出涉及章节的逐章原文，找不到原句的问题直接过滤，不再拿摘要当证据。
- **问题指纹**：类型 + 关键实体/数值生成稳定指纹，报告对比、复检、修复队列都按指纹匹配；差异文案改为“不再出现 / 新发现 / 仍在”。
- **全部模型问题自动修复**：取消人工确认分类，所有带原文证据的问题都进入“一键修复全部”；修复提示内置通用跨章规则（数值/名称/物品/时间线），数值类自动补最早/最近账目，明确世界/副本切换不跨用旧值。
- **修复后只复检受影响范围**：向前 10 章、向后 3 章；复检状态改为“本次复检未再检出”，原文未改动会明确标出“修订未生效”。
- **新增数值台账**：按章抽取余额、收支和状态值，以最早余额为基线滚算；积分/寿命可一键按台账精确替换数字，百分比/倒计时只展示时间线。台账按正文 hash 缓存，不重写章节。
- **数据层**：新增 `ledger_event` / `ledger_extract_cache`，schema v4。

## v0.0.1 更新内容

- **工作台**：项目内统一侧栏，边写边看全书字数；生成任务在后台跑，切页 / 换标签不中断。
- **自动巡航**：按「写到第 N 章 + 全书目标字数」无人值守写作，内部每 10 章一批自动继续，目标持久化，可随时停止。
- **一键生成正文**：真正的 SSE 流式预览，文字逐字出现，预览框自动跟随到底部，向上滚动可回看。
- **追加章节**：目标章数不够时可继续往后加，自动补新卷骨架，已有卷纲 / 章纲不受影响。
- **全文检测**：本地结构检查 + 分段 LLM 连续性审校 + 全书摘要总检，报告持久化，按错误 / 警告 / 提示分级。
- **一键修复**：单条修复只改对应章节并做一次针对性验证，不重跑全书；批量修复把问题排成列表逐条处理，修完自动复检。
- **番外**：独立短篇，沿用主线世界观与人物声音，不影响主线卷纲、章节和字数统计。
- **封面生成**：支持 Pollinations（免费无 Key）与 Cloudflare Workers AI（FLUX.1 schnell，无水印），提示词由小说自动生成，可选二次元 / 国风 / 电影感 / 写实画风与文字海报构图。
- **模型身份**：分阶段模型增加「修复」身份，所有阶段默认选中通用身份，可一键全部恢复通用。


---

## 快速开始

**Windows 用户直接双击根目录的 `start.bat`。** 它会检查 Node / 依赖 / 端口，启动开发服务器，并在就绪后自动打开浏览器。

命令行等价写法：

```bash
node scripts/start.mjs              # 默认 3210，自动打开浏览器
node scripts/start.mjs --port=3211  # 换端口
node scripts/start.mjs --clean      # 清 .next 再启动（白屏/ChunkLoadError 时用）
node scripts/start.mjs --no-open    # 不自动开浏览器
```

手动方式（想自己控制终端时）：

```bash
npm install
node scripts/verify-env.mjs         # 环境自检
node node_modules/next/dist/bin/next dev -p 3210
```

打开 http://localhost:3210 ，第一次会引导你去「设置」里填模型：

| 模板 | Base URL | 默认模型 | API 格式 |
|---|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` | OpenAI Chat |
| 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.6` | OpenAI Chat |
| OpenAI | `https://api.openai.com/v1` | `gpt-4.1-mini` | OpenAI Chat |
| **NVIDIA NIM** | `https://integrate.api.nvidia.com/v1` | `nvidia/nemotron-3.5-bolt-e4b` | OpenAI Chat |
| Ollama 本地 | `http://localhost:11434/v1` | `qwen3:8b` | OpenAI Chat |
| Anthropic Claude | `https://api.anthropic.com/v1` | `claude-sonnet-4-5` | Anthropic Messages |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `gemini-2.5-flash` | Gemini generateContent |
| OpenRouter | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4.5` | OpenAI Chat |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3.2` | OpenAI Chat |
| OpenCode Zen | `https://opencode.ai/zen/v1` | `deepseek-v4.1-flash-free` | OpenAI Chat（免费模型） |
| 自定义平台 | 任意 | 任意 | 四选一 |

OpenCode Zen 内置一批免费模型。选中 OpenCode Zen 后点「拉取可用模型」，默认只显示免费模型；取消「只显示免费模型」可查看全部模型。选择付费 Claude / Gemini / GPT 模型时，会自动切换到对应的 Anthropic Messages / Gemini / Responses 协议。

「自定义平台」可以接任意端点：选 API 格式（OpenAI Chat / OpenAI Responses / Anthropic Messages / Gemini），填 Base URL、模型名，按需修改认证方式、聊天路径、模型列表路径和额外请求头。保存后会出现在左侧「已保存的自定义平台」里，可以保存多个并随时切换；每个平台按 Base URL 独立保存 Key。Azure 这类非标准路径的端点也能接：Base URL 填到 `/openai/deployments/部署名`，聊天路径填 `chat/completions?api-version=...`，认证选 `api-key`。本地或无鉴权网关可以把认证设为「无鉴权」，不填 Key 也能用。

四种格式都支持非流式和 SSE 流式；JSON 指令被上游 400 拒绝时会自动去掉并重试一次。不支持流式的端点可以在自定义平台里关掉「流式」，会退化成一次性返回。

**NVIDIA NIM** 是聚合端点，一个 Key（`nvapi-…`，来自 build.nvidia.com，免费档约 40 RPM）能调一批开源模型。**目录变动很快**（实测已有一半模型退役），所以设置页提供了「拉取可用模型」按钮现查，别照文档手打。

近期实测在架的对话模型：

| 模型 | 说明 |
|---|---|
| `nvidia/nemotron-3.5-bolt-e4b` | 默认，最快（短任务约 4s），适合总览 / 章纲 |
| `moonshotai/kimi-k3.1-pro` | 中文长文手感好；全量 2400 字/章实测 3/3 过门禁，但慢（约 8.6 分钟/章） |
| `z-ai/glm-5.3-flash` | 智谱系，中文稳；推理型，超时风险高 |
| `minimaxai/minimax-m3.1-flash` | 中文对话自然；推理型 |
| `nvidia/nemotron-3-ultra-550b-a55b` | 英伟达旗舰，推理强 |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 快，适合批量章纲 |
| `stepfun-ai/step-5-preview` | 阶跃，中文可用 |

> 三个坑，都是实测踩出来的：
> 1. **模型退役返回 410**（`The model 'X' has reached...`），跟 Key 无关——同一个 Key 换模型就好。
> 2. **推理型模型会吃掉 token 预算**。`kimi-k3.1-pro` 回答一句话就花 631 个思考 token；给 4096 上限让它写 13 块 JSON，会出现「finish_reason=length 但正文为空」。本项目的处理：各阶段上限提到 8192，并把这种情况报成明确错误而不是静默失败。
> 3. **并非每个模型都接受 `response_format`**。首个请求带 JSON 模式被 400 拒绝后，会自动去掉该参数重发一次（`scripts/llm-check.mjs` 专门测这条）。
>
> 实测速度（同一段 1200 token 的 JSON 任务）：`nemotron-3.5-bolt-e4b` 4.4s ✓、`minimax-m3.1-flash` 51s 无正文、`mistral-large-4-1t-a52b` 90s 超时、`kimi-k3.1-pro` 生成 13 块需 5 分钟以上。
>
> 诊断工具：`node scripts/probe-model.mjs` 逐个探测并标出「可用 / 存活(需有效Key) / 已退役」。410/404 是模型退役，401/403 是鉴权失败（说明模型还活着）。

设置页下方还有「分阶段模型与身份（可选）」：总览、开篇方案、全书大纲、卷纲、章纲、正文、章节摘要、去 AI 味、修复、开篇契约、题材风向、立项推荐共 12 个阶段可以分别指定模型；留空即使用主线模型，下拉框可直接选当前供应商的模型，模型列表变了就点「拉取可选模型」。

每个阶段都可以选身份模板或手填「身份/职责」（最多 800 字）。**所有阶段默认选中各自的「通用」身份**；模板按「策划 / 结构 / 写作 / 编辑 / 审校」分类，频道与题材保持中立，生成时按项目设定的频道、题材、目标读者自动适配，不写死某个平台或男频/女频。改了某个阶段后想全部恢复，点「全部设为通用身份」再保存即可。

「修复」阶段用于全文检测的一键修复和章节页的「按建议修改」，默认是「通用 · 修复编辑」（只修列出的矛盾、最小改动），也可以换成「保守 · 只改冲突句」。

身份会以 `【角色/职责】…` 注入该阶段第一条 system 消息。例：章纲「细纲编辑，只排章纲；每 2 章一个爽点，连续 3 章断章不同」；正文「连载作者，只写正文；对话 30%–55%，章末断章，禁止标题/总结」。模型服务范围被收窄后，输出会稳定很多。

### 题材契约（贯穿全文）

8 个内置题材都有完整定义：玄幻升级、都市系统、仙侠剑修、历史权谋、科幻末世、古言宅斗、现言甜宠、幻言快穿。定义包含读者承诺、结构节奏、硬要求、常见雷区和变体，不只是「单元剧」「爽点密集」这种一句话。

生成时会把【题材契约】注入总览、开篇方案、卷纲、章纲和正文；正文编辑器的「上下文」页签里也能看到这一段。新建项目页的配方卡可以展开「题材定义」查看全文。

### 34 个实时分类

`src/core/recipes/categories.ts` 覆盖番茄实时分类的 34 个分类，每个都有定义、常见套路、雷区和分类特有爽点。选中实时分类后，向导底部会显示完整定义；即使没有内置配方，总览 / 卷纲 / 章纲 / 正文也会用这份定义兜底。

向导的选项也做了扩展：

- 开局灵感从 3 条扩到 5 条，支持「随机换一个」，生成时明确禁止照抄。
- 主角原型 18 个 + 自定义输入；内置配方另有 2 个题材专属主角种子，点一下填完欲望/缺陷/底线。
- 每个配方 4 个金手指选项，强制展示代价；爽点混入配方和分类特有选项，也支持自定义。
- 第 6 步「确认立项」显示完整立项摘要，可直接跳回改方向 / 主角 / 金手指 / 爽点。

正文编辑器和章纲列表都会显示「生成于 2026/11/18 21:30」。时间取自最近一次 `chapter_version.source='gen'` 的创建时间；手工保存显示的是最后更新时间，不会冒充生成时间。

填完点「测试连接」，8 token 就能确认通不通。也可以不用界面，直接给环境变量：

```bash
NOVEL_LLM_BASE_URL=https://api.deepseek.com/v1 \
NOVEL_LLM_API_KEY=sk-xxx \
NOVEL_LLM_MODEL=deepseek-chat
```

---

## 主流程

```
立项 6 步 → 总览 13 块（逐块确认）→ 提交物化 → 开篇方案（确认关）
        → 黄金三章 → 体检 / 去AI味 → 抽取开篇契约
        → 全书大纲 → 卷纲（逐卷）→ 章纲（10 章一批）→ 正文
        → 全文检测 → 数值台账（可选）→ 单条 / 批量修复 → 番外 · 封面 · 导出
                     ↘ 自动巡航（写到第 N 章 / 目标字数，后台继续）
```

三条设计原则：

1. **编排权在用户**——没有「一键跑到底」。中枢上的每张卡都是一个可单独调用的能力。
2. **草稿区与正式区分离**——总览、开篇方案、章纲都要显式确认才落库。
3. **正文是 canon 的最高优先级**——黄金三章先于大纲存在，所以是**大纲适配正文**，不是正文追大纲。

全书大纲与卷纲是两个独立阶段：全书大纲只出书级内容（一句话故事、主题、结局方向、三幕、卷骨架、伏笔计划，以及读者承诺、核心冲突、主角弧、世界赌注、情感线、开篇承诺、中点/高潮/最低谷、角色弧、势力、支线、转折点、力量/资源推进、节奏计划、全书禁忌），卷纲逐卷生成（本卷目标、核心冲突、关键节拍、卷末高潮与代价、压力升级、卷末状态，以及本卷赌注、支线推进、关系变化、力量变化、新设定、节奏、禁忌、下一卷交接）。重新生成全书大纲会清空现有卷纲，需要逐卷重生成；只有全书只有一卷时，生成全书大纲会自动补上这一卷的卷纲。

开篇方案确认后，开篇页可以直接串行生成缺的第 2、3 章：实时流式正文、可中途停止，已写部分会保留；三章齐了可一键抽取开篇契约。

---

## 工作台与自动化

项目内是统一工作台：左侧常驻导航 + 全书字数（5 秒刷新）+ 后台任务指示器；所有生成都跑在后台任务里，切页、换标签不会中断，回来会自动接上进度。

### 写作目标与自动巡航

章纲页的「自动巡航」按两个目标工作：

- **写到第 N 章**：内部每 10 章一批，写完一批自动继续下一批，不要求你守在电脑前；
- **全书目标字数**：设了字数目标就与章节目标同时生效，先到先停。

目标保存在 `app_config`（`writing_goal:<projectId>`），下次打开页面自动恢复。缺章纲、缺卷纲、跨卷都会自动补齐；可随时停止，已写正文保留。目标可以只设章节、只设字数，或两个都设。

### 追加章节

总章数不够时，在自动巡航卡片里填「追加 N 章」并点「追加章节」：

- 更新 `target_chapters`，为新增区间生成新的卷骨架；
- 已有卷纲 / 章纲 / 正文不受影响；
- 新卷的卷纲和章纲会在写到对应章节时自动补齐。

### 全文检测

「质检 → 全文检测」分三步：

1. **本地结构检查**：缺章、残章、有正文没章纲、卷区间空档、到期未回收的伏笔；
2. **分段正文审校**：每 6 章一段，把每章的摘要（仅定位）和正文开头 1000 字 + 结尾 700 字交给模型，检查人物、时间线、能力/物品、设定、章纲兑现；
3. **跨段线索核对**：先用一句话摘要筛出可疑章节对，再回正文节选逐条核对，确认后才计入。

每条模型问题必须给出 `evidence`：涉及几章，就要有几章的原文原句；找不到原句、只靠摘要转述或模型臆测的问题会在入库前过滤，并在页面显示“已过滤 N 条”。检测会读取书名、频道/题材、主线和题材契约，明确写出的世界/场景切换不算矛盾。分段超时会自动重试一次；仍失败的段会提示“X 个分段失败，可能漏检”。报告保存在本地，每份新报告会和上次按指纹对比，显示 **不再出现 / 新发现 / 仍在**。

### 一键修复

报告里每条「模型审校」问题右侧都有「修复这条」；所有带原文证据的问题都进入自动修复，不再区分“需人工确认”。

- 单条修复只改这条涉及的较晚章节，以较早章节/同类指标历史为基准，修完做一次针对性验证，不重跑全书；
- 批量修复按章节归组，同一章的多条问题合并为一次修订；修前会检查问题引用的原文是否还在，前序修订已经改掉的条目自动跳过，避免拿过期矛盾去改下一章；
- 修复提示内置通用跨章规则：数值/资源/等级/倒计时按同世界/副本最早值滚算，人名按最早/多数一致叫法统一，物品数量按最早状态或最后一次消耗统一，时间线按最早顺序修正；数值类会自动补最早 3 章和最近 3 章的同指标账目；
- 批量修复结束后只复检被改章节、相关章节及向前 10 章/向后 3 章的范围，不再无条件重跑全书；队列状态为“未再检出 / 仍存在”，原文没改动会标“修订未生效”。

缺章、卷结构、伏笔到期这类结构问题无法靠改正文解决，会标成「结构问题」。所有修订都会存为新的正文版本，可回退。

### 数值台账

「质检 → 数值台账」是全文检测旁边的可选工具，专门处理“同一笔账在多章之间对不上”：

- 按章抽取余额、收支、结转和状态值（积分、寿命、融合度、清醒度、完整度、污染率、修正值、倒计时等）；
- 只统计**已经发生**的收支：价格、报价、确认框、`扣除X/小时`、百分比扣罚和“预计收益”不计入；
- 同一世界/副本内以最早明确余额为基线，按正文明确写出的收入/支出滚算，标出不一致的余额；
- 积分/寿命可以「按台账修正」：只替换对不上的数字，不重写章节、不调用模型，保存为新版本；状态值只展示时间线，不自动改写；
- 按章节正文 hash 缓存，正文没变的章不会重复抽取；台账过期或修正过的章会提示重新抽取。

### 番外

「正文 → 番外」可以按主题生成独立短篇：沿用主线世界观、人物姓名和近期进展，但不改变主线结局、不提前揭晓谜底，也不计入主线章节和字数目标。支持生成进度、实时预览、阅读和删除。

### 封面

「设置 → 封面生图」支持两种供应商：

- **Pollinations**：免费、无需 Key；
- **Cloudflare Workers AI**：FLUX.1 schnell，每日免费额度，无水印。

封面提示词由小说内容自动生成，可选二次元 / 国风 / 电影感 / 写实四种画风，以及文字海报 / 场景 / 人物三种构图（默认文字海报、无人物）。配置和测试都可以在设置页完成。

---

## 质量层

每章生成后自动跑 12 条硬门禁（纯规则、零成本）：

字数 / 前 100 字进冲突 / 改变局面的事 / 爽点密度 / 章末断章 / 对话占比 30–55% / AI 味 <8 处 / 无 >120 字段落 / 新专名 ≤3 / 设定一致性 / 单一视角 / 伏笔并发 ≤3

三个地方共用同一套口径：编辑器面板、生成后自检、MCP 的 `novel_check_chapter`。

编辑器右栏有「质量 / 上下文」两个页签。上下文页签列出这一章实际读了哪些材料、每段多少字与 token、缺了什么，并能展开完整提示词——纯规则组装，不调模型、不花钱。

**内置技能**：`webnovel-write` 与 `novel-writing` 的方法论文本已复制进 `src/core/skills/assets/`，按 H2 切成 55 个小节，各 stage 只取需要的几节（`craft.md` 11 节，写一章只用 4 节约 900 字），避免挤占正文预算。

---

## MCP：把能力交给外部 agent

```bash
# Claude Code
claude mcp add novel-generator --scope user -- node "<项目路径>/src/mcp/server.ts"
```

或手写配置（Claude Code / Claude Desktop / Cursor 通用）：

```json
{
  "mcpServers": {
    "novel-generator": {
      "command": "node",
      "args": ["<项目路径>/src/mcp/server.ts"],
      "env": { "NOVEL_DB": "<项目路径>/data/novel.db" }
    }
  }
}
```

WorkBuddy 用 `~/.workbuddy/mcp.json`（注意不是 `.mcp.json`），写完要在连接器管理页「自定义连接器」点**信任**才生效。

**9 个工具**

| 工具 | 作用 |
|---|---|
| `novel_ping` | 自检：版本 / dbPath / 项目数。装完先调它 |
| `novel_create_project` | 从零建项目并一次填完 6 步立项、直接确认 |
| `novel_list_projects` | 项目列表与完成度 |
| `novel_generate_stage` | 通用执行：overview / opening.plan / outline / chapter.outline / chapter… |
| `novel_get_chapter` | 读正文 + 章纲 + 摘要 + 体检 |
| `novel_update_chapter` | 写正文（永远新增版本） |
| `novel_check_chapter` | 跑 12 条门禁，**不调模型、不花钱** |
| `novel_deslop` | 去 AI 味，返回前后指标对比 |
| `novel_export` | `md` / `txt` / `skill-bundle` |

> 原计划 8 个，实测发现少了「建项目」这一环，外部 agent 无法从零开始——生成类工具都假设项目已存在。因此补了 `novel_create_project`。

`novel_generate_stage` 会先过依赖门禁：前置没完成返回 `GATE_BLOCKED` 并列出 `blockedBy`；带 `gateOverride: true` 可强制降级执行（会在 `stage_run` 留审计）。

**导出成 skill-bundle** 后目录是：

```
设定/世界观.md  设定/金手指.md  设定/人物卡.md
大纲/卷纲.md    大纲/章纲.md
正文/第001章-xxx.md
追踪/追踪表.md
```

可以直接用 `webnovel-write` 技能接着往下写。

---

## 命令

本机 `npm run <script>` 不可用，一律直接调二进制：

```bash
node node_modules/next/dist/bin/next dev -p 3210     # 开发
node node_modules/typescript/bin/tsc --noEmit        # 类型检查
node scripts/verify-env.mjs                          # 环境门禁
node scripts/build-skills-index.mjs                  # 重建技能小节索引
node scripts/quality-check.mjs                       # 质量层自测（13 项）
node scripts/diff-check-vs-python.mjs                # 与 novel.py 对拍（8 项）
node scripts/e2e-check.mjs                           # 端到端（24 项）
node scripts/hub-check.mjs                           # 中枢状态机（19 项）
node scripts/editor-check.mjs                        # 编辑器链路（7 项）
node scripts/mcp-check.mjs                           # MCP 通道断言（12 项）
node scripts/mcp-demo.mjs                            # MCP 实战演练（打印真实往返记录）
node scripts/llm-check.mjs                           # LLM 客户端行为（7 项，含响应体挂起超时）
node scripts/state-check.mjs                         # 状态卡抽取/合并/渲染（本地假模型）
node scripts/fix-check.mjs                           # 定点修复成功 + 回滚两条链路（本地假模型）
node --test tests/                                   # 单元测试（补丁/证据/状态合并，14 项）
node scripts/backup.mjs                              # 备份 data/novel.db（自动保留最近 10 份）
node scripts/probe-model.mjs                         # 模型目录探针（哪些还活着）
node scripts/model-benchmark.mjs                     # NVIDIA 全模型基准（独立 DB，不写主库）
node scripts/live-test.mjs                           # 真实模型跑一次 13 块总览（会花 token）
node scripts/ten-chapters.mjs <id> [start] [count]   # 连写 N 章（--outline / --outlines / --write）
node scripts/start.mjs                               # 一键启动：检查依赖/端口 + 自动开浏览器
start.bat                                            # Windows 双击启动
node scripts/dev-restart.mjs                         # 杀旧进程 + 清 .next + 重启
MSYS_NO_PATHCONV=1 node scripts/shot.mjs /projects/xxx shot.png   # 截图
```

`npm run` 可用的机器上，等价的 `npm run dev` / `npm run typecheck` / `npm run mcp` 也在 `package.json` 里。

验收脚本各自使用独立的 `data/test-*.db`（e2e / hub / editor / mcp），跑完即删，**不会碰 `data/novel.db`**。

---

## 出问题先看这里

**`ChunkLoadError: Loading chunk app/xxx/page failed`，或页面白屏但接口正常**

dev server 跑着的时候大幅改代码，它启动时建立的 chunk 清单就过期了，浏览器去请求已经不存在的文件就会 404。一条命令解决：

```bash
node scripts/dev-restart.mjs        # 默认 3210；也可以 node scripts/dev-restart.mjs 3211
```

它会杀掉占用端口的旧进程、删掉 `.next`、重新启动。**改完代码遇到白屏先跑这个，别急着怀疑代码。**

**编译很慢，日志里有 `Attempted to load @next/swc-win32-x64-msvc ... not a valid Win32 application`**

Next 的原生编译模块坏了（通常是依赖装到一半断掉），会退回 WASM，慢好几倍。重装即可：

```bash
npm install @next/swc-win32-x64-msvc@15.5.29 --no-save --no-audit --no-fund
```

正常时该文件约 148 MB（坏掉时只有一半）。装完日志里应该出现 `✓ Ready in 5.8s`，而不是一排 ⚠。

**模型报 410 / 401 / 403**

跑 `node scripts/probe-model.mjs`：410/404 是模型退役，401/403 是 Key 或权限问题。聚合端点的模型目录变动很快，别照文档手打模型名，用设置页的「拉取可用模型」。

---

## 技术要点

- **零原生模块**：数据库用 Node 22 内置的 `node:sqlite`，不需要 better-sqlite3 / Prisma。
- **中文检索必须 bigram**：SQLite 的 `unicode61` 分词器把连续汉字当成一个 token，`MATCH '"重生"'` 返回 0 条。索引时写「单字 + 相邻二元组」，查询只用二元组。
- **MCP 直跑 TS**：Node 22.18+ 的类型擦除，`node src/mcp/server.ts` 即可。代价是 `src/core` 里不能用 `enum` / `namespace` / 装饰器，相对 import 必须带 `.ts` 后缀。
- **stdout 是协议通道**：MCP 服务启动第一件事就是把 `console.log` 重定向到 stderr。

---

## 已知限制

- 模型需要在界面里配一次，没有内置任何 key。
- 全文检测 / 一键修复依赖模型审校，不同轮次的问题数和措辞会有波动；看报告里的「相比上次」比看绝对条数更可靠，结构类问题仍需人工处理。
- 长篇的 Story Bible 分层（T0/T1/T2）只做了初版：`world_digest` 永驻 + 开篇契约 + 上一章末尾，还没有向量检索。
- 单机单用户，没有登录与多设备同步。
- 生成需要联网（除非用本地 Ollama）。
