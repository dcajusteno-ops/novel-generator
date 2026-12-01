# 重新生成与自愈链路（v0.0.41.0）

> 这份文档记录「点一次重新生成就应该把一章修好」是怎么实现的，以及自动巡航、任务心跳、规则自检三条相关链路一起做的加固。
> 起因：《快穿：她靠还债成神》第 125 章连续重新生成三次仍显示「质量门禁未通过 / 规则自检 1 处冲突」。

## 一、问题拆解

第 125 章暴露的不是一个 bug，而是四层问题叠在一起：

| 层 | 现象 | 原因 |
| --- | --- | --- |
| 生成 | 点「重新生成」只写一遍，门禁挂了就原样报未通过 | `generate/route.ts` 只调 `writeChapter`，没有任何判定/返修循环 |
| 体检 | 正文改了，面板还挂着旧的「未通过」 | 面板读 `chapter_quality` 最新一条；生成/结算后没有重跑体检入库 |
| 断章 | 语义上明明是断章，却被判「平收」，重写多少遍都过不了 | 门禁只认关键词表 `HOOK_SIGNALS`，125 结尾「今天下午只坐了一个人」一个词都没命中 |
| 对账 | 正文写对了「重新打印一份」，规则自检仍报「物品复活」 | 物品复得只认「找回 / 拿回 / 赎回」，不认「重新打印 / 复印 / 拷贝」；且物品历史从不清理旧记录 |

另外两条独立链路也一起修了：自动巡航被 90 秒心跳 reaper 误杀；前端 `waitForTask` 用「固定次数 × 1.5s」当超时，模型慢一点就报「任务超时」而侧栏仍显示进行中。

## 二、重新生成流水线

入口：`POST /api/projects/:id/chapters/:idx/generate`（页面「重新生成」按钮，SSE 流式）。

```
写第一版 (writeChapter)
  ↓ 体检（computeMetrics + buildGateContext(text) + evaluateGates + judge）
  ↓ 硬失败项为空？──是──► 结束这一轮
  ↓ 否
按失败项返修（repair.ts 的 writeAndRepair，最多 3 次写/改）：
  - 局部问题（章末断章 / 对话占比 / 超长段 / AI 味 / 复读 / 新专名）
      → reviseChapter 定点返修（只修被点名的毛病，保留剧情走向）
  - 伤筋动骨（必达点 / 事实冲突 / 视角 / 截断 / 开头无冲突）
      → 整章重写（writeChapter 自动把上一版失败项写进要求）
  - 同一批门禁定点修过还没动 → 直接改整章重写，不再撞同一堵墙
  ↓ 每次尝试按 scoreGates 打分，记住「最好的一版」
  ↓ 最后一版不如之前某一版 → 回滚到最好那版
  ↓ 只差章末断章 → repairEnding 单独重写最后 3–6 段
  ↓ 与原稿比：这一轮重写不如原稿 → 回滚原稿（不降级）
  ↓
摘要 → 状态卡（force）→ 章末结算 → 重跑体检入库（auditAndStore）
  ↓ 还有跨章规则冲突（auditFacts 里触及本章的 error）
  ↓ → 带冲突说明 revise 一次 → 重抽状态卡 → 再结算 → 再体检（最多 2 轮）
  ↓ 一整轮之后硬性门禁还没过 → 再跑一轮整轮返修（MAX_REPAIR_CYCLES = 2）
```

### 关键文件与接口

| 文件 | 内容 |
| --- | --- |
| `src/core/chapters/repair.ts` | `writeAndRepair(projectId, chapterIdx, opts, db)`；`RepairOptions { signal, onProgress, onDelta, maxAttempts=3, useWriterModel }`；`RepairResult { verdict, gates, wordCount, status, attempts, keptAttempt, restored, endingRepaired }`；`scoreGates` / `hardFails`（`wordCeiling` 不算硬伤）；`restoreContent`（写 repair 版本 + 体检 + 物品清理）；`auditAndStore`（对现正文重检并入库）；`splitEnding` / `repairEnding`（章末兜底） |
| `src/core/chapters/revise.ts` | `reviseChapter`：按门禁 key 或 instruction 定点改；改完用**新正文**重新打分（原来拿库里旧正文打分，会永远判 fail） |
| `src/core/chapters/generate`（路由） | 多轮返修 + 规则冲突闭环；SSE 增加 `note` 事件，把每一步进度推给页面 |
| `src/core/quality/metrics.ts` | `HOOK_PATTERNS`（问句收尾 / 话被打断 / 只·仅＋反常细节 / 人数对不上 / 动作未完成 / 转折见异常）+ `tailPatterns` |
| `src/core/quality/gates.ts` | 章末断章门禁同时看关键词与句式 |
| `src/core/context/chapterContext.ts` | `hookDiscipline`：最后 1–2 段必须推到下一章非看不可的位置，禁总结/感慨/「后来…」 |

### 不降级的保证

`writeAndRepair` 在动手之前先给「库里现有的这一版」打一个基准分（纯规则体检，不调模型）。一轮跑完如果连原稿都不如，就把原稿写回去，并在进度里说明「已保留原来的那一版（不降级）」。这样反复点「重新生成」不会越点越烂，失败尝试留下的版本仍可在版本历史里回退。

## 三、自动巡航

- 巡航每章也走 `writeAndRepair`（`maxAttempts: 3`），与手动重新生成同一套判定；完成文案会写「体检返修 N 次」「章末重写」。
- 门禁返修交给流水线之后，巡航自己的「按右侧未达成项重写一遍」收窄成**只在结算 unresolved 时**才做，避免重复重写。
- 连续两章硬性门禁都不过时暂停（`reason: "blocked"`），进度文案写明是哪几个门禁没过，页面用黄色横幅展示，而不是显示成「完成」。
- 手动单章生成与巡航双向互斥：巡航正在写第 N 章时，单章重新生成返回 409；手动写某章时，巡航不会重复启动。

## 四、任务心跳与前端跟读

问题：模型慢的时候页面报「任务超时，未拿到结果」，侧栏却还显示「进行中」——原因是前端 `waitForTask` 是固定次数循环（如 1200 × 1.5s = 30 分钟），与任务真实存活无关；而 90 秒心跳 reaper 会把仍在跑的巡航判死。

- 心跳自愈：`runner.ts` 的 10 秒心跳与进度写库都带 `status='running', error_json=NULL`（`finished` / `aborted` 时跳过），被 reaper 误判的 row 会在下一次心跳时扶回 running。
- reaper 更保守：跳过本进程 `active` 表里的任务；判死时写 `reaped: true`，页面据此进入 90 秒观察期而不是立刻放弃。
- `startJob` 复用 DB running 行前校验心跳新鲜度，避免复用到僵尸行导致双巡航。
- `JobView` 暴露 `result`（含 `reason`）与 `reaped`，页面能区分「真的失败」与「兜底判死」。
- 前端统一用 `src/app/projects/[id]/wait-task.ts` 的 `waitTask`：running/queued 一直跟；failed 先观察（reaped 时 90 秒）；任务暂时查不到按最后更新时间容忍 5 分钟；连续 fetch 失败 40 次或 24 小时才停。文案统一为「页面先停止跟进，刷新可以重新接上」。
- 已迁移的页面：章节列表、章纲、台账（两处）、本书知识库、番外、全文检测、单章页（修复跟进与「接上正在写的章」）。

## 五、规则自检：物品复活与状态卡残影

- `story_fact` 的物品 history 由 `registerItems` 维护；以前只对「新状态里出现的物品」覆盖/追加，正文重写后消失的物品记录永远留着。现在 `state.ts` 每次落卡前调用 `pruneItemsAtChapter`（`src/core/state/itemHistory.ts`），先清掉本章旧记录再写；`derive.ts`（两处）、`settle.ts`（回滚分支）、`ledger.ts`（台账修正）删状态卡时也会同步清理。
- `factAudit.ts` 的 `loadStates()` 按正文 `text_hash` 过滤过期状态卡，`auditInventory` 还要求「当前章状态卡里确实写着这件物品在手上」才报冲突，避免拿残影吓人。
- 物品复得不再只认「找回/拿回/赎回」，也认「重新打印 / 再打印 / 补印 / 重印 / 复印 / 翻印 / 拷贝 / 拷进 / 扫描 / 拍照留底 / 重做一份」——打印件、复印件、备份盘这类东西重新做一份就是合法复得。

## 六、验证记录

- `npx tsc --noEmit` 干净；`npm test` → **272 个测试全过**（新增 `tests/jobs.test.ts` 6 例、`tests/staleItem.test.ts` 6 例、`tests/hookRepair.test.ts` 7 例）。
- 第 125 章实测（真实服务，非副本库）：
  - 第一次重新生成：首轮体检 `pass`（2237 字，16 门禁 0 fail），`ruleIssues 0`。
  - 第二次重新生成（验证兜底）：第 1 版对话占比没过 → 定点返修（第 2/3 次）仍没过 → 整章重写（第 3/3 次）不如原稿 → 自动回滚原稿，最终仍 `pass`。
  - 面板 `GET /api/projects/:id/chapters/125`：`verdict pass`、16 门禁 0 fail、`ruleIssues []`。
- 章末兜底单独验证（副本库）：把已通过章节的结尾替换成平收 → `repairEnding` 重写后恢复 `pass`。

## 七、已知边界

- 返修质量仍取决于模型：一轮 3 次、最多 2 轮之后仍不过，会保留最好一版并在进度里说明还剩什么没过；不会无限重试。
- 规则冲突的自动返修只处理「触及本章」的 error 级问题，跨章大范围错账仍需在台账页处理。
- `chapter.write` 与巡航互斥是「按章」的：巡航在写别的章时，手动重写另一章不会互斥（正文按章隔离）。
