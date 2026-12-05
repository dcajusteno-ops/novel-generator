# Changelog

## v0.0.45.0 - 2026-12-05

### 自动巡航收官

- 新增 `src/core/chapters/finale.ts`：`planFinale`（一次结构化调用，输入全书大纲结局方向 / 末卷收束任务 / 未回收伏笔 / 正典人物 / 最后一章摘要与结尾 1500 字）、`writeFinaleOutlines`（第 `target+1` 起落 `is_finale` 章纲，`hook_type=收官`，goal 以「大结局·」开头）、`markProjectDone`、`isLastFinale`、`finaleIdxs` / `finaleState`。
- `runAutopilot` 增加 `autoFinale`（默认开）与 `result.finale`：写完目标章数后判定收官；需要时推高 stopAt 继续写；全部写完把 `project.status` 置 `done`；大结局章纲被删时返回 blocked。
- 新增 `outline_chapter.is_finale`（schema v17）；章纲页新增「大结局」分组，工作台完成度按目标章数封顶并标注「另含 N 章大结局」。
- 门禁：`quality/gates.ts` 第 5 条「章末断章」在大结局章 `skipped`；`quality/context.ts` 与 `context/chapterContext.ts` 传入 finale 标记，提示词改成收束纪律（最后一章不许留悬念）。
- 收官判定超时 300 秒、最多 2 次尝试（此前 180 秒超时会表现为巡航「白跑」）。
- `extendChapters` 增加守卫：已有大结局章时拒绝追加中段章节。

### 参考样板库

- 新增 `style_sample` 表（schema v18）、`project.style_sample_id`、`outline_chapter.title` 列；旧库由 `addMissingColumns` 自动补列。
- `src/core/samples/parse.ts`（`cnNumber` / `arcNameOf` / `parseNovelTxt` / `sampleDigest`，副本归并把《番外 / 完结 / 终》并进上一副本、连续碎弧并成「短句组」）、`src/core/samples/profile.ts`（`styleProfileSchema` / `fallbackProfile` / `renderStyleProfile` / `titleRuleText`）、`src/core/samples/store.ts`（导入 / 绑定 / 提炼 / 画像读取）。
- 注入点：`outline/generate.ts`（全书大纲画像 + 硬规则 7b「角度贴画像、剧情原创」）、`outline/chapters.ts`（`chapterSchema` 增 `title`、硬规则 15、标题规则段）、`context/chapterContext.ts`（参考样书段，空段不注入）。
- 标题链路：`chapters/write.ts` 建章优先用章纲 `title`，清洗走 `cleanChapterTitle`。
- 新增页面 `/samples`；接口 `GET/POST /api/samples`、`GET/DELETE /api/samples/:id`、`POST /api/samples/:id/analyze`、`GET/POST /api/projects/:id/style-sample`；新建作品第一步可绑样书；TopNav 增「样板库」。

### 测试

- 新增 `tests/finale.test.ts`（收官章纲落库 / 未落字时重排 / 只认最大章号 / 置 done / 最后一章跳过断章门禁）与 `tests/samples.test.ts`（中文数字 / 副本命名 / 解析与副本归并 / 摘要不含正文 / 兜底画像与渲染 / 导入绑定链路 / 未绑定退回通用标题规则）。
- `npx tsc --noEmit` 干净，`npm test` 322 pass。

## v0.0.44.0 - 2026-12-03

### 阅读体验

- 手机阅读器新增「翻页方式」：滑动 / 翻页（横向分栏 + 点按或横滑翻页 + 页码），栏高按行对齐，页尾不再切掉半行。
- 四套主题改为整屏令牌，顶栏 / 抽屉 / 卡片 / 按钮一起换色；阅读区左右留白 28px。
- 章节标题统一清洗（去「第 X 章」、括号补充、句末或逗号收口），书架与阅读页两行截断。

### 标题重构

- 建章标题不再用章纲目标硬切 20 字，改用 `cleanChapterTitle`。
- 新增 `src/core/chapters/title.ts`：`retitleChapter`（auto/clean/model）与 `retitleRange`（分批 + `next/done`，模型路径 6 路并发，每批 12 章约 40 秒）。
- 工作台页头新增「一键改标题」：整本一次改完，带进度条与「停止」，中断后可从中断处继续；写作台「重构标题」与阅读页「改题」可单章重来。
- 新增 `POST /api/projects/[id]/chapters/[idx]/retitle` 与 `POST /api/projects/[id]/retitle`。
- 工作台「标题整理」面板、写作台「重构标题」、阅读页「改题」。

### 速度

- 人工保存 `derive` 默认 `background`：正文先落库即返回，摘要与状态卡后台补（430 章项目保存从 40 秒级降到毫秒级）。
- 手机同步：请求/响应超过 64KB 自动 gzip，超时 20s → 120s，回写每章后台派生、单次最多 60 章；430 章推送实测 0.9 秒；手机改一章回写实测 0.2 秒（原 45 秒）。

## v0.0.43.0 - 2026-12-03

### 阅读器：能看，也能直接改文

- 新增 `/read/:id` 沉浸式阅读页：宋体正文、段首缩进、四套主题（夜色 / 月白 / 羊皮纸 / 护眼绿），字号 / 行距 / 页宽 / 字体可调，设置与阅读进度存 `localStorage`；目录抽屉、`←/→` 翻页、`Esc` 关面板。
- 阅读页内可直接改正文并保存，走与写作台相同的人工保存链路。
- 新增轻量接口 `GET /api/projects/[id]/reader/[idx]`：只返回该章正文、标题、字数、版本，不再附带章纲 / 结算 / 体检结果。
- 人工保存规则抽成 `src/core/chapters/manual-save.ts`：`ManualSaveError`、`validateManualContent`（至少 200 字、400 字以上不许删到不足 40%）、`applyManualContent`（记 `chapter_version` source `manual`、状态转 `needs_review`、章纲转 `needs_resync`、可选连续性自检与派生数据刷新）。`PATCH /api/projects/[id]/chapters/[idx]` 改为调用它，返回结构不变。
- `TopNav` 在 `/read/*` 下隐藏；侧栏「正文」组新增「阅读模式」，写作台页头新增「阅读」，工作台「入口与导出」新增阅读器与手机同步入口。

### 手机阅读器：独立 APK，离线可读，局域网传书 / 收书

- 手机书格式 `novel-reader-book` v1：`src/core/phone/book.ts`（`buildPhoneBook` / `serializePhoneBook` / `parsePhoneBook` / `contentHash`）、`src/core/phone/diff.ts`（`planPull` 五态：一致 / 电脑改过 / 手机改过 / 双方都改 / 手机新增）、`src/core/phone/client.ts`（`normalizeTarget` / `pingPhone` / `pushBookToPhone` / `pullPhoneBook`，只允许内网与 loopback 目标）。
- 新增页面 `/projects/:id/mobile`（手机同步）：APK 下载、IP / 端口 / PIN 表单（`localStorage` 记住）、测试连接、推送、拉取对比与应用。
- 新增接口：`GET/POST /api/projects/[id]/phone/{book,push,pull,ping}`、`GET /api/phone/apk`。拉取写回逐章走 `applyManualContent`（单次最多 12 章，note「手机同步」），不满足门禁的章不写库并逐章回报。
- 新安卓工程 `android/`：纯 Android framework + WebView + 内嵌 `HttpServer`（`LocalServer`），无 Gradle、无第三方依赖；`BookStore` 用原子写 + `.bak` 存书，`importBook` 按 `baseHash` 合并（本地未改则覆盖、双方都改则保留手机版、`?force=1` 才强制覆盖）。
- `npm run android:build`：`android/build.mjs` 走 aapt2 compile/link → javac(JDK8, bootclasspath android.jar) → d8 → zipalign → apksigner，自签名 keystore 首次自动生成，产物 `data/android/novel-reader-<版本>.apk`。
- 手机端「局域网」开关关闭后电脑连不上（`403 LAN_OFF`），手机自己仍可离线阅读与改文。

### 质量

- 新增 `tests/manual-save.test.ts`（4 条）、`tests/phone-book.test.ts`（8 条）。
- 模拟器实测：推 13 章到手机 → 手机改第 1 章保存 → 电脑拉取识别「手机改过」→ 写回后 `word_count=1990`、`status=needs_review`、`chapter_version` 新增 v2/source=manual/note=手机同步。
- README 新增「十、阅读器与手机阅读」与安卓构建安装说明，已知限制里更新多端同步口径。

## v0.0.42.0 - 2026-12-03

### 自动巡航不再中途停下：字数目标改为「写满章节」优先，默认目标是全书总章数

- 字数目标新增生效方式 `wordsMode`：`soft`（默认）到数只提示、继续写满目标章节；`cap` 才是旧行为「到数即停」。老数据没有该字段，按 `soft` 处理，所以原来设了 100 万字上限的项目升级后会写完整本，不再停在约 100 万字。
- 巡航循环里的停机判断抽成纯函数 `wordGoalAction(wordsMode, targetWords, words, notified)`（`src/core/chapters/autopilot.ts`），带 3 条单测；soft 模式只提示一次，避免每章刷同一条消息。
- 字数目标 UI（`src/app/projects/[id]/chapters/page.tsx`）在字数输入框下新增「写满章节 / 到数即停」切换，随目标一起保存；超目标时显示「已超目标 · 继续写满章节」。
- 页面没保存过目标时，巡航目标默认改为全书总章数（原来是「下一章 + 9」——点开始只会写十来章就停在 reason=target，看起来像「不会写完整本」）。
- 到章数目标停下时，若目标章数小于全书总章数，结束提示会说明如何继续写完整本。
- `PUT /api/projects/[id]/goal`、`POST /api/projects/[id]/autopilot` 接受 `wordsMode`（`soft`/`cap`），非法值 422；写作目标 JSON 里持久化 `wordsMode`。
- README「写作目标与自动巡航」同步；新增 `tests/goal.test.ts`（6 条）、`tests/autopilot.test.ts`（3 条）。

### 本书知识库自动维护：写完一章自动同步，每 N 章自动抽取

- 新增 `src/core/knowledge/auto.ts`：`getKbAutoSettings` / `saveKbAutoSettings`（`app_config` 键 `kb_auto:<projectId>`）、`afterChapterWritten`、`maybeAutoExtract`、`runKbAutoSync`、`runKbAutoMaintenance`、`kbAutoState`。
- 默认开启（`enabled/sync/extract/autoApprove` 都为 true，`everyChapters` 10）：写完一章触发**增量同步**——`syncKnowledge` 新增 `SyncKnowledgeOptions.sinceTs`，六张来源表按 `created_at/updated_at > sinceTs` 过滤，实测全量 1865 条要 400ms 左右，增量只碰新行；同步指针存 `lastSyncAt = 开始时间 - 1`，避免并发漏行。
- 每写满「抽取间隔」自动跑一批 `extractKnowledge`（范围 `cursor+1 … min(已写, cursor+30)`），抽到的草稿默认直接 `confirmEntries` 转正史，并用 `chapterRange` 回填这批章节的引用统计；抽完写 `lastExtractAt / lastExtractChapter`。
- **首次启用不回抽历史**：游标未初始化时停在当前已写章，只从下一章开始自动抽；历史章节仍可用「从正文抽取」手动补。
- 自动抽取不抢巡航：写章时的钩子用 try/catch 吞异常，抽不到的积压由 autopilot 循环末尾（`maybeAutoExtract`）补一次；有 `knowledge.extract` 在跑时直接跳过。
- 新接口 `GET/PUT/POST /api/projects/[id]/knowledge/auto`：读状态、改开关与间隔（1–100，非法 422）、`POST` 立即维护一次（`runKbAutoMaintenance`：强制同步 + 有积压且配了模型就立刻起一批）。
- 知识库页新增「自动维护」卡片：四个开关 + 间隔输入 + 「立即维护一次」+ 状态行（已写章数、抽取到第几章、待抽章数、词条/草稿数、上次同步/抽取时间、当前为何没在自动跑）。
- 新增 `tests/knowledgeAuto.test.ts`（8 条）：默认值、间隔夹取、增量同步幂等与补新行、关闭后不写、首次游标不回溯、未配模型不启动、写章钩子同步人物；`tsc` 干净，全量测试 289/289。

## v0.0.35.0 - 2026-11-28

### 复读与拼接损伤：清洗器从「整行去重」升级为七步流水线

- `src/core/chapters/sanitize.ts` 新增并串起来：`normalizeStraightQuotes`（半角引号成对转全角）、`stripMetaMarkers`（清掉「第 X 章 / 第 X 卷 / 上一章 / 本章」这类稿务编号）、`sanitizeRealia`（现实专名改虚构代称）、`dedupeNearRepeatedParagraphs`（去标点的近似整行去重）、`collapseNearDuplicateParagraphs`（同一段落的改写变体只留最长一份，句子 Jaccard ≥ 0.5 或短段是长段前缀且 ≥ 24 字）、`collapseRepeatedShortLines`（短行连续复读折叠）、`dedupeSentenceLoops`（段内成环句）、`dedupeRepeatedSentences`（跨段重复句全章只留第一次）。
- 续写不再硬拼：`write.ts` 的 `joinContinuation(base, add, minOverlap = 24)` 按最长重合剪掉重抄的开头，替掉原来的 `full + "\n\n" + add`。
- 流式溢出保护：累计超过 `hardMax × 2.2` 就截停流、用已写内容走清洗与压缩（实测模型能把一章写成 19123 字符）。
- 门禁 26「复读」：逐字重复段、近似重复段、跨段重复句三种口径。
- 实测（《快穿：她靠还债成神》50 章）：157064 → 121064 字；逐字复读段 **732 → 0**、近似复读段 **797 → 0**、12 字以上跨段重复句 **38054 → 56 字**、语句破损 **19 → 0**、段间增长链 **20 对 → 0**。详见 `docs/repeat-repair-report.md`。

### 全文检测（连贯性检测）为什么「不好用」

- **真 bug**：`buildGateContext` 直接读库里的正文，而生成过程中库里是流式落库的**半成品**，于是复读门禁把每章都判成「重复几百段」。改为 `buildGateContext(projectId, chapterIdx, db, { text })`，写章时先落清洗后的最终正文再体检；`write / trim / deslop / patch / MCP / 质量检查接口` 全部传入待检文本。
- 检测健壮性：每段最多 3 次尝试（第 3 次改用 `auditText(content, 2600)` 缩文本）；`stats.failedRanges` 记录失败的章区间，页面提示「有 N 个分段检测失败（超时/接口错误）：第 X–Y 章，这几段里的问题本次没检出」，空结果不再显示成「全书没问题」。
- 门禁 8「超长段」从「>120 字即 error」改为「最长段 >300 字或 ≥8 段超长才 error，否则 warn」——原来 63 章里有 40 章被这一条判死，右栏红点失去意义；改后硬失败 44 → 23 章。
- 实测 50 章：45 错 4 警，**49 条真问题**（积分跳变、物品遗失、倒计时少 60 分钟等）。详见 `docs/continuity-detection-report.md`。

### 定点修复「修不成功」

- 五个坑一起修：负值保护把「把 500 改成 −100」这个唯一正确解挡掉；同一句在章内出现两次导致 `find` 不唯一；模型把负数写成正数；复检过严；`needsFullRewrite` 一律转人工。
- `numericEdit.ts`：新增基准值兜底（证据里同一个数值键的负数就是基准）、符号纠正、重复句 `all: true` 全替换、无补丁时带反馈重试一次；`fix.ts`：证据内负数放行、`numericConflictGone` 规则层复核（数值序列已对齐即算解决）、`withRetry` 对 `LlmError.retryable` 重试 2 次；`patch.ts`：`PatchProposal.all`。
- 实测：截图里「解决 0 / 仍存在 1」的积分矛盾现在能修成功（`done: 1`），抽样 8 条 5 成 3 败中，失败经修复后也可复现成功。

### 名词替换词表（全局 + 单本覆盖）与稿务编号

- 新表 `term_rule`（schema v16）：`source / target / tag / is_regex / enabled / builtin / priority / project_id`，`COALESCE(project_id,'')` 唯一；迁移时用 81 条内置代称播种（华为→华威、三星→三兴、微信→威信、京东物流→京西速运、奥迪→奥德、滴滴→嘀嗒……），之后以表为准。
- 新页面 `/settings/terms`「名词替换」：搜索、标签筛选、行内编辑、启用开关、正则 + `$1` 捕获、**作用域下拉（全局 / 某本书）**、本书改叫法、恢复内置默认、试改一段；接口 `/api/terms`（GET/POST/PATCH/DELETE + `/preview` `/reset` `/override`）。
- 生效链路：门禁 27「现实专名」、铁律 27（改写成音近虚构代称，不要写成「那台手机」这种泛称）、`sanitizeChapterText(raw, projectId)` 全链路透传（写正文 / 清洗 / 压缩 / 去 AI 味 / 番外 / 定点修复 / 清洗接口）。
- 稿务编号：`stripMetaMarkers` + 铁律 26（正文、面板、任务名里不许出现「第 X 章 / 第 X 卷 / 上一章」），卷纲块与节拍行的编号都标注为「给作者的稿务位置」。
- 实测：现实专名 **444 处 → 0**（64 章）；稿务编号 **0 处**；119 章按新词表回填 **0 改动**（幂等）；单本覆盖建删实测通过。详见 `docs/text-hygiene.md`。

### 章末结算 / 规则自检「有概率触发」

- 任务连续章都标 `done` 视为同一次完成的重复登记（`countRuns(chapters) < 2` 不报），只有断开才算真的完成两次。
- 物品状态 / 任务完成度偏差改为**按正文回写章纲**（`reconcilePlanDrift`），正文一字不改；对平后结算记 `settled` 而不是回滚 + 待处理。
- 章纲硬规则新增 12b：同一任务只允许完成一次；上一章 done 的本章写 open；物品没写拿回/修复不许把 used/destroyed 改回 held。
- 实测：`chapter_settle` 的 `unresolved` **7 → 0**，指定 9 章规则自检 **0 条**。

### 自动巡航：看得到进度，也不会卡死

- `JobProgress` 新增 `phase / elapsedMs / etaMs`，巡航每步都写（写正文 / 摘要 / 状态卡 / 结算 / 完成），页面显示「当前：摘要 · 第 N 章 / 目标第 M 章 · 本次已写 X 章 · 已用时 … · 预计还需 …」。
- `settleChapter` 新增 `stateFresh`，刚抽过状态卡时不重复抽；摘要 / 状态卡并入可配置模型组（`chapter.summary` / `chapter.digest` / `state.extract`），可单独指快模型。
- 卡章防护：同一章连续两次只写进 ≤300 字就停下并提示，不再无限重试。
- 实测：副本库巡航第 136 章 6.1 分钟、第 137 章 5.9 分钟，估算剩余时间与实际吻合。

### 批量生文：结算 / 门禁没过时自动重写一遍

- 新增 `src/core/chapters/rework.ts`：`decideRework()` 只在「章末结算 unresolved」或门禁硬项（必达点没落地 / 事实冲突 / 视角乱切 / 结尾截断 / 开头无冲突）挂掉时触发；风格项（字数上限、对话占比、AI 味、超长段、专名、章末平收、零星重复句）不触发。
- `reworkChapter()` 走「重新生成」同一条 `writeChapter`，右侧未达成项会通过 `collectChapterMisses` / `renderMisses` 自动写进要求，重写完重抽摘要与状态卡、再结算一次；自动巡航与「一键生成正文」都已接入，每章最多一次，完成消息带「· 自动重写 K 章」。开关：`app_config` 的 `auto_rework:<projectId>` = `off`。
- 实测：第 137 章重写 359 秒，2707 字，门禁 `fail → warn`（开头无冲突、必达点都过了），结算 `clean`；现有 138 章按新规则体检有 12 章会触发，原因都是真问题。

### 章节页翻章

- 章节页新增「← 上一章 / 下一章 → / 目录」，支持 `Alt+←` / `Alt+→`；有未保存修改时先确认。侧栏「写作台」原来固定显示「第 100 章」（第一个没正文的章），改为「当前第 N 章」。

### 测试

- `node --experimental-strip-types --test tests/` → **246 pass / 0 fail**（新增 `tests/sanitize.test.ts`、`tests/realia.test.ts`、`tests/terms.test.ts`、`tests/misses.test.ts`、`tests/rework.test.ts`，扩写 `tests/patch.test.ts`、`tests/settle.test.ts`、`tests/factAudit.test.ts`）；`npx tsc --noEmit` 0 错。

## v0.0.34.0 - 2026-11-23

### 章纲批次不再整批报废

- `src/core/outline/chapters.ts`：漏章在最后一轮降级为警告（已排好的章照常落库）；最后一轮把剩余 error 全部降级为 warn 后落库，不再 `throw` 整批回滚。
- 降级消息区分「伏笔未补上」与「其他未修好」，都保留在 `issues` 里展示。

### 物品回退词表统一

- `src/core/outline/contract.ts`：拉直与校验共用 `RECOVER_WORDS`（并集：拿回/取回/找回/捡回/修复/修好/赎/归还/重新获得/获得/得到/捡到/买到/重铸/再得/夺回），消除「拉直放过、校验报错」的自相矛盾。

### 数值夹上下限 + 契约状态如实

- `reconcileChapterStates` 增加 `book` 参数：数值按全书契约夹进 `min/max`，越界记警告。
- `generateChapterOutlines` 落库后调用 `refreshContracts`，章纲契约状态按当前大纲重新判定。

### 数值链重建（含章纲）

- `src/core/outline/rebalance.ts` 新增 `rebuildNumberChain`：卷纲与章纲共用同一张收支计划推平，收支条目归一化（负数/非数字先修正），夹上限时削收入、夹下限时削支出，保持「卷初 + 收入 − 支出 = 卷末」。
- 路由 `POST /api/projects/:id/outline/contracts/rebalance` 支持 `{includeChapters:true}`；大纲页按钮改「一键重算数值链（含章纲）」。
- 实测：500 章项目重算 17 卷 / 220 章 → 卷契约 33/33 ok、章契约 218/220 ok、核验 0 硬伤。

### 测试

- `tests/chapterReconcile.test.ts`：新增「拿回物品的说法：拉直与校验用同一批词」「数值越界会被夹回全书上下限」。全量 **179/179**。

## v0.0.33.0 - 2026-11-23

### 章纲 schema：软字段兜底，硬字段照旧严格
- `src/core/outline/chapters.ts`：`chapterSchema` 的 `wordBudget`（占位，落库前被项目单章字数覆盖）、`infoGain`、`hookText`、`hasPayoff`、`mustHit` 改为 `.catch()` 兜底；`scenes` 1–6 / `cast` ≤12 / `foreshadowOps` ≤32；解析后把空的 `mustHit` 用自己的 `goal` 补一条；提示词规则 7 改为「wordBudget 可以省略」。
- 修掉的现场：`第 181–190 章批不合格（已自动重试 3 次）：chapters.9.wordBudget: Required` — 一个占位字段缺失让整批 10 章重试三次全废。
- `tests/limits.test.ts`：新增「章纲缺字段不会整批报废」用例；原「wordBudget 8001 应报错」改为「回落到兜底值」。
- 实测：第 181–190 章重新生成一次通过，章纲 190/500，对齐 190 章 0 偏离。测试 176 → 177。

## v0.0.32.0 - 2026-11-23

### 卷详情与卷契约的数值链同步
- `src/core/outline/volumeFix.ts`：新增 `syncDetailFromContract()`，以卷契约为准回写卷详情 `resourcePlan` 的 `numbers / items / rank / countdown`；`applyVolumeFix` 开头先同步一次，结果新增 `detailSynced` 字段；`VolumeFixResult` 增加 `detailSynced`。
- `src/app/projects/[id]/outline/page.tsx`：修复结果提示与结果面板显示「卷详情按契约回写 N 卷」。
- 修复的现场：契约 `volume 3` 为 1300 → 1100，卷详情却还是 -100 → 1200，导致对齐检查报「差太多没法平移」，而契约校验说 ok。
- 实测：真实项目 33 卷一次性回写；`detect` 可自动修 0 / 差太多 0 / 需重新生成 2（两条卷间叙事衔接）；`verify` `ok: true`。测试 175 → 176。

## v0.0.31.0 - 2026-11-23

### 章纲数值对账：生成时喂计划 + 生成后自动拉直
- `src/core/outline/contract.ts`：新增 `mentionsChange()`、`chapterPlanOf()`、`renderChapterPlan()`、`reconcileChapterStates()`；`validateChapterContracts` 的本卷区间改为按收支经过值计算，收支计划登记过的变动不再报「没写明收支」，卷纲声明过的指标不再要求出现在全书 metrics；`checkStateDrift` 的未知物品状态（unknown）不再当冲突。
- `src/core/outline/chapters.ts`：提示词新增【本卷收支计划】与硬规则 13b；落库前调用 `reconcileChapterStates` 拉直数值/物品链，改动记为警告。
- `src/core/outline/contractRefresh.ts`：重校验整体覆盖章契约结果，修好的章不再残留旧 error。
- `src/core/outline/rebalance.ts`：章纲已写满 60% 的卷跳过重算（以章纲数值链为准），避免重算卷纲把章纲全部拆散。
- `src/core/chapters/settle.ts`：数值直改同时处理「收支句 vs 余额句」内部矛盾。
- 实测：第 31–40 章一次生成成功；契约 book ok / volume ok 33 / chapter ok 40；`verify` 返回 `ok: true`。测试 170 → 175（新增 `tests/chapterReconcile.test.ts` 4 例、结算算术矛盾 1 例）。

## v0.0.30.0 - 2026-11-23

### 章末结算数值直改
- `src/core/chapters/settle.ts`：新增 `directNumberSweep(projectId, chapterIdx, drifts, db)`，在算术对平之后、模型逐句补丁之前执行；把 drift 指出的错值在「指标：数字」句里一次性全部改成章纲契约值，正文中出现多处同一错值也能一次清掉。
- 修复的问题：同一指标在正文出现两处时，模型补丁每轮只改一处，复抽仍判偏差 → 回滚 → 永远停在「结算待处理」。
- 安全边界：只改数值显示句；整行在正文中重复出现时不猜位置；走 `applyPatches`，替换后正文 <300 字会被拒绝。
- 实测：真实项目第 2 章 `积分：章纲写 500，正文为 -100`（正文两处）一次修好，`settled`，`pending 0 / unsettled 0 / unresolved 0`。
- 测试：新增 `tests/settleSweep.test.ts`（2 例）；`tests/settle-rollback.test.ts` 正文改用汉字数值继续覆盖回滚路径；总数 168 → 170。

## v0.0.29.0 - 2026-11-23

### 倒计时校验按名字比对
- `src/core/outline/contract.ts`：新增 `countdownKey()` / `sameCountdown()`；`validateChapterContracts` 的倒计时检查只与「同名倒计时」比较，名字不同视为另一个计时器（此前一个故事同时跑两三个倒计时就会误判为「倒流」）；报错文案带上倒计时名字。
- 效果：真实项目章纲 4–13 从「重试 3 次全灭」变为一次通过（13 章 0 偏离），三条倒计时各自递减。
- 补充：上一章已归零（`0:00`）的倒计时重新给期限 = 开新一期，不再判为倒流；`src/core/outline/chapters.ts` 把「倒计时 / 阶位」类契约问题降为警告（叙事层提醒，不该把整批章纲打回三次）。
- 实测：第 4–13 章一次通过（13 章 0 偏离），第 14–15 章一次通过，第 1 卷章纲 15/15 齐、契约全书/卷纲/章全部 ok。
- 新增测试「倒计时按名字比对：不同倒计时不互相比较，同名增加才要求重置说明」；总数 167 → 168。

## v0.0.28.0 - 2026-11-23

### 一键重算数值链（修掉「卷内收支不平」）
- 新增 `src/core/outline/contractRefresh.ts`：`refreshContracts(projectId, db)`——把 `src/app/api/projects/[id]/contracts/route.ts` POST 里的 book/volume/chapter 三段校验抽到 core，路由改为转调。
- 新增 `src/core/outline/rebalance.ts`：`rebalanceVolumeNumbers(projectId, db)`——按卷顺序把卷初接上上一卷卷末、卷末按 `start + Σincome − Σspends` 重算；倒计时倒流与阶位倒退夹回卷初；收支/物品章号夹进本卷区间；同步写 `outline_contract` 与 `volume_outline_detail.detail_json.resourcePlan`。
- 新增 `src/app/api/projects/[id]/outline/contracts/rebalance/route.ts`（POST，404 NOT_FOUND），返回 `{rebalance}`。
- `src/app/projects/[id]/outline/page.tsx`：设定契约面板新增「一键重算数值链」（`rebalanceChain()`，重算后自动重新校验契约 + 刷新大纲 + 重跑核验）。
- 真实项目实测：volume 契约 error 5 卷 → 0；`changedVolumes 31 / metricsAdjusted 91 / countdownClamped 1 / rankClamped 1 / chaptersClamped 0`；`verify` 仍 `ok: true`。剩余唯一报错是第 3 章章契约「灵魂强度 100→99 未写收支」。
- 新增 `tests/rebalance.test.ts`（3 例：收支与跨卷接续同时成立、倒计时/阶位被夹掉、收支章号越界夹回）；总数 164 → 167。

## v0.0.27.0 - 2026-11-23

### 卷初数值：新增「整卷平移」策略
- `src/core/outline/volumeFix.ts` 新增 `export function safeRebase(prevEnd, start, end): number | null`：差值不超过 `max(20, |end-start| * 0.4)` 时返回平移量，否则 `null`。
- `fixOneVolume` 的数值修复改为三级：①`force` 或 `safeToAlign` → 只改卷初；②否则 `safeRebase` → `start` 与 `end` 一起平移，保留本卷增量；③都不行 → 计 `numbersSkipped` 并给出「增量太小挪不动，建议重新生成」的提示。`outline_contract` 同步按同一规则修。
- 效果：真实项目第 3 卷「积分 -100 → 650」一次修成「0 → 750」，该卷偏差清零。
- 新增测试「差得太多但整卷能平移时，用平移而不是硬改起点」；总数 163 → 164。

## v0.0.26.0 - 2026-11-22

### 修复「一键修复点了没反应」
- `src/core/outline/volumeFix.ts`：`fixOneVolume(projectId, volumeIdx, db, dryRun?, force?)` 支持 dry-run 试算与强制对齐；`VolumeFixResult` 增加 `notes`（没改的原因）；新增导出 `safeToAlign`；`applyVolumeFix`/`applyVolumeFixForOne` 接受 `{forceNumbers?: boolean}`。
- `detectVolumeDeviations` 改用 dry-run：每卷给出 `fixable / skipped / regenerate` 三档，summary 增加 `skippedIssues`，检测结果与修复行为一致。
- `src/app/api/projects/[id]/outline/volumes/fix/route.ts`：接受 `{volumeIdx?, forceNumbers?}`。
- `src/app/projects/[id]/outline/page.tsx`：检测面板显示三档；修复后新增结果面板（列出每卷改动 + 未改原因 + `强制对齐这 N 项`）；`fixVolumeIssues(force)` 支持强制。`src/app/projects/[id]/outline/volume/[idx]/page.tsx`：把 `notes` 一并显示。
- 新增测试「forceNumbers 会无视保护规则强行对齐」；总数 162 → 163。

## v0.0.25.0 - 2026-11-22

### 一键检测偏差
- `src/core/outline/volumeFix.ts` 新增 `detectVolumeDeviations(projectId, db): DeviationReport`：逐卷跑 `validateVolumeAgainstBook`，按 `AUTO_FIXABLE = {foreshadow, metric-continuity, subplot}` 把偏差分成 `fixable` / `regenerate`，汇总 `dirty / fixableIssues / fixableVolumes / regenerateIssues / regenerateVolumes / issueCount`。
- 新增 `src/app/api/projects/[id]/outline/volumes/detect/route.ts`（GET/POST，404 NOT_FOUND）。
- `src/app/projects/[id]/outline/page.tsx`：卷骨架工具行加「一键检测偏差」，结果面板显示可自动修/需重新生成两栏 + 前 8 卷明细 + 「把能修的修掉」「关闭」。
- `src/app/projects/[id]/chapters/page.tsx`：`AlignPanel` 新增 `onRefresh` 与「一键检测偏差」。

### 修正偏差计数口径
- `src/core/outline/align.ts`：`AlignIssue.code` 增加 `"no-outline"`，「第 N 卷还没有卷纲」不再借用 `turning-point`；`alignmentForProject` 统计 warn/error 时排除 `no-outline`（待办不算偏差）。
- 效果：真实项目 volumeWarn 21 → 2（19 是尚未生成的卷）。

### 测试
- `tests/volumeFix.test.ts` 新增「一键检测」用例；总数 161 → 162。

## v0.0.24.0 - 2026-11-22

### 卷纲「一键修复」
- 新增 `src/core/outline/volumeFix.ts`：`applyVolumeFix(projectId, db, {volumeIdx?})`、`applyVolumeFixForOne(projectId, volumeIdx, db)`；修复项＝补伏笔操作（复用 `requiredForeshadowOps`）、对齐卷初数值（卷纲细项 + 卷契约，`safeToAlign` 守卫：符号不同或差 >25% 不动）、补登记总纲点名的支线；结果含 `fixed/opsAdded/numbersAligned/numbersSkipped/threadsAdded/remaining/details`，只统计真的改了数据的卷。
- 新增 `src/app/api/projects/[id]/outline/volumes/fix/route.ts`（POST，`{volumeIdx?}`）。
- `src/app/projects/[id]/outline/page.tsx`：卷骨架工具行加「一键修复偏差」；`src/app/projects/[id]/outline/volume/[idx]/page.tsx`：对齐面板加「一键修复本卷」。
- 新增 `tests/volumeFix.test.ts`（3 例）；测试总数 158 → 161。
- 实测（33 卷项目）：21 卷有偏差 → 修后 20 卷，数值接续 2 条消失；第 3 卷因符号相反未自动对齐。

## v0.0.23.0 - 2026-11-22

### 一键生成卷纲（逐卷顺序）
- 新增 `src/core/outline/volumeBatch.ts`：`volumeIndexes()`、`volumesWithOutline()`、`planVolumeBatch(projectId, {from,to,count,force})`（纯计划，不调模型）、`volumeBatchPreview()`、`runVolumeBatch(projectId, opts, ctx, db)`（逐卷 `generateVolumeOutline`，单卷失败不打断整批，支持 signal 停止，进度消息带「第 i/N 卷」）。
- 新增 `src/app/api/projects/[id]/outline/volumes/batch/route.ts`：GET 预览、POST 起后台任务 `stage = "volume.batch"`（有 outline/volume/chapter.outline/chapter/autopilot/quick 在跑时 409 BUSY；没要补的卷 422 NOTHING_TO_DO）、DELETE 取消。
- `src/app/projects/[id]/outline/page.tsx`：卷骨架工具行（缺 N 卷 + 本次数量 + 一键生成卷纲 + 停止 + 进度文案），任务通过 `/api/projects/:id/tasks` 轮询，完成后自动刷新并对齐核验。
- `src/app/projects/[id]/layout.tsx`：`JOB_LABEL` 加 `"volume.batch": "卷纲"`。
- 新增 `tests/volumeBatch.test.ts`（4 例）；测试总数 154 → 158。
- 实测（500 章书副本）：预览 33 卷 / 已有 14 / 缺 19；第 15 卷 53.2 秒、0 偏差。

## v0.0.22.0 - 2026-11-22

### 开篇三阶段改为可选
- `src/core/stages/registry.ts`：`opening.plan` 标签「开篇方案（可选）」、`opening.draft` 标签「黄金三章（可选）」；`opening.draft → opening.plan`、`opening.canon → opening.draft`、`outline → opening.canon` 三条依赖加 `soft: true`。
- `src/core/stages/state.ts`：`nextAction` 改为 `brief → overview → overview.commit → outline → volume → chapter.outline → chapter`，开篇不再占「下一步」。
- `src/app/projects/[id]/opening/page.tsx`、`src/app/projects/[id]/layout.tsx`：文案与「可选」提示。
- `src/core/outline/chapters.ts`：章纲 upsert 的守卫从「不覆盖 source='opening'」改成「不覆盖**已写正文**的 opening 行」，`DO UPDATE` 时把 `source` 改回 `planned`——没写正文的前 3 章改由章纲统一出，伏笔 key 与全书大纲同源。

### 章纲一键修复
- 新增 `src/core/outline/chapterFix.ts`：`applyChapterFix(projectId, db)` → `{patched, replanted, dropped, details, alignment}`；`addOp` 只补已存在的章纲行；`nextUnwritten()` 找下一个没写正文的章；顺延不到标 `abandoned`。
- 新增 `src/app/api/projects/[id]/outline/chapters/fix/route.ts`（POST，404 `NOT_FOUND`）。
- `src/app/projects/[id]/chapters/page.tsx`：对齐面板加「一键修复（N 章）」，修完提示并刷新。
- 新增 `tests/chapterFix.test.ts`（2 例）；测试总数 152 → 154。
- 实测（500 章快穿书副本）：3 章硬伤 → 顺延 8 条、丢弃 0、对齐 0 硬伤、二次幂等。

## v0.0.21.0 - 2026-11-22

### 卷与卷之间的叙事衔接
- 新增 `src/core/outline/bridge.ts`：`renderVolumeBridge()`（上一卷卷末状态/高潮/收尾两拍/留给下一卷的钩子/在场人物/未收伏笔 + 换世界提示）、`bridgeIssues()`（钩子未接住、卷末状态未承接、换世界未交代原主·任务·遗留、上一卷伏笔既不推进也不回收、在场人物消失）、`unresolvedFromPrevious()`（只算上一卷区间内埋的，避免 33 卷反复报同一批）、`isWorldSwitchStory()`（快穿/综穿/穿书/无限流/末世/轮回…）。
- `src/core/outline/align.ts`：`AlignIssue.code` 增加 `"bridge"`；`checkVolume` 末尾接上衔接检查；`VolumeCandidate` 增加可选 `cast`。
- `src/core/outline/generate.ts`：卷纲 user 消息插入【上一卷怎么收的】；硬规则 16/17（承接卷末状态与钩子、换世界先交代三件事）；候选校验带上 `cast`。
- `src/core/outline/chapters.ts`：本批第一章是新一卷开头时，把同一段衔接文本喂进章纲提示词；硬规则 14。
- 换世界型题材跳过「在场人物必须延续」，避免每卷都误报。
- 新增 `tests/outlineBridge.test.ts`（4 例）；测试总数 148 → 152。

### 实测
- 真实项目（500 章 / 33 卷）：衔接检查 1 卷命中（第 2 卷 19 条上一卷伏笔没接）；按新提示词重生成第 2 卷 21.6s、卷目标接住上一卷钩子、对齐 0 偏差。

## v0.0.20.0 - 2026-11-22

### 全书大纲核验（改完之后确认整体还对得上）
- 新增 `src/core/outline/verify.ts`：`verifyOutline()` 把三层校验一次跑完——`validateBookOutline`（总纲结构）+ `alignmentForProject`（卷纲对总纲）+ `chaptersAlignmentForProject`（章纲对伏笔/节拍），返回各层明细与 `summary`；`ok` 只看 error。
- 新增 `GET/POST /api/projects/[id]/outline/verify`。
- `src/app/projects/[id]/outline/page.tsx`：头部「核验全书大纲」按钮 + 结果面板（总纲错警、多少卷有偏差、多少章待留意、前 6 条问题、重新核验、跳章纲页）；生成完成后若面板已打开会自动重跑。
- `src/app/projects/[id]/outline/chapters/route.ts`：同步生成分支也返回 `alignment`；`src/app/projects/[id]/chapters/page.tsx` 生成后用返回值刷新对齐面板。
- 新增 `tests/outlineVerify.test.ts`（2 例：空项目 ok、三层计数与硬伤归位）；测试总数 146 → 148。

### 实测
- 真实项目（500 章 / 33 卷）：总纲 0 问题；卷纲 25 卷有偏差（多为数值接续）；章纲 3 章硬伤（旧开篇方案写的前 3 章与 33 卷伏笔计划不同源）。

## v0.0.19.0 - 2026-11-22

### 卷纲重生成为什么不收敛（伏笔一直补不齐）
- `src/core/outline/align.ts`：新增 `writtenChaptersOf()`（`chapter.word_count > 0` 的章）、`opMatchesKey()`（宽容匹配）、`requiredForeshadowOps()`（本卷必须出现的 plant/payoff，排除已写章节）；`checkVolume` 的伏笔检查跳过已写正文的章，匹配改用 `opMatchesKey`。
- `src/core/outline/generate.ts`：`foreshadowOps` 上限 24 → 40；卷纲提示词的「本卷要埋/到期」清单也排除已写章节（不再自相矛盾）；解析后自动补齐缺失 ops，返回 `autoAddedOps` 并追加一条 warn 提示。
- `src/core/opening/plan.ts` 之外无改动；`tests/outlineAlign.test.ts` 新增用例（已写章的伏笔不报偏差、`requiredForeshadowOps` 只列未写章节、补上后 0 偏差）。

### 应用内对话框，不再用原生 confirm/alert/prompt
- 新增 `src/components/ui/AppDialog.tsx`：`dialogConfirm/dialogAlert/dialogPrompt` + `DialogHost`（挂在 `src/app/layout.tsx`），危险操作红色主按钮、默认焦点在取消、Esc/Enter/遮罩行为齐全，`src/app/globals.css` 加了两段入场动画。
- 替换了 `DeleteProjectButton`、`outline`（总纲/卷纲）、`ledger`、`knowledge`（项目内与全局）、`extras`、`chapters`（列表与单章）、`overview`、`audit` 里全部原生弹窗调用。
- 验证：`npx tsc --noEmit` 0 错、`node --test tests/` 146/146；dev server 上 `/`、`/knowledge`、`/quick`、卷纲页均 200。

## v0.0.18.0 - 2026-11-22

### 清掉「一超上限就整批报废」的硬限制
- 新增 `src/core/schema/tolerant.ts`：`tolerantEnum(values, {label, aliases, loose})` 把模型的同义/近义说法归一（认不出才报错并列合法值）；预置 `foreshadowActionSchema`（埋下/回收/推进…）、`itemStatusSchema`（持有/遗失/损毁…）、`settingTypeSchema`（location→地点…）、`paceSchema`（慢/中/快…）。
- `src/core/opening/plan.ts`：`hookTypeSchema`（`HOOK_TYPES` 中文短语，宽松包含匹配）、`beatTypeSchema`（铺垫→setup 等）；`wordBudget` 数组改为 `600–8000`（`MAX_TARGET`）。
- `src/core/outline/chapters.ts`：`chapterSchema` 导出；`hookType` 用宽容枚举、`foreshadowOps.action` 用宽容枚举且上限 16→24、`wordBudget` 600–8000。
- `src/core/outline/generate.ts`：`turningPoints`/`powerProgression`/`pacingPlan` 上限 10 → `MAX_VOLUMES`；`subplots[].volumes` 上限 6 → `MAX_VOLUMES`；`newSettings[].type`、`pace`、`foreshadowOps.action` 改用宽容枚举。
- `src/core/outline/contract.ts` / `src/core/state/state.ts`：物品 `status` 改用 `itemStatusSchema`。
- `src/core/overview/schemas.ts`：`firstAppearEstimate`、`unlockAtChapter` 上限 300 → 3000。
- `src/core/chapters/budget.ts`：导出 `MAX_TARGET`；章纲与开篇预算上限统一引用它。
- `src/core/craft/deconstruct.ts`：`DECONSTRUCT_MAX_BLOCKS` 24 → 28（覆盖 `DECONSTRUCT_MAX_CHARS` 240k，原来最后 24k 被静默丢弃）。
- `MAX_VOLUMES` 60 → 120（约 1800 章）；新增 `MAX_PLAN_VOLUMES = 60` 限制单次规划的卷数（deepseek-chat 单次输出 8192 token，120 卷 JSON 会被截断），`volumePlanFor(900) = 60`；实测 900 章 → 60 卷、覆盖第 1–900 章、`issues []`。
- `src/core/outline/extend.ts`：去掉 `Math.min(120, ...)` 静默夹紧，改为超限报错；追加卷数按这本书已有卷密度折算（不再固定 15 章/卷），并守住 `MAX_VOLUMES`。
- `src/core/context/chapterContext.ts`：locked canon 读取 40 → 80 条。
- 新增 `tests/limits.test.ts`（8 例）；全量 `node --test tests/` 145/145。

## v0.0.17.0 - 2026-11-22

### 章纲 ↔ 伏笔/节拍对齐
- `src/core/outline/align.ts`：新增 `chapterAlignmentIssues(items, {foreshadows, beats})`（该章要 plant / 到期的伏笔没有对应 ops → error；目标与卷节拍实词重合 < 2 → warn）、`chaptersAlignmentForProject(projectId, db)`（扫已落库章纲，含开篇方案的前 3 章）、`validateVolumeCandidate()`（卷纲落库前先对齐）、`matchedBigrams` + `GENERIC_BIGRAMS`（剔除「主角/众人」这类泛词，避免假通过）。
- `src/core/outline/chapters.ts`：每批生成后逐章对齐，error 消息进 `alignErrorMsgs`；最后一轮把仍缺的降级为 warn（附「自动重排 3 次仍未补上」）；`foreshadowOps` `.max(12)` → `.max(16)`；每批提示词加【本区间必须埋下的伏笔】；落库后调用 `registerOutlineForeshadows`。
- `src/core/outline/generate.ts`：循环内 `validateVolumeCandidate` 参与 break 判断，`MAX_ATTEMPTS` 3 → 4；`volumeOutlineSchema.foreshadowOps` `.max(12)` → `.max(24)`（第 1 卷 12 条必埋伏笔 + advance/payoff 会被上限挤掉，这才是「伏笔没设置完」的根因）；提示词加【本卷必须完成】逐条清单。
- `src/core/outline/foreshadowSync.ts`：新增 `registerOutlineForeshadows(projectId, db)`——把章纲里 plant 了但计划表没有的 key 补登记（幂等，`plant_chapter` 取首次 plant 章），开篇方案与章纲生成落库后各调一次。
- `src/core/opening/plan.ts`：提示词新增【开篇三章伏笔计划】+ 铁律 10（key 原样照抄），让开篇三章的 foreshadowOps 跟总纲计划同名。
- API / UI：`GET /api/projects/:id/outline/chapters` 返回 `alignment`；章纲页新增「与卷纲 / 伏笔计划对齐」面板（硬伤红 / 待留意黄 / 全绿 ✓，可展开看具体章节原因）。
- 测试 `tests/outlineAlign.test.ts` 扩到 8 例（章纲逐章对齐、落库整本扫描、自动补登记与幂等）；全量 `node --test tests/` 137/137。

## v0.0.16.0 - 2026-11-22

### 卷纲 ↔ 总纲对齐校验
- 新增 `src/core/outline/align.ts`：`validateVolumeAgainstBook(projectId, volumeIdx, db)` 五项检查（转折点落在节拍里、总纲支线在本卷 `subplotThreads` 出现、伏笔计划与 `foreshadowOps` 对上、跨卷数值接续、卷/契约缺失），`alignmentForProject(projectId, db)` 汇总全书 `{volumes, warn, error}`；工具函数 `overlapRatio` / `sameName` / `bigrams`（本地比对，不调模型）。
- API：`GET /api/projects/:id/outline` 返回 `alignment`；`GET|POST /api/projects/:id/outline/volume/:idx` 返回该卷 `alignment`。
- UI：卷纲页「与总纲对齐」面板；全书大纲页「卷骨架」头部偏差徽章 + 每卷卡片前 3 条偏差。

### 提示词补喂（修根因）
- `src/core/outline/contract.ts`：新增 `renderVolumeContractEnd(vc, volIdx)`——卷末数值 / 物品 / 阶位 / 倒计时。
- `src/core/outline/generate.ts`：`generateVolumeOutline` 现在查 `foreshadow` 计划拼 `【伏笔计划 · foreshadowOps.key 必须原样照抄】`、查上一卷 `outline_contract` 拼 `【上一卷卷末状态】`；硬规则新增 14（伏笔 key 照抄、本卷要埋/到期必须 plant/payoff）与 15（数值起点接上一卷卷末）。

### 重新生成时同步偏差
- `src/core/outline/generate.ts`：新增 `formatPriorIssues(issues, max = 8)`（只留 warn/error、过滤「还没有卷纲」、截断）；`generateVolumeOutline` 开跑前调 `validateVolumeAgainstBook` 收集现有偏差，作为【上一版卷纲与总纲的偏差 · 请逐条修掉】固定拼进每次尝试的 user message；返回值新增 `priorIssues: string[]`。
- `src/app/projects/[id]/outline/volume/[idx]/page.tsx`：生成完成显示「本次重新生成已把 N 条已知偏差一并交给模型修」并列出前 3 条。
- `tests/outlineAlign.test.ts` 新增 1 例（过滤规则）。

### 验证
- 副本库重跑第 3 卷：改前 2 条偏差（积分 1400 vs -100、灵魂强度 99 vs 90）→ 24.2s → 0 条偏差。
- 真实项目 33 卷：对齐首跑 `{"volumes":33,"warn":33,"error":0}`（伏笔 key 自造 + 数值跳变）；补喂后重跑第 9 卷 58s，`foreshadowOps` 4 条 key 与计划逐字一致，`{"checked":3,"ok":true,"issues":[]}`。
- `tests/outlineAlign.test.ts` 5 例；全量 `node --test tests/` 134/134；`npx tsc --noEmit` 0 错。

---

## v0.0.15.0 - 2026-11-22

### 语义向量召回（可选）
- 新增 `src/core/llm/embed.ts`：`hashEmbed`（FNV-1a 哈希桶 + 单/双字权重，L2 归一化）、`cosine`、`resolveEmbedder`（`NOVEL_EMBED_MODEL` 为空则关闭；`hash:<n>` 走本地；否则 OpenAI 兼容 `/embeddings`，批量 32、25s 超时）、`noteEmbedFailure`（失败冷却 5 分钟）、`embedderStatus`。
- `src/core/db/schema.sql`：新增 `craft_vec(doc_id PK, model, dim, vec BLOB, updated_at)`；`SCHEMA_VERSION = 14`。
- 新增 `src/core/craft/semantic.ts`：`semanticRows(db, {stage, channel?, genre?, kinds?, focus?}, limit)`，`MIN_SCORE = 0.35`、最多 200 条候选，按 model 缓存、文档更新后重算。

### LLM 语义重排（默认开）
- 新增 `src/core/craft/rerank.ts`：`rerankCraft(...)`（12 候选、`CRAFT_RERANK_STAGE = "craft.rerank"`、10 分钟内存缓存、异常静默返回 null）、`rerankEnabled()`（`CRAFT_RERANK=off` 关闭）、`clearRerankCache()`。

### 检索链路
- `src/core/craft/retrieval.ts`：`selectCraftDocs` 插入向量召回与重排两段；重排后若没有案例/素材，用 `stickyCaseRow` 补一条；模型只挑 1–2 条时按原顺序补到约 520 字；`renderCraftBlock` / `renderCraftForProject` 改 async。
- `src/core/context/chapterContext.ts`：`buildChapterContext` 改 async；`src/core/opening/plan.ts` 的 `buildPrompt` 改 async。
- 全部调用点加 `await`：立项、全书大纲、卷纲、章纲、开篇、正文（`writeChapter`）、去 AI 味、检测（两处）、MCP、`/api/craft/preview`、`/api/projects/[id]/craft`、`/api/projects/[id]/chapters/[idx]/context`。

### UI
- `src/app/knowledge/page.tsx`：注入预览显示「检索能力：字面 → 同义 → 向量召回（模型/未配置）→ 模型重排（开/关）」。
- `src/app/api/craft/preview/route.ts`：响应新增 `semantic`、`rerank`。

### 修复：500 章开书在第 4 步（全书大纲）失败
- `src/core/outline/generate.ts`：`volumes` 数组 `max(10)` → `max(MAX_VOLUMES)`、`idx`/`volumeIdx`/`subplots.volumes[]` 的 `max(20)` → `max(MAX_VOLUMES)`；新增 `MAX_VOLUMES = 60` 与 `volumePlanFor(targetChapters)`（500 章 → 33 卷）；提示词硬规则 1/1b 要求「正好 N 卷、idx 连续 1..N、volumeIdx 只能取 1–N」。
- `src/app/quick/page.tsx`：识别「结构上限」类报错并给出「进项目大纲页重试即可继续」的提示。
- 新增 `tests/outlineSchema.test.ts`：卷数折算（500→33、2000→60）；33 卷 / 500 章大纲通过 schema 与区间校验；超过 60 卷仍被拦截。
- 真实项目实测：`01M81RSPA84F3TKHTYWKHCH817`（女频快穿、500 章）重跑 `generateBookOutline` → 21.5s、33 卷、1–500 章连续、`issues: []`。

### 修复：卷纲在「物品变化」一个词上整卷报废
- `src/core/outline/contract.ts`：`resourcePlan.items[].change` 从 `z.enum(["gain","lose","use","destroy","repair"])` 改为 `itemChangeSchema`——新增 `keep`（本卷持有不变），并把模型常见的同义写法收敛到枚举：`keep/kept/hold/held/retain/maintain/unchanged/none/不变/保留/持有/维持`、`get/obtain/acquire/获得/得到/拾取/取得`、`lost/lose/失去/丢失`、`used/consume/使用/消耗/动用`、`destroyed/broken/销毁/损毁`、`repaired/fix/restore/修复/修好`；认不出的值仍报错「物品变化只接受 …」。
- `src/core/outline/generate.ts`：卷纲提示词新增硬规则 13（change 只能取六个值），示例改为 `"change":"gain|lose|use|destroy|repair|keep"`。
- `tests/outlineSchema.test.ts` 新增 2 例：`keep`/`持有`/`obtained`/`失去`/`修复` 归一化，以及完全未知的值仍报错。
- 真实项目实测：`01M81RSPA84F3TKHTYWKHCH817` 第 7 卷卷纲重新生成成功（15.9s，契约 `status: ok`、`errors: []`）。

### 验证
- `npx tsc --noEmit` 0 错；`node --test tests/` 129/129；新增 3 例覆盖哈希向量、语义召回与 `craft_vec` 缓存、重排开关与 schema，另 2 例覆盖卷纲物品变化归一化。
- 真实库副本 + DeepSeek：关重排 7ms/4 条；开重排 464–593ms，「首战小胜后立刻给羞辱」排第一，补位后仍是 4 条（196 字 → 319 字）；DeepSeek 无 `/embeddings` 时 132ms 软失败、0 命中、不抛错。

## v0.0.14.0 - 2026-11-22

### 本书知识库自动维护
- `src/core/knowledge/knowledge.ts`：新增 `refreshMentionsForChapter(projectId, chapterIdx, db)`（无词条返回 null，否则只扫本章）、`confirmEntries(projectId, db, ids?)`、`countEntries(projectId, db, opts)`；`KbListOptions` 加 `offset`，`listEntries` 支持分页。
- `src/core/chapters/write.ts`：章节版本落库后 `try { refreshMentionsForChapter(...) } catch {}`。
- `src/core/knowledge/extract.ts`：模型抽取的新词条默认 `status: "draft"`。
- `src/app/api/projects/[id]/knowledge/route.ts`：GET 支持 `offset` 并返回 `total`。
- 新增 `src/app/api/projects/[id]/knowledge/bulk/route.ts`：`POST {action:"confirm", ids?}`。

### 写作知识库分页与批量拆书
- `src/core/craft/store.ts`：`CraftFilter` 加 `offset`，`listCraftDocs` 分页且 `total` 用真实 `COUNT(*)`。
- `src/app/api/craft/route.ts`：GET 透传 `offset`。
- `src/app/knowledge/page.tsx`：分页条（40 条/页）、多选 `.txt`/`.md` 批量拆书队列（最多 20 个，串行执行、可停止、逐项状态）。
- `src/app/projects/[id]/knowledge/page.tsx`：分页条（60 条/页）、「待确认」筛选、「确认草稿 N」。

### MCP 与新检索
- `src/mcp/tools.ts`：新增 `novel_kb_search`、`novel_kb_upsert`、`novel_craft_search`、`novel_craft_add`。
- 新增 `src/core/craft/synonyms.ts`（13 组同义说法，`expandFocusTerms`）。
- `src/core/craft/retrieval.ts`：`selectCraftDocs` 改为字面 → 同义 → 标签 → 字形模糊 → 阶段兜底的分层检索。
- `src/core/craft/store.ts`：`searchCraftDocs` 支持同义扩展。

### 验证
- `npx tsc --noEmit` 0 错；`node --test tests/` 121/121；`npm run build` 成功。
- 副本库 API 实测分页/搜索/草稿确认；真实库未被验证改动。

## v0.0.13.0 - 2026-11-22

### 写作知识库接入全部生成环节

- `src/core/context/chapterContext.ts`：`buildChapterContext(projectId, chapterIdx, db, opts?: { craftStage?: string })`，写作知识库注入阶段可指定（默认 `chapter`）。
- `src/core/chapters/write.ts`：`WriteOptions.craftStage?: "chapter" | "opening.draft"`，透传给上下文构建。
- `src/app/api/projects/[id]/opening/run/route.ts`：黄金三章起草传 `craftStage: "opening.draft"`。
- `src/core/chapters/deslop.ts`：取本章章纲做焦点，`renderCraftForProject(projectId, "chapter.deslop", …, 600)` 注入润色提示；系统提示抽成导出函数 `deslopSystemPrompt(skills, craft)`。
- `src/core/audit/audit.ts`：`runAudit` 注入 `chapter.audit`（600 字），检测范围等于全书时再加 `wholebook.audit`；新增导出 `appendAuditCraft(base, craft)`，三处系统提示（分段 / 跨段筛查 / 线索核对）统一追加。
- `tests/craft.test.ts`：新增 4 例（四阶段播种覆盖、`deslopSystemPrompt` 拼接、`appendAuditCraft` 拼接、`opening.draft` 选到开篇专属条目）。

### 验证

- 真实库副本（DeepSeek `deepseek-chat`）：开篇、去 AI 味、单章检测、整书检测四处都真跑，对应阶段条目 `usage_count` 各 +1；去 AI 味 `changed: true / improved: true`；检测产出 3 条问题。
- `npx tsc --noEmit` 0 错；`node --test tests/` 115/115。

## v0.0.12.0 - 2026-11-22

### 一键开书（傻瓜模式）

- 新增 `src/core/quick/pipeline.ts`：
  - `normalizeQuickOptions(input)`：频道缺省按男频、题材必填、先写章数夹在 1–10 且不超过规划章数、规划章数 4–500、每章字数 1200–4000、点子压成一行 300 字内。
  - `createQuickProject(opts, db)`：建项目 + 填立项默认值（频道/题材/目标章数/每章字数/`tone` 取 `lush`（女频）或 `hot`（男频）/主角原型/金手指类型/爽点偏好/自由描述）+ `confirmBrief`，全程不调模型。
  - `runQuickBook(projectId, opts, ctx, db)`：6 步后台流水线——总览 → 自动确认各块（校验不过的跳过）→ `commitOverview` → `generateBookOutline` → `generateChapterOutlines(1–3)`（自动巡航要求第 1–3 章先有章纲）→ `runAutopilot`（内部按需补卷纲与后续章纲）。`current` 固定为当前步号，章节进度放在 `done/total`。
- 新增 `src/app/api/quick/route.ts`：`POST` 校验参数与 `requireLlm` → 建项目 → `startJob(stage="quick")` 返回 `{projectId, taskId, options}`；`DELETE ?projectId=` 取消任务。
- 新增 `src/app/quick/page.tsx`：频道切换 + 题材家族 chips（来自 `GENRE_FAMILIES`）+ 一句话点子 + 先写几章（1/3/5）+ 规划章数与每章字数；6 步进度条、当前消息、`liveText` 预览、停止按钮、完成后显示书名/章数/字数与「打开项目」。
- 入口：`src/app/page.tsx` 头部与首屏各加「一键开书」链接；`src/app/projects/[id]/layout.tsx` 的 `JOB_LABEL` 增加 `quick: "一键开书"`。

### 修复

- `src/core/overview/commit.ts`：跨块缺口 canon 的 `kind` 由非法值 `gap` 改为 `world_fact`（`canon_constraint` 有 CHECK 白名单），此前只要总览存在缺口，`commitOverview` 会整笔回滚，项目卡在「总览提交」这一步。

### 测试

- 新增 `tests/quick.test.ts`（3 例）：参数归一与夹紧、题缺失报错；`createQuickProject` 后立项为 confirmed 且 `briefMissing` 为空、默认点子非空；同参数可再开一本且 id 不同。
- `node --test tests/` 111/111；`npx tsc --noEmit` 0 错；`npm run build` 通过（`/quick` 3.97 kB、`/api/quick` 在路由表）。

## v0.0.11.0 - 2026-11-22

### 题材细分方法论（15 个题材家族，51 条）

- 新增 `src/core/craft/genres.ts`：
  - `GenreFamily{family, channel, aliases}` 与 `GENRE_FAMILIES`（15 族：男频 玄幻 / 仙侠 / 都市 / 历史 / 科幻 / 悬疑 / 奇幻 / 游戏；女频 快穿 / 现言 / 古言 / 年代 / 豪门 / 青春 / 女频悬疑）。
  - `genreFamilyOf(name)`：先全表精确匹配（`family` 或 `aliases` 命中），再做宽松包含匹配，未登记返回 `""`；精确优先是为了不让「玄幻言情」（古言别名）被「玄幻」抢先归到男频。
  - `genreCandidatesOf(name)` 返回「原文 + 家族」（去重），`aliasesOfFamily(family)` 返回该族全部别名。
- 新增 `src/core/craft/genreMethods.ts`：`GENRE_METHODS: CraftMethodSeed[]`（51 条，id 前缀 `g-<family>-*`，`genre` 存家族名，`channel` 与所属频道一致，body 同为四段式「做法 / 为什么有效 / 怎么迁移 / 自查」）。
- `src/core/craft/methods.ts`：原 53 条改名为 `CORE_METHODS`，导出 `CRAFT_METHODS = [...CORE_METHODS, ...GENRE_METHODS]`（104 条）；`seedFromMethods` 无需改动，`sourceRef` 仍为 `method:<id>`，重复播种幂等。
- `src/core/craft/seed.ts`：一键播种 150 → 201 条（技能 55 + 配方 8 + 分类 34 + 方法论 104）。

### 检索收窄顺序：题材 → 阶段，频道与题材不再放松

- `src/core/craft/retrieval.ts`：
  - `genreWhere(query, enabled)` 用 `genreCandidatesOf` 生成 `(d.genre IN (原文, 家族) OR d.genre = '' OR d.genre = '通用')`，`strictRows` / `fallbackRows` / `stickyCaseRow` 三处统一使用。
  - `strictRows` 新增 `opts.stage`，焦点命中不足时改为「放掉阶段、保留题材与频道」——此前会放掉题材，导致都市项目注入玄幻规则。
  - 注释明确：频道与题材都不放松（女频拿到男频方法论、都市拿到玄幻规则，比少给一条更糟）。
- `src/core/craft/store.ts`：`listCraftDocs` 的题材筛选改为家族 + 全别名匹配（`genreLibWhere`），选「快穿」也能看到按「幻言」入库的模板；空题材与「通用」始终包含。

### UI

- `/knowledge` 筛选条新增题材下拉（按频道分组显示），列表项在频道旁显示题材标签；注入预览新增题材下拉（默认「题材不限」），预览请求带上 `genre`。

### 测试与验证

- `tests/craft.test.ts` 新增 2 例：「题材家族归类（传统玄幻→玄幻、幻言→快穿、玄幻言情→古言、未登记→空、宽松匹配）」与「题材隔离（玄幻项目命中玄幻条目、都市项目拿不到玄幻条目、未登记题材只拿通用条目）」；播种断言改为 `total >= 200` 且方法论条数 = `CRAFT_METHODS.length`；全量 109/109 通过，`tsc` 0 错。
- 真实库：`POST /api/craft/seed` → `created 51 / updated 150 / methods 104 / total 201`；库内 208 条（方法论 154 / 模板 47 / 案例 7）。男频玄幻项目 `opening.plan` 注入「玄幻开局：先把主角按到最低处」+ 黄金三章 + 读者耐心刻度 + 三国拆书案例；女频幻言项目同阶段注入「读者耐心刻度 / 女主强势独立 / 黄金三章」，无男频专属条目。

## v0.0.10.0 - 2026-11-22

### 内置网文方法论（男频 / 女频 / 通用）

- 新增 `src/core/craft/methods.ts`：`CraftMethodSeed{id,title,summary,body,stage,channel,genre?,tags?,importance?}` 与 `CRAFT_METHODS`（53 条）+ `seedFromMethods(db)`。
  - 男频 19 条（`male-*`）：期待感三层、爽点公式、还债节奏、打脸四拍、狠压式装逼、循环打脸升级、爽点释放、前置小无敌、信息差三层次、金手指与期待感、困境阶梯、反派分层、章末八钩、黄金三章、开篇先出事、世界观要漏不要砸、无敌流认知差、感情线极简、装逼舞台。
  - 女频 19 条（`female-*`）：情绪即产品、安全感、代入感、女主主动性、深层需求、先抑后扬、误会拉扯、虐点剂量、追妻火葬场、重生复仇、团宠、霸总甜宠、男主人设细节、女主强而柔软、暧昧细节、感情五阶段、双轴咬合、梗不多于 2-3、体面打脸。
  - 通用 15 条（`any-*`）：黄金三章体检、钩子必兑现、大钩套小钩、付费墙钩子、平台三指标、细纲四条、双线并行、承诺一致、读者耐心刻度、情绪大纲、每章波动、章末断章、水章自检、爽点升级、男女频差异。
  - body 统一四段式「做法 / 为什么有效 / 怎么迁移 / 自查」；写入用 `source:"builtin"` + `sourceRef:"method:<id>"`，重复播种幂等。
- `src/core/craft/seed.ts`：`SeedResult` 增加 `methods`，`seedCraftLibrary` 汇总「技能 55 + 配方 8 + 分类 34 + 方法论 53 = 150 条」；`/api/craft/seed` 返回值同步。

### 频道隔离（检索修复）

- `src/core/craft/retrieval.ts`：`strictRows` 的过滤开关从单一 `useChannelGenre` 拆成 `{channel, genre}`；焦点命中不足时只放松题材、**不放松频道**——女频项目不会再因为「题材太细一条没命中」而拿到男频专属方法论。
- `fallbackRows` 的兜底同样保留频道约束（只放松阶段与题材），最后的极端兜底也带 `(channel = ? OR channel = '')`。
- 测试：`tests/craft.test.ts` 播种断言改为按 `CRAFT_METHODS.length` 校验，新增「女频检索拿不到男频专属条目、男频项目能命中」1 例；全量 107/107 通过。

### 文档

- README 增加 v0.0.10.0 小节（条目分组、来源、频道隔离、真实库验证数字）；页面播种提示补充「网文方法论 N 条」。

## v0.0.9.0 - 2026-11-22

### 拆别人的书（只存方法，不存原文）

- 新增 `craft_job` 表（`src/core/db/schema.sql`，STRICT）：`id / kind / title / status（running|done|failed|cancelled）/ progress_json / result_json / error_json / created_at / updated_at`，schema 版本 12 → 13；取消标记复用 `app_config` 的 `craft_job_cancel:<id>`。
- 新增 `src/core/craft/deconstruct.ts`：
  - `splitIntoBlocks(raw, {blockChars, maxBlocks})`：先按「第 N 章 / 第 N 回 / 第 N 卷 / Chapter N / 1. 标题」行切段（≥2 个标题才切，否则整篇「全文」），超长段再切片，最后合并成约 9000 字/块，最多 24 块 / 24 万字。
  - 拆书契约 `ItemSchema{kind, title, summary, evidence, technique, effect, transfer, stage, dimensions, importance}`：**不存原文**（禁止输出原文句子/对白，证据只写位置描述），每条必须有证据位置、做法、为什么有效、怎么迁移。
  - `runDeconstruct` 逐块 `callJson`（stage `craft.deconstruct`，每块重试 2 次，汉字过少的条目丢弃），按「类型:标题」合并进 `craft_doc`（locked 跳过，标签并集，重要度取大）；结尾用标题+机制清单再调一次模型，写一条 `拆书 ·《书名》` 十维总览。
  - `startDeconstruct`：正文 <500 汉字 / >240000 字直接拒绝；建任务行后异步执行，完成写 done/cancelled，异常写 failed + 原因。
- 新增 `src/app/api/craft/deconstruct/route.ts`：`GET`（任务列表 / 单任务）、`POST`（正文或公开 URL，HTML 去标签并解实体，抓取失败提示改用粘贴）、`DELETE`（请求取消）。
- UI：`/knowledge` 页新增「拆别人的书」弹窗——书名 / 频道 / 题材、粘贴或读 `.txt` 或填链接、字数计数、后台进度（块数 + 当前块）、停止按钮、最近 6 次任务可点回看、结果汇总刷新列表。
- 测试：`tests/craft.test.ts` 增加分块（章节标签 / 无标题切片 / 空文本）与任务生命周期（过短拒绝 / 建任务 / 查询 / 取消）2 例，并把迁移断言更新到 v13；另加网页文本清洗（去脚本样式 / 块级标签转换行 / 解实体）1 例，全量 105/105 通过。

### 检索至少带一条案例

- `src/core/craft/retrieval.ts` 新增 `stickyCaseRow(db, query)`：当注入参考里没有 case/asset 时，用同阶段、同频道（或通用）的最高重要度案例替换最后一条方法论。全方法论等于「正确的废话」，写作时需要至少一个能照着拆的样本；`kinds` 明确限定为 methodology 时不强插。
- `renderCraftBlock` 的摘要先经 `trimTitlePrefix` 去掉与标题重复的前缀。
- 测试新增「兜底至少带一个具体案例，不再全是通用方法论」1 例，全量 106/106 通过。

### 验证

- `npx tsc --noEmit` 0 错；`node --test tests/` 106/106；`next build` 通过（新增 `/api/craft/deconstruct`）。
- 真实库副本端到端：提交一本参考书片段 → 自动切块 → 逐块拆解入库 → 页面列表出现「拆书案例」，`craft_doc` 使用次数与摘要正常；原文未写入任何表。
- 真实库实拆《三国演义》第一回（维基文库页面 URL 抓取）：1 块 → 7 条（6 条手法 + 1 条总览），四段式完整；用「滚滚长江东逝水」等特征原文 LIKE 检索残留 0；章节上下文实测注入 4 条（3 条方法论 + 1 条拆书案例「首战小胜后立刻给羞辱」）。

## v0.0.8.0 - 2026-11-22

### 写作知识库（生成小说用的全局知识库）

- 新增 `craft_doc` 表（`src/core/db/schema.sql`，STRICT）+ `craft_fts`（fts5，`content='craft_doc'`）与三个同步触发器，schema 版本 11 → 12。
  - 字段：类型（methodology / case / fragment / asset / template）、标题、摘要、正文、标签、频道、题材、适用阶段、来源（manual / import / extract / skills / builtin / sync）、来源引用、状态（active / archived）、重要度 1–5、锁定、使用次数 / 最近使用时间。
  - `UNIQUE INDEX idx_craft_source(source, source_ref) WHERE source_ref <> ''` 保证播种与批量导入幂等。
- 新增 `src/core/craft/store.ts`：CRUD、重名检查、锁定删除保护、FTS 检索、统计、使用计数、`upsertCraftDoc`（按来源引用或「类型 + 标题」合并，归档条目也能对上，避免重复导入）、`novel-craft` v1 导入导出、`importCraftText`（`## 标题` 拆条 / 整段一条）。
- 新增 `src/core/craft/retrieval.ts`：`selectCraftDocs` 用「焦点 FTS → 阶段/频道/题材过滤 → 同阶段兜底」三步选词；`renderCraftBlock` 输出「【写作知识库 · 本次参考】+ 标题：摘要」，预算内裁剪；`renderCraftForProject(projectId, stage, focus, db, maxChars)` 自动查项目频道题材。
- 新增 `src/core/craft/seed.ts`：`seedFromSkills` / `seedFromRecipes` / `seedFromCategories` / `seedCraftLibrary`，把 55 个技能小节、8 个题材配方、34 个分类定义灌成 97 条；填空模板小节归 `template` 并降权。
- 新增 `src/core/craft/extract.ts`：`extractCraftFromText` 从范文/笔记里抽方法论（zod 校验、12000 字分块、最多 3 块、每块重试 2 次、写 `llm_call_log`）。
- 提示词注入：`src/core/overview/prompts.ts`（`buildSystemPrompt(..., craftText)`）、`src/core/overview/generate.ts`、`src/core/outline/generate.ts`（全书大纲 / 卷纲）、`src/core/outline/chapters.ts`（章纲）、`src/core/opening/plan.ts`（开篇方案）、`src/core/context/chapterContext.ts`（正文 + 铁律 24）。
- API：`/api/craft`（列表 / 新建）、`/api/craft/[docId]`（详情 / 更新 / 删除）、`/api/craft/seed`、`/api/craft/export`、`/api/craft/import`（JSON Bundle 或纯文本）、`/api/craft/extract`、`/api/craft/preview`、`/api/projects/:id/craft`（按项目频道题材给注入预览）。
- UI：新增 `/knowledge` 页面（搜索 / 类型 chips / 阶段与状态筛选 / 列表 + 编辑器 / 关系无关的 tags / 锁定与归档 / 粘贴导入 / 从范文提炼 / 导出 / 注入预览）；首页头部与项目侧栏「资料」分组新增入口。
- 测试：`tests/craft.test.ts` 11 例（迁移 v12、播种幂等、重名与未知类型、FTS、阶段收窄、注入格式与使用计数、归档排除、锁定删除、粘贴导入拆条、导出回导幂等、上下文注入）。

### 验证

- 真实库副本：播种 97 条（55 + 8 + 34）；项目「快穿：清算系统欠我八条命」按 `chapter` 阶段注入 4 条方法论、712 字；`buildChapterContext` estTokens 6150，system 含【写作知识库】与铁律 24。
- `tsc` 0 错、`node --test tests/` 102/102、`next build` 通过（`/knowledge` 7.09 kB，craft 全部路由在列），页面 SSR 200。

## v0.0.7.0 - 2026-11-22

### 小说知识库

- 新增 `kb_entry` / `kb_relation` / `kb_mention` 三张 STRICT 表（`src/core/db/schema.sql`），schema 版本 10 → 11。
  - `kb_entry`：类型（character / location / faction / item / power / term / event / rule / other）、名字、别名、摘要、详情、标签、状态（canon / draft / archived）、重要度 1–5、锁定、首次出场章、来源（manual / outline / chapter / sync / import）；`UNIQUE(project_id,kind,name)` 与 `idx_kb_source_ref` 保证同步幂等。
  - `kb_relation`：from/to + 关系类型，`UNIQUE(project_id,from_id,to_id,kind)`，禁止自连。
  - `kb_mention`：词条 × 章节的提及次数与首次引用句，`UNIQUE(entry_id,chapter_idx)`，随词条级联删除。
- 新增 `src/core/knowledge/knowledge.ts`：CRUD、别名查重与冲突检测、关系增删、FTS 搜索（复用 `search_doc`，`docKind` 增加 `knowledge`）、统计、正文提及扫描（`scanMentions`）、既有设定确定性同步（`syncKnowledge`：角色 / 设定条目 / 金手指 / 全书事实 / 伏笔 / canon 约束；同名合并、locked 不覆盖）、章节选词与 `renderKnowledgeBlock` 预算渲染、导入导出（`novel-kb` v1）。
- 新增 `src/core/knowledge/extract.ts`：后台从正文抽取词条与关系（`callJson`，每批 3 章、失败重试、写 `llm_call_log`、结束后自动扫引用），另有前 3 章预览。
- 上下文注入：`buildChapterContext` 新增 `knowledge` 段（最多 1100 字，按本章焦点与出场人物选取）与铁律 23，明确人物 / 地点 / 势力 / 物品 / 规则以【知识库】为准。
- API：`/api/projects/:id/knowledge`（列表 / 新建）、`/[entryId]`（详情 / 更新 / 删除）、`/relations`、`/sync`（sync / scan）、`/extract`（后台任务，busy 返回 409，DELETE 取消）、`/export`、`/import`。
- UI：新增 `/projects/:id/knowledge` 页面，左侧类型 / 状态筛选 + 搜索 + 列表，右侧编辑表单、关系面板、引用章节、冲突提示、统计条；顶部提供同步、扫引用、后台抽取、导入导出。侧栏新增「资料 → 小说知识库」分组，活动任务显示「知识库」。
- 测试：`tests/knowledge.test.ts` 12 例（迁移、重名 / 别名冲突、FTS、索引重建、关系、扫描、同步幂等、上下文注入、导入导出、级联删除）。

### 验证

- 真实库副本（120 章旧书）：同步 32 条词条、扫描 13 章得 56 处引用；知识库段 169 字 / 96 tokens，上下文总估算 3816 tokens。
- `tsc` 0 错、`node --test tests/` 91/91、`next build` 通过，页面 SSR 200。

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
