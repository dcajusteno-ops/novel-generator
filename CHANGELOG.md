# Changelog

## v0.0.6.10 - 2026-11-21

### markdown 清理

- 新增 `src/core/chapters/markdown.ts`：`stripMarkdownProse` 去标题/引用/列表/分隔线/代码围栏/表格/链接/成对强调标记，保留算术里的单个 `*`；`hasMarkdownArtifacts` 用于提示。
- `cleanChapterText`（生成/修订共用）与 trim 的 `cleanText` 都接上清理，模型输出带 markdown 时落库前即被去掉。
- 章节上下文新增铁律 22，明确禁止 markdown、章节标题、作者注。
- 新增单章清理 API `POST /chapters/:idx/clean` 与章节页按钮；新增脚本 `scripts/clean-markdown.mjs`（dry-run / --apply），每章写 repair 版本、可回滚，清理后重抽状态卡。
- 旧书扫描：120 章中 51 章含残留；副本上执行 51 章，汉字数不变、版本记录正确。

### 验证

- `tsc` 0 错、`node --test tests/` 79/79（新增 markdown 5 例）。

## v0.0.6.9 - 2026-11-21

### 场景配额写作与定点压缩

- 章节上下文注入每场景字数配额（章纲场景列表 ÷ 目标字数），写作时按场景分配，而不是只给整章目标。
- `trim.ts` 改为定点重写：只改超出配额 25% 以上的场景，按超出量排序，最多 3 次模型调用；不再逐场景全量重写、不再做第二轮整章压缩。
- 合稿校验：多场景同时改写导致的数字/专名丢失会从最后一次改写开始回退，直到损失在允许范围内；结尾收束判定兼容 `**` 等 markdown 强调符。
- 模型已把稿子压到 `hardMax` 以内、只是高于建议上限时，保留这次结果并交给门禁提示（不再原样退回）。
- 删段兜底上限由 12 段/25% 放宽到 20 段/35%，降到 `hardMax` 即停；仍只删整段，绝不切句。

### 实测

- 副本旧书：3,674 → 2,841（3 次调用 + 删 6 段）；3,851 → 2,819（3 次 + 删 2 段）；5,306 → 2,910（3 次 + 删 20 段）。
- `tsc` 0 错、`node --test tests/` 74/74。

## v0.0.6.8 - 2026-11-21

### 结算算术对平

- 新增 `src/core/continuity/settleArithmetic.ts`：
  - `planArithmeticRepair(projectId, chapterIdx, db)`：只在同一指标、本章有明确 transition 时，按「上章末余额 + Σ(终值 − 起值)」推算期望余额，产出要改的余额句。
  - `applyArithmeticRepair(...)`：走 `applyPatches` 写 repair 版本；find 不足 6 字或全文不唯一时扩到所在整句/前后窗口，仍不唯一则跳过。
  - 期望为负且指标不可为负（积分/寿命/融合度/清醒度/意识稳定性/完整度/污染率）时不动。
- `settleChapter` 流程改为：抽状态 → 对契约/规则 → **先尝试算术对平** → 复抽状态 → 若清零则 `settled`（不再调用模型）；仍有偏差才走句子级补写；补写失败只回滚补写，保留已验证的算术修复。
- 规则补缺：`verifyArithmetic` 现在会报「同章 transition 终值与另一余额句不一致」，此前 transition 分支直接重设基线导致漏报。

### 验证

- 副本注入「余额：100 → 50」+「当前积分：30」：结算 `settled`，2 处算术对平、版本 +1、0 次补写调用；正式库未改。
- 测试：`tests/settleArithmetic.test.ts` 4 例、`tests/arithmetic.test.ts` +1 例；`tsc` 0 错、`node --test tests/` 73/73。

## v0.0.6.7 - 2026-11-21

### 叙事性矛盾的生成端约束

- `chapterContext` 铁律新增第 21 条「输出前自检」：人名/称呼、已丢失物品、数字、任务结算、时间说法与倒计时——把问题挡在生成端，不靠事后 LLM 检测。
- 新增 `src/core/continuity/timeAudit.ts`：解析「次日 / 三日后 / 半个时辰后 / 一炷香 / 一盏茶 / 几小时」并换算秒数，跨章比较倒计时实际消耗；只在差值到 3 倍以上时报 warn（`type: "时间线"`），并接入 `verifyContinuity`（规则模式与写作后自检都会用）。
- 说明：动机、信息越界这类冲突仍无法用规则判定；本版只保证「时间口径」和「已登记事实」不再静默漂移。

### 工程欠账

- `GET /api/projects/:id`：项目摘要 + `counts {chapters, written, words, needsReview, volumes}`（此前 405）。
- `GET /api/projects/:id/chapters?from&to`：轻量章节清单（索引、字数、状态、版本、结算状态），不返回正文（此前 404）。
- `pruneChapterVersions(projectId, chapterIdx, keep=40)`：每章只留最近 40 个版本；写入、修订、压缩、定点修复后触发，避免 `chapter_version` 无限增长。
- 测试：新增 `tests/timeAudit.test.ts` 3 例、`tests/versions.test.ts` 2 例；`tsc` 0 错、`node --test tests/` 68/68。

## v0.0.6.6 - 2026-11-21

### 卷契约闸门（不再静默带着错误基线写章纲）

- 新增 `volumeContractBlockers(projectId, from, to, db)`：按区间取覆盖的卷，若 `outline_contract.status = 'error'` 则返回卷号与具体错误（收支不平、阶位倒退等）。
- `POST /outline/chapters` 在真正生成前检查：有错误时返回 409 `CONTRACT_UNBALANCED`，消息带每一卷的原因；body 传 `force: true` 可跳过（页面会先弹确认框，说明「建议先重新生成该卷」）。
- 自动巡航 `runAutopilot` 遇到同样情况返回 `reason: "blocked"` 并写明卷号，不继续生成。
- 实测：8 章样书第 1 卷两处收支不平 → 接口 409（含 `「积分」卷内收支不平…`）；无头浏览器真实点击「生成这一段章纲」弹出确认框，取消后任务未启动。
- 新增 `tests/contract.test.ts` 3 例（覆盖区间拦截、区间外放行、契约恢复 ok 后放行）。
- `tsc` 0 错；`node --test tests/` 63/63。

## v0.0.6.5 - 2026-11-21

### 压缩：按场景重写 + 确定性删段兜底

- `trim.ts` 从「整章压缩」改为「按场景重写」：超长章切成约 1100 字的场景块，按目标比例逐场景重写（保留场景目标、事件顺序、数字、专名与本场景结尾），合并后再统一校验；模型不配合时最多两轮。
- 新增确定性兜底 `pruneParagraphs`：只删整段，删后仍须满足「每个数字至少保留一次、专名仍出现、结尾有收束标点、不低于下限」；优先删重复段落与纯描写，单章最多删 25%（上限 12 段）；绝不切句子、不截半段。
- 实测第 7 章 3,249 → 2,379 字（hardMax 2,700，persist 落库为 repair 版本、状态 needs_review）：7 次场景改写 + 保守删除 12 段；原稿在版本历史里可回滚。
- 新增 `tests/trim.test.ts`（可删到区间；删不够时返回原文，绝不切句子）。

### 检测：沿续 / 新检出分开计数

- `AuditReport.counts = { total, carried, newFound, resolved }`；检测页显示「本轮 N 条：沿续 X · 新检出 Y · 上轮已消失 Z」，不再只看总数波动。
- `dedupeAuditIssues` 增加「同类型 + 同一组数字 + 章节相交」的直接合并，措辞变化不再算成新问题；证据合并去重。
- `tsc` 0 错；`node --test tests/` 60/60。

## v0.0.6.4 - 2026-11-21

### 章节页：规则自检一键修复

- 章节详情 `GET /chapters/:idx` 返回 `ruleIssues`；「质量」页签顶部新增「规则自检」卡片，列出本章确定性冲突并提供「一键修复本章规则冲突」。
- 新 API `POST /chapters/:idx/rules/fix`：同步执行，不整章重写，逐条走 定位→打补丁→复检→失败回滚。
- 规则类问题的复检改为**重跑规则**（0 次模型调用），而不是让模型判断是否解决；判定标准是「同类冲突在本章消失」。补丁把数值改成负数、或规则复检仍报同类冲突，一律回滚并注明原因。
- 实测（8 章样书）：第 7 章「105/75 无过程」一键修复成功（75→105，写 1 条 repair 版本，规则清零）；第 1 章两条冲突（负余额、0/10/-35 无过程）均被规则复检或负数保护回滚，正文与版本未变，保持 needs_review。
- `tsc` 0 错；`node --test tests/` 55/55。

## v0.0.6.3 - 2026-11-21

### 保存时规则自检与「设定一致性」门禁

- `PATCH /api/projects/[id]/chapters/[idx]` 保存后立即跑确定性规则（数值算术、负数/同章双余额、物品复得、任务重复、别名冲突、倒计时），返回 `ruleIssues`；章节页提示「规则自检发现 N 处冲突」并给首两条摘要。
- 门禁 10「设定一致性」不再永远 skipped：`buildGateContext` 为本章计算规则冲突，有 error 级冲突即 fail（level=error）并在 detail 列前三条；无规则数据时退回专名核对，仍无数据才 skip。
- 影响：`POST /chapters/[idx]/check` 与所有重新体检入口都会在确定性矛盾存在时判 fail，章节保持 needs_review；不调模型、毫秒级。
- 单测：`tests/gates.test.ts` 增 2 例（有冲突 fail 并列冲突、无冲突 pass 且注明已自检）；全套 55/55。
- 实测（8 章样书）：第 1 章 2 处、第 7 章 1 处，门禁 10 均正确 fail 并列出原文冲突。

## v0.0.6.2 - 2026-11-21

### 快速规则检测（可选模式，0 次模型调用）

- runAudit 新增 `mode: "full" | "facts"`：facts 模式只跑确定性规则（verifyContinuity 的数值算术、物品复得、任务重复、别名冲突、倒计时、负数/同章双余额）加本地结构检查，不调用模型。
- POST /api/projects/[id]/audit 接受 `{mode}`；检测页新增「完整检测 / 快速（规则检测）」下拉，报告标注 `mode:"facts"` 并显示提示条。
- 实测（8 章样书）：快速 0 次调用 / 约 1 秒 / 5 条 error，连跑 3 次结果一致；完整约 9 次检测调用 / 17–22 条。
- 过程记录：曾实现「模型看摘要找候选 + 读相关章确认」的 2 次调用方案（factReview.ts），可出 6 条真问题，但 3 次重跑 2 次候选为空，稳定性不达标，已回退删除。
- tests/factAudit.test.ts 增至 5 例；全套 53/53。

## v0.0.6.1 - 2026-11-21

### 事实账本对账

- 新增 src/core/continuity/factAudit.ts：人物别名冲突（warn）、物品 destroyed/lost 后复得且无找回文案（error）、同一任务多章 done 且无重新开启（error）；id 为 `fact-<sha1>`。
- persistState 增加物品名归一（包含关系 + 个体编号豁免），减少「同一件东西写成两件」。
- `verifyContinuity` 合并事实对账；新增 `tests/factAudit.test.ts`（4 例），全套 52/52。
- 实测：120 章老书 1 条真实物品复得；8 章样书 0 条（状态卡一致，剩余为叙事矛盾）。

## v0.0.6 - 2026-11-21

### 字数权威、开篇结算、事实登记、数值算术与成本合并

- 新增 `src/core/chapters/budget.ts`：`resolveChapterBudget` 统一字数来源（章纲 `word_budget` > 项目 `chapter_words` > 题材策略中值），`softMin=0.9t`、`softMax=1.15t`、`hardMax=max(1.35t, t+300)`；门禁与上下文、修订全部改用同一口径。
- 新增 `src/core/chapters/trim.ts`：超过 hardMax 时让模型整章压缩（stage `chapter.trim.<idx>`），程序校验字数区间、原有数字多重集、已出现专名、结尾收束；不达标保留原文并给出原因。新增 `POST /chapters/:idx/trim` 与章节页「字数预算」卡片；写作流程内置自动压缩。
- 门禁：字数下限改为目标 60%；上限 softMax=115%（fail/warn）、hardMax=135%（fail/error）；`revise.ts` 改为 85%–110%、上限 `min(max(before*1.2, 1.35t), hardMax)`。
- 开篇闭环：`opening/run` 要求开篇计划 confirmed 且黄金三章章纲齐全，写完 1–3 章执行状态卡 + 章末结算；批量待结算把「从未结算」的章计入。
- schema v10：新增 `story_fact`（person/item/task）；book 契约新增 `people`、`tasks`，chapter 契约新增 `taskProgress`；`syncStoryFacts` 从总纲与章纲同步，写作注入【全书事实】并新增铁律 19；结算核对物品状态与任务完成。
- 新增 `src/core/continuity/arithmetic.ts`：按「上章余额 + 本章带符号收支 = 本章余额」核对，差异 >1 报 error；transition 起值接不上也报；verify 合并该规则。倒计时倒走由 warn 升为 error（RESET 豁免）。
- P1：伏笔 payoff 要求本章正文实际写到该伏笔（2 字片段宽松匹配），只排章纲不提前回收；`writeChapter` 写完即回放伏笔动作。检测去重按「类型+章节+数字+引号实体」事实签名合并并 union 证据。
- P2：新增 `src/core/chapters/digest.ts`，摘要与状态卡合并为一次调用（失败回退原来的两次）；跨段核对每 3 条线索合并一次，prompt 改为逐条核对。
- 测试：新增 `tests/budget.test.ts`、`tests/arithmetic.test.ts`，扩展 gates 字数上下限；全套 48/48；tsc 0 错。

### 实测（8 章样书，2026-11-21）

- 开篇 1–3：5,711 字（1.27×，上一版 2.98×），结算 2 clean / 1 unresolved。
- 正文 1–8：17,394 字，单章 1,652–3,249；6 章触发压缩，5 章压回区间，第 7 章模型拒绝继续删减、保留原文并标记。
- 检测 22 error / 0 warn（同架构两跑 9–22 波动）；调用 78 次。
- 结论：字数与开篇结算明显改善；压缩与调用成本仍受模型配合度限制。

## v0.0.5.7 - 2026-11-21

### 连续性健康汇总 + 结算历史 + 单章生成结算

- 新路由 `GET /api/projects/:id/health`：已写章数/字数；结算计数（clean/settled/unresolved/skipped/unsettled，pending=unresolved）、最近结算时间；最近检测 errors/warnings/unverified；三层契约 error/stale 数；待审阅章数。全部只读、不调模型。
- 工作台侧栏新增「连续性健康」卡片：结算待处理 / 检测错误 / 契约错误三个可点指标，加「已对平 X / N 章 · 待审阅 M 章 · 上次检测」，10 秒刷新。
- `chapters/[idx]/generate` 写完正文后补 `settleChapter`（摘要 → 状态卡 → 结算），与批量/巡航一致；进度消息显示结算结果。
- schema v9：新增 `chapter_settle_run`（每次结算留一条，保留最近 20 次/章，`idx_settle_run`）；`saveSettleResult` 同步写历史并裁剪；`getSettleHistory` 供章节页读取。
- 章节页结算卡片新增「结算历史（N）」折叠列表（时间 · 状态 · 备注）；`GET /chapters/:idx/settle` 返回 `history`。
- 测试：`tests/settle.test.ts` 增「历史倒序 + 最多 20 条」，全套 35/35；tsc 0 错。

## v0.0.5.6 - 2026-11-21

### 批量重结算未对平的章节

- 新路由 `GET/POST/DELETE /api/projects/:id/settle`：GET 返回 `pending`（`chapter_settle.status='unresolved'` 且正文 >300 字）；POST 启动 `settle.batch` 后台任务逐章重跑 `settleChapter`；DELETE 取消。
- 章纲页「一键生成正文」卡片新增「结算待处理（N）」：数量来自 `GET /settle`（覆盖没有章纲的开篇 1–3 章），点击确认后跑任务，完成消息「结算完成：对平 X 章、补平 Y 章、待处理 Z 章、跳过 W 章」，按钮与计数自动刷新。
- 忙时保护：与 audit / audit.fix / autopilot / chapter / ledger.extract / state.rebuild / repair.all 互斥，返回 409。
- 验证：种 2 章 unresolved → GET pending [2,3] → POST task → done「对平 2 章」→ pending 空；CDP 驱动真实页面点击按钮，验证按钮渲染、确认、任务、notice、计数清零；测试种子已清理。

## v0.0.5.5 - 2026-11-21

### 结算状态在列表与详情里可见

- `src/core/outline/chapters.ts`：`getChapterOutlines` 左连 `chapter_settle`，每个 item 新增 `settleStatus`；章纲列表页对 `unresolved` 显示「结算待处理」徽标。
- 章节页结算卡片：偏差超过 4 条时提供「展开全部 N 处 / 收起」，替代原来的「还有 N 处…」。
- 验证：tsc 0 错、测试 34/34；截图确认列表徽标与展开链接渲染（临时种子数据已清理）。

## v0.0.5.4 - 2026-11-21

### 章末结算可见 + 手动结算

- schema v8：新增 `chapter_settle(id, project_id, chapter_idx, status, drift_json, note, updated_at, UNIQUE(project_id, chapter_idx))`；`settleChapter` 每次结束（clean/settled/unresolved/skipped）都落库。
- `src/core/chapters/settle.ts` 新增 `saveSettleResult` / `getSettleResult`；章节详情 `GET /chapters/:idx` 返回 `settle`。
- 新路由 `GET/POST /api/projects/:id/chapters/:idx/settle`：GET 返回上次结果 + 实时偏差（不调模型）；POST 同步执行一次结算（maxDuration 300）。
- 章节页「质量」页签新增「章末结算」卡片：状态、残余偏差（最多 4 条）、上次结算时间、「立即结算」按钮；未保存修改或正忙时禁用。
- 测试：`tests/settle.test.ts` 增「结算结果落库」用例（skip 也留记录；clean 落库为 clean/空偏差），总 34 项。

## v0.0.5.3 - 2026-11-21

### 章末结算（写时对账）

- 新增 `src/core/chapters/settle.ts`：`collectSettleDrift` 只读对账（章纲 `numbersAfter` 差值 + 单章规则 error），`settleChapter` 抽状态 → 对账 → 一次句子级定点补写 → 强制重抽状态复核。
- 对不平自动回滚：`restoreChapters` 还原正文/状态/版本号，删除过期 `chapter_state`，章节置 `needs_review`，note 写明残余偏差；对平后若原状态为 `needs_review` 且质量门禁不是 fail，恢复 `generated`。
- 接入 `chapters/batch` 与 `autopilot`：替换原来「只标 needs_review」的提示，完成消息新增「结算未通过 N 章」。
- 假偏差过滤：`正文未出现该数值` 视为状态卡抽取缺口（计数类/叙述性指标），不当正文矛盾处理，避免模型为补数字而编造。
- `getStateBefore` 对缺字段的旧状态卡做了容错（numbers/items/timeLeft/threads 缺失按空处理）。

### 验证

- `npx tsc --noEmit` 0 错；`node --test tests/` 33/33（新增 settle 4 例 + 假 LLM 回滚/成功 2 例）。
- 副本实测第 1 章同章余额 1250/1180/1280：结算补写 1180→1250，重抽后偏差 0，版本 +1。
- 假 LLM 集成测试：补丁没对平 → 正文/版本/状态卡全部还原并标 `needs_review`；补丁改对 → 保留补丁、版本 +1、偏差清零。

## v0.0.5.2 - 2026-11-21

### 数值链对齐（台账页）

- 新增 `src/core/continuity/chainPlan.ts`：按章收集积分/寿命的余额点，切连续段，以锚点章为准顺推/逆推应然余额；只改「章末余额」，章内更早的历史数值保持原样（避免编造剧情里没有的金额），缺章处断开不硬对齐。
- 新增 `GET/POST /api/projects/:id/continuity/chains`：GET 返回链视图；POST 返回方案，`apply:true` 时按章写回（每章 all-or-nothing，写 `chapter_version(source='repair')` 可回滚）。
- 台账页新增「数值链对齐」卡片：锚点选择、链表格（章末余额/本章收支/章内互斥）、方案预览、warnings、应用按钮。
- 定位加固：余额短句重复时自动扩到所在整句/更大窗口直到全文唯一；同一句复述多次逐处修改；有收支说明的多值不再判互斥。
- 中文数字提示：改阿拉伯数字后若正文仍有等值中文数字，提示人工同步。

### 验证

- `npx tsc --noEmit` 0 错；`node --test tests/` 27/27（新增 `tests/chainPlan.test.ts` 3 例）。
- 副本 `data/chain-test3.db` 实测 `{applied:3,rejected:0}`，再算 0 编辑；demo 第 1 章 1150/1180 → 1250/1280 并对齐中文数字「一千二百五」。

## v0.0.5.1 - 2026-11-21

### 测试中修复的真实缺陷

- 保存空正文会清空章节：PATCH 正文 <200 字直接 422；原章 >400 字时删除超过 60% 也拒绝，避免误操作丢稿。
- 状态卡丢弃中文数字：新增中文数字解析（一千二 / 四百五 / 两万五 / 一百零五），numberInQuote 同时校验阿拉伯数字与中文数字，契约对账不再瞎。
- 截断章节无法识别：新增门禁 14「章节完整度」（结尾必须有收束标点，error），审计本地检查新增「截断」问题；生成时若结尾未收束会自动补写一次。
- 截断章无法自动修复：fixAuditIssues 对「截断」走补完结尾（只追加 150–400 字，写 repair 版本可回滚）。
- 开篇 1–3 章没有状态卡：opening/run 两条分支写完后抽状态卡。

### 测试

- 单元测试 24 项（patch/audit/state/continuity/number/gates）。
- 新增 docs/test-report.md：全链路测试范围、API 实测、缺陷与已知风险。

## v0.0.5 - 2026-11-21

### 大纲期设定契约（schema v7）

- 新增三张表：`outline_contract`（book/volume/chapter 三层契约与校验状态）、`review_note`、`review_match`。
- 总纲生成附带 **book contract**：数值指标（起始/上下限）、力量阶梯、关键物品、主角名与别名、倒计时；校验失败回喂重试，仍失败则报错并展示原因。
- 卷纲生成附带 **resourcePlan**：本卷数值起止、收支明细、物品得失、阶位起止、倒计时；收支不平会标 error 但**不卡死整本**，作者可在大纲页回改后重新校验。
- 章纲必须输出 **stateAfter**：本章结束时的数值、物品状态、阶位、位置、剩余时间；缺字段直接打回重试；数值越界/越卷按警告处理，不阻断整批。
- 章节上下文新增【设定契约】段（全书契约 + 本章契约），写在状态卡之后；写作提示词要求落到契约值。
- 新增 `checkStateDrift`：写完章抽状态卡后与章纲声明值比对（容差 max(2%,100)），偏差置 `needs_review` 并提示。

### 生成管线自愈

- 总览生成拆成 core/world/cast 三批，单块超长按 zod 上限自动截断，整批失败显式抛错并附原因；模型直接返回数组的 factions/supporting 块自动包装。
- `callJson` 统一做 schema 容错：超长字符串/数组截断后校验，不再整块判死（卷纲/章纲等所有站点受益）。
- 卷数引导：卷数 = max(1, round(target/15))，每卷至少 3 章，避免短篇生成一堆单章卷。
- `findNextChapter` 支持「开篇三章有正文但无逐章章纲」，不再误判为待写章。
- 批量写作/自动写作连续两章门禁 fail 自动暂停并提示，不再带着 97/120 章 needs_review 一路写完。
- 手改保存、单章重写、单章重新生成后自动刷新摘要、状态卡、台账缓存与章节全文索引；正文落库同时写 FTS。

### 检测与连续性

- 分段检测由「每章头 1000 + 尾 700」改为头/中/尾抽样，每章最多 7000 字，长章盲区大幅缩小；分段大小 6 章 → 3 章。
- `mergeRuleIssues` 去重键加入描述中的数字，避免同章同类不同事实互相吞掉。
- 总览提交新增跨块一致性校验：主角名/金手指名必须出现在世界、力量体系、势力等块中，否则拒绝提交。

### 人工意见（意见一键定位修复）

- 章节页新增「意见」页签：输入自然语言意见 → 在前后各 2 章内切句编号 → 模型只选编号 → 定位结果列出原文与建议。
- 「一键修复」逐条走定点修补（补丁必须唯一命中、复检、失败自动回滚），结果状态 applied/reverted/failed 落库；支持忽略意见。
- API：`GET/POST /api/projects/:id/reviews`、`POST/PATCH/DELETE /api/projects/:id/reviews/:noteId`、`GET/POST /api/projects/:id/contracts`。

### 验证

- `npx tsc --noEmit` 0 错；`node --test tests/` 18/18。
- `scripts/e2e-novel.mjs` 从立项到导出跑通一篇 8 章短篇（总纲 13 块 → 开篇三章 → 卷纲 → 章纲 → 正文 → 检测 → 人工意见）。

## v0.0.4.2 - 2026-11-21

### 规则层二次收敛

- 同章「两个值」只对余额类（积分/寿命）成立；倒计时同章递减、百分比随剧情起伏不再报错。
- 负数改为「跨章负债上下文」判断：同章或此前 12 章内出现透支/负债说明且未结清时跳过。
- 正式库：规则问题 178 → 51，报告合并后 126 error / 17 warn / 18 info（LLM 121 error 为一次新检测结果）。

### 数据

- 第 10、12 章丢失的负号已补回（-42,300 / -103,840），与第 9、11 章的负债结算一致。

## v0.0.4.1 — 2026-11-21

### 规则层去伪阳性

- 负数不再无条件算错：`DEBT_RE`（负值/透支/欠债/负债/赊账/休眠模式/饥饿模式…）命中整章时跳过；《死局之囚》的负积分是作者明写的欠债机制，dry-run 21 处全部跳过、正文不改。
- 同章两个余额：只有中间没有收支/涨跌过程（`CHANGE_RE`）才报；百分比类指标（融合度/清醒度/意识稳定性/完整度/污染率）单调爬升/下降视为成长描写，不再报。
- 效果（正式库只读扫描）：数值类 error 62 → 13，规则层问题 137 → 89，报告 205 error → 149 error（未改正文）。

### 工具

- 新增 `src/core/continuity/numericNormalize.ts` + `scripts/numeric-normalize.mjs`：负数归一 dry-run 清单（默认不写库，`--apply` 才改），会自动跳过欠债设定。
- 新增 `scripts/rule-rescan.mjs`：只重算规则层并合并回已存报告，不重跑模型、不改正文。

## v0.0.4 — 2026-11-21

### L1 确定性连续性层

- 新增 `src/core/continuity/verify.ts`：负余额、同章双余额、倒计时倒走、物品毁后复得、阶位回退、地点瞬移六类规则检查；问题 `source: "rule"`、id 为 `rule-<事实键>`，同一条事实每轮 id 不变。
- `writeChapter` 写完即跑单章规则检查：命中 error 直接把状态置 `needs_review`，不等全书检测。

### L2 单一真相源（一次选边）

- 新增 `continuity_fact` 表（schema v6）与 `src/core/continuity/facts.ts`：`lockFact` / `applyLockedFacts` / `getAdjudicated`。
- 新增 `GET/POST/DELETE /api/projects/:id/continuity/facts`；检测页对数值/物品问题提供「以本章为准」，一次写入、回写正文、并标记该问题已裁决。
- 修复提示新增【作者已锁定的事实】段，数值与物品以锁定值为最高优先级。

### L3 独立复核

- 设置页新增「复核模型」：`GET/PUT /api/config/verify`，`verifySingleIssue` 用另一模型复核（stage `audit.verify2.*`）。
- `introducedHardConflict`：补丁把 积分/寿命/余额 改成负数时规则层直接回滚，不等复核模型。

### L4 稳定事实键

- `issueId` 改为「类型 + 章节 + 描述/建议数字」，去掉证据原文哈希；描述中的「第 N 章」不影响键。
- `autoRepair` 终检会合并规则层问题、过滤已裁决问题，并按开跑清单统计 resolved/retained/newFound。

### 测试

- 新增 `tests/continuity.test.ts`（规则检测、事实键稳定性、锁定回写、合并去重），`npm test` 18/18 通过。

## v0.0.3 — 2026-11-21

### 新功能：一键全书自动修复

- 新增 `src/core/repair/autoRepair.ts` 与 `POST /api/projects/:id/repair`（`DELETE` 取消）：后台任务依次执行「重建状态卡 → 全书检测 → 逐批修复 → 修复后终检」，默认最多 12 批、每批 10 条，连续两批零进展自动停止；进度写入 `generation_task`，页面刷新可续看。
- 检测页新增「自动修复全书」主按钮，完成后直接刷新报告并提示「解决 X / 回滚 Y / 跳过 Z，检测 A→B」。

### 定位精度

- 数值类问题改用「编号候选句 + 只回数值」：模型不回原文，程序按数字 token 替换，保留千分位/时钟格式；积分、寿命负数直接拒收。
- 普通问题补丁定位失败时自动降级为「编号候选句 + 整句替换」（`sentenceFix.ts`），候选句由程序切分并打分，find 唯一性由程序保证。
- 补丁提示加入证据锚点、±8 章数值链、物品状态时间线；`issueScope` 会把描述里提到的「第 N 章」并入修复范围。
- 单条复检带上「本次修改」的前后句，减少深处改动看不到导致的误判；复检不过仍整组回滚。

### 数据安全

- 自动修复不调用 `applyLedgerFixes`，台账只做只读核对；修复全部写 `chapter_version`，可回滚。

## v0.0.2.1 — 2026-11-20

### 稳定性

- 补丁定位新增归一化回退：`find` 逐字匹配失败时，按「去空白 + 中文引号归一」再定位一次；同章补丁范围重叠直接拒收。
- 复检未通过的补丁改为整组回滚（此前会把未验证修改留在正文里，导致证据失效、问题被永久跳过）。
- 台账滚算：`balance` / `transition` 行之后以正文写明的余额重设基线，避免一次漏抽把后面所有章节带偏；`missed`（前面没抽到收支）与负数余额不参与自动改数。
- `applyLedgerFixes` 仍整批一个事务，改后清理该章台账缓存与状态卡。

### 脚本

- 新增 `scripts/repair-run.mjs`：`STAGE=state|audit|fix|rewrite|ledger|report|chain`，支持 `PROJECT_ID/FROM/TO/FORCE/FIX_BATCH/MAX_REWRITES`，`data/repair.stop` 可停；修复阶段按批进行，连续两批净增不为负即停，失败条目每轮最多尝试 2 次。
- 新增 `scripts/rollback-ledger.mjs`：按「数值台账修正」版本行恢复到上一版正文。
- 新增 `docs/repair-residual.md`：正式库执行记录与剩余人工待办清单。

## v0.0.2 — 2026-11-20

### 定点修补（替代整章重写）

- 一键修复改为逐条生成最小补丁：模型输出 `{chapter, find, replace}`，`find` 必须逐字存在且全文唯一；任一补丁校验失败则整组不应用，可带拒收原因重试一次。
- 补丁按位置倒序替换、整批一个事务；写正文时同步写 `chapter_version`（source `repair`）与 `chapter_quality`，状态置 `needs_review`。
- 修后定向验证：`resolved` 则解决；若新问题证据只出现在补丁后的文本里，判定“补丁引入新矛盾”，整组回滚并标失败。
- 需要补写场景/调序/跨太多章的问题不再自动整章重写，转为「待重写」，由人工确认后走整章重写按钮。
- 修复队列五态：已解决 / 仍存在 / 跳过 / 待重写 / 处理中；完成时给出统计。

### 状态卡（连续性事实层）

- schema v5：新增 `chapter_state`、`chapter_fact`。
- 每章写完后自动抽取数值、物品状态/归属、阶位、位置、倒计时、未解悬念、首次事实；所有数字/引文必须能在正文命中，否则丢弃。
- 生成下一章时注入「当前状态（以第 N 章末为准）」+ 近六章脉络，并新增铁律 18：数值/物品/阶位/时间以状态卡为权威基线，变化必须写明原因。
- 正文修改（定点修复/整章重写/台账替换）后旧状态卡自动视为过期；台账页新增「重建状态卡」，逐章可断点续跑。

### 伏笔与本地检查

- 新 `foreshadowSync`：按章纲 `foreshadow_ops_json` 回放 plant/advance/payoff，回收章自动 `paid_off` 并写 `foreshadow_event`；检测页「重算本地检查」只重算本地结构问题，不调模型。
- 新增 `PATCH /foreshadows` 手动标记已回收/放弃；伏笔并发门禁改为只看“本章及未来 5 章到期”，不再被全书所有 open 伏笔拖累。

### 检测与报告

- 多章问题只要有一章原文能核实就保留，标 `evidencePartial`；全部对不上才计入 `unverified`。
- 问题稳定 id（类型+章节+证据 sha1）；diff 优先按 id 配对；报告保留最近 5 轮 resolved/added。
- 可把问题标记为「已人工处理」，后续检测不再显示。
- 进度总量在开跑时定死（分段+跨段+候选上限），不再中途变大导致百分比回退。

### 字数与修订

- 门禁新增字数上限：>1.35× 目标警告，>1.6× 错误。
- 修订提示改为保持原文 85%–115%；首次结果超原文 1.2× 自动带“压回”指令重试一次。
- 写章链路：摘要失败重试一次并在进度/结果里显示累计失败数，不再静默。

### 运维

- `npm run backup`、设置页「立即备份」、`POST /api/admin/backup`；备份自动保留最近 10 份。
- 删除项目时清理 `audit_report`/`audit_ignored`/`writing_goal`/`job_cancel` 残留键。
- 写完一批章节后自动抽台账（可在台账页关闭）。

### 测试与兼容

- `npm test`：14 个单元用例（补丁定位/整组拒收/事务/回滚、证据三态、id 稳定与 diff、状态合并/过期/800 字截断）。
- `scripts/fix-check.mjs`：假模型验证“修复成功”与“补丁引入新矛盾→回滚”两条链路。
- 面向旧数据：schema 只加表（v5 幂等）；旧报告缺 id 读时补、缺 history 不显示；任何正文改动都留版本，可回滚。

## v0.0.1.1 — 2026-11-20

### 全文检测

- 分段审校改为读取正文节选（每章开头 1000 字 + 结尾 700 字），摘要只用于定位。
- 每条模型问题必须提供逐章原文 `evidence`；缺任一章原句、或原句无法在正文定位的问题在入库前过滤，页面显示过滤数量。
- 跨段检查改为“摘要筛查可疑章节对 → 回正文核对”，不再直接拿摘要产出问题。
- 问题增加稳定指纹（类型 + 关键实体/数值）；报告对比、去重、复检、修复队列按指纹匹配，diff 文案改为“不再出现 / 新发现 / 仍在”。

### 自动修复

- 取消“需人工确认”分类，所有带原文证据的模型问题都进入自动修复。
- 修复提示改为通用跨章规则：数值/资源/等级/倒计时按同世界/副本最早值滚算；人名按最早/多数一致叫法统一；物品数量按最早状态或最后一次消耗统一；时间线按最早顺序修正。
- 数值类修复自动补“最早 3 章 + 最近 3 章”的同指标账目，避免只跟相邻错误值对齐。
- 修前检查问题引用的原文是否还在，前序修订已改变原文的条目自动跳过；批量修复后只复检被改章节、相关章节及向前 10 章/向后 3 章。
- 复检状态改为“本次复检未再检出 / 仍存在”；原文未改动时标注“修订未生效”。

### 数值台账

- 新增「质检 → 数值台账」页面。
- 按章抽取余额、收支、结转和状态值（积分、寿命、融合度、清醒度、完整度、污染率、修正值、倒计时）。
- 只统计已发生的收支：价格、报价、确认框、`扣除X/小时`、百分比扣罚、预计收益不计入。
- 同一世界/副本内以最早明确余额为基线滚算，标出不一致项；积分/寿命支持按台账精确替换数字，不重写章节、不调用模型；状态值只展示时间线。
- 按章节正文 hash 缓存，正文未变不重复抽取。

### 数据与兼容

- schema v4：新增 `ledger_event`、`ledger_extract_cache`。
- 旧报告没有逐章原文证据，升级后需要先重新检测；旧问题不能自动修复。
- 现有正文、章节版本、审计报告、项目配置均保留。

## v0.0.1

- 首个可用版本：立项、13 块总览、开篇方案、黄金三章、全书大纲/卷纲/章纲、正文、自动巡航、质量门禁、去 AI 味、全文检测/一键修复、番外、封面、MCP 9 工具。
