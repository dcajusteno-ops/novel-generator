# 《快穿：她靠还债成神》复读修复记录

项目：`01M81RSPA84F3TKHTYWKHCH817`｜50 章｜修复时间 2026-11-26｜数据来源 `data/novel.db`

## 一、问题诊断

原有正文 157064 字里，**732 段逐字复读、797 段近似复读**，另有大量「跨段半句拼接」。不是某一章写崩，而是四类损伤叠在一起：

| 类型 | 表现 | 典型章 |
| --- | --- | --- |
| A 整章跑飞 | 模型进入自回归复读，同一段成环 6–15 次，单章字数是正常的 2.5–5.5 倍 | 7（7268 字）、12（12209）、17（11191）、16（6148）、15（5529）、42（6133） |
| B 半句拼接 | 一段 = 自己的上半句 + 前面某段的一整句，读起来像「话没说完就接上别的段」 | 26、29、30、33、48、45 |
| C 短行复读 | 不到 12 字的面板行/短台词被重复十几次，旧的去重阈值抓不到 | 25、45、48、30 |
| D 整段改写变体 | 同一情景被改写 5 遍（句子不同、意思一样），靠「整行完全相同」永远抓不到 | 44、42、24 |

根因有两条：

1. **落库时的清洗太晚、太弱**。`src/core/chapters/sanitize.ts` 是 11-24 21:18 才加进来的，而 7/12/15/16/17 这些章是 11-23~11-24 17:40 生成的，落库时没有去重；旧判据只认「整行完全相同且 ≥12 字」，所以短行复读、近似变体、半句拼接全部漏网。
2. **续写拼接有 bug**。`writeChapter` 字数不够时会续写，旧的写法是 `full = full + "\n\n" + add`，模型续写爱把上一段开头重抄一遍，于是段末粘出半截重复句。这是 B 类损伤的直接来源，光靠清洗修不干净，必须从拼接处修。

## 二、修了什么

### 1. 清洗器（`src/core/chapters/sanitize.ts`，新增）

统一入口 `sanitizeChapterText`，按顺序流水线跑：

| 步骤 | 函数 | 解决 |
| --- | --- | --- |
| 1 | `normalizeStraightQuotes` | 半角 `"` 统一成中文引号（ch30 有 315 个） |
| 2 | `dedupeRepeatedParagraphs` | 原有：整行逐字重复（≥12 字） |
| 3 | `dedupeNearRepeatedParagraphs` | 去标点后整行相同（≥8 字） |
| 4 | `collapseNearDuplicateParagraphs` | 整段改写变体：句子集 Jaccard ≥0.5 且共享 ≥2 句，或短段是长段前缀（截断重发型），成组只留最长 |
| 5 | `collapseRepeatedShortLines` | 短行连续复读（面板行、短台词），≥3 次折叠 |
| 6 | `dedupeSentenceLoops` | 段内成环句 |
| 7 | `dedupeRepeatedSentences` | 跨段重复句（≥14 字只留第一次），修 B 类半句拼接 |

阈值都偏保守：1–6 章这类干净正文跑完 0 改动（有测试守着），短句（「不。」「你猜。」）不参与去重。

### 2. 写章管线（防再犯）

- `write.ts` 的 `cleanChapterText`、`trim.ts` 的 `cleanText` 全部改为走 `sanitizeChapterText`；
- 新增 `joinContinuation(base, add, minOverlap = 24)`：续写拼接前先找到两段的最长重合（最多 1200 字），剪掉重叠再拼，续写两处都已替换；
- `chapterContext.ts` 铁律新增第 25 条「不许复读：同一段落、同一句话全章只出现一次；系统面板数值行同一组只写一次」；
- `quality/gates.ts` 新增 **门禁 26「复读」**：逐字复读、近似复读段、跨段重复句三项合算，逐字 >0 或近似 ≥3 段或重复句 ≥4%（且 ≥40 字）判 **error**，新章不通过就退回重写。

### 3. 单章清洗入口（UI/API）

`POST /api/projects/[id]/chapters/[idx]/clean` 现在会回显「删掉 N 段近似复读 / 合并 N 段变体」，章节页提示同步更新。清洗写入的是 `chapter_version.source='repair'`，旧稿保留。

### 4. 批量修书（`data/_fix.ts`）

- `node data/_fix.ts clean [章号...]`：程序化清洗，改动率超过 50% 自动跳过（防误删）；
- `node data/_fix.ts rewrite <章号...>`：按 `chapter_summary` + `outline_chapter` 整章重写，校验字数区间、复读、结尾标点、对话占比、短行重复，**不合格不写库**；字数不够自动续写补齐（`joinContinuation` 拼接）；
- 落库一律追加 `repair` 版本 + 重建检索索引 + 重抽 `chapter_state`（保证下一章的上下文吃的是新稿）；
- `node data/_fix.ts topup <章号...>`：只往章尾续写补字数（喂进「下一章开头 220 字」保证接得上），`tidyTail` 收尾（删掉引号不配对的残段、截到最后一个句末标点）。

### 5. 局部修补（`data/_polish.ts`，第二轮）

整章重写和程序化清洗之后，还剩一些「个别句子被截断/两段粘在一起」的小损伤。再整章重写会伤到已经改好的正文，所以单独做了一个只改点名段落的流程：

- 体检：`flagsOf()` 扫出问题段——引号不配对、面板未闭合、段末没标点、形容词后裸逗号 / 重复虚词 / 标点连排、以及「同段变体拼接」（前 12 字重合、或首尾 18 字重合且占比够大的相邻段）；
- 修补：把**带段号的全文 + 问题清单**给模型，只让它返回 `{para, action:"replace"|"delete", text}`；
- 护栏（关键，模型很容易顺手把正文改坏）：
  - 只有判为「同段变体拼接」的段才允许 delete，其他段只能 replace（第一版没有这条，模型直接把一整段剧情删了）；
  - 替换段长度必须在原段 45%–180%，必须自带收尾标点、引号配对，原段有对白引号的不许改成纯叙述；
  - 只接受问题清单里点到段号的修改，其余段落模型改了一律忽略；
  - 改完整章再过一遍：字数变化 ≤20%、无逐字/近似复读段、无残留变体对；不过就重试一次，再不过就**不写库**。
- 结果（16 章）：14 2419、17 2830、18 2483、21 2198、23 1717→topup 2274、27 2693、29 2472、30 2528、31 2235、32 2493、36 2407、39 2398、43 2370、47 2190、48 2492、50 2499，详见 `data/_polish_report.md`。

## 三、结果

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 全书字数 | 157064 | **121064**（-22.9%） |
| 逐字复读段 | 732 | **0** |
| 近似复读段 | 797 | **0** |
| 12 字以上跨段重复句字数 | 38054 | **56** |
| 语句破损（`data/_glitch.ts`） | 19 处 | **0 处** |
| 增长链（`data/_chain.ts`） | 20 对 / 13 章 | **0** |
| 需重写的章 | 17 + 6（补重写） | **0** |
| 低于字数下限（1980 字）的章 | 11 章 | **0 章**（最低 2007） |

- 26 章整章重写：7、10、12、13、15、16、17、24、25、26、27、29、30、33、35、36、37、38、40、42、44、45、47、48、49、50（逐章前后字数见 `data/_verify.md`）；
- 9 章程序化清洗：8、18、19、21、23、31、32、43、46；
- 其余章节本来干净，零改动；
- 16 章局部修补：14、17、18、21、23、27、29、30、31、32、36、39、43、47、48、50；
- 12 章续写补齐到 2200 字以上：10、17、23、25、26、30、33、38、40、42、45、47；
- 全 50 章字数 2007–2831，**无低于 softMin（1980）的章**；
- 拼接审计（`data/_splice_audit.md`）：48 章干净、2 章「微损」（ch8 15 字、ch21 12 字，都是刻意的呼应句）、**0 章需重写**；
- 复读门禁（门禁 26，`data/_gate_scan.ts`）：48 章 pass，2 章 warn（ch8 15 字、ch17 29 字，均为有意重复）；
- 章节状态：**accepted 17 / generated 33**（`data/_accept.ts` 把原本没审完的 17 章推进为 accepted，复读、门禁体检结果见 `data/_accept.md`）。

## 四、怎么回滚

- 单章：`chapter_version` 里旧版本都在（原本是 `source='gen'`，修复追加的是 `source='repair'`）。

  ```sql
  -- 看某章的历史版本
  select version, source, word_count, note, created_at
  from chapter_version where chapter_id = (select id from chapter where project_id='01M81RSPA84F3TKHTYWKHCH817' and chapter_idx=12)
  order by version;
  ```

- 整库：修复前的完整备份 `data/novel.backup-20261126-124123.db`（52MB），停服务后直接替换 `data/novel.db` 即可。

## 五、遗留与建议

1. **已处理**：11 章偏短 → 已续写补齐；17 章 `needs_review` → 已推进为 `accepted`；语句破损 → 已修到 0；增长链 → 0。
2. **ch18 的历史垃圾版本**：`chapter_version` 里 v1/v2 是 29613 字的一次跑飞稿，现行版本才是正文，可择机清理。
3. **模型侧**：本书主要用 `Doubao-Seed-Code` 生成，单轮输出偏短（1300–1700 字）且偶发复读；`deepseek-chat` 在这个网关不可用、`kimi-k3.1-pro` 未授权。建议写章时保持 `maxTokens` ≥ 8192 并让门禁 26 兜底。
4. **第 51 章之后**：新章落库时会走 `cleanChapterText`（七步清洗）+ 门禁 26，重写/续写路径也已接 `joinContinuation`，正常情况下不会再攒出这种复读。真出现了，`data/_polish.ts` 和 `data/_fix.ts rewrite` 可以直接复用。

## 六、代码改动与测试

改动文件（`git diff --stat` 9 文件 +196/−30，另新增 2 文件）：

```
 M src/app/api/projects/[id]/chapters/[idx]/clean/route.ts
 M src/app/api/projects/[id]/chapters/[idx]/route.ts
 M src/app/projects/[id]/chapters/[idx]/page.tsx
 M src/core/chapters/trim.ts
 M src/core/chapters/write.ts
 M src/core/context/chapterContext.ts
 M src/core/quality/gates.ts
 M src/mcp/tools.ts
 M tests/gates.test.ts
?? src/core/chapters/sanitize.ts
?? tests/sanitize.test.ts
```

测试：`node --test tests/` → **207 pass / 0 fail**（新增 33 条：清洗器 28、复读门禁 3、其余 2）；`npx tsc --noEmit` 通过。

## 附：本次用到的脚本（都在 `data/`，已 gitignore）

| 脚本 | 用途 |
| --- | --- |
| `data/_fix.ts` | 批量清洗 / 整章重写 / 续写补齐（`clean`、`rewrite <章号>`、`topup <章号>`） |
| `data/_polish.ts` | 局部修补：只改点名的损伤段（`--dry` 只看方案） |
| `data/_glitch.ts`、`data/_chain.ts` | 语句破损扫描、段间增长链审计 |
| `data/_accept.ts` | 审稿推进（`--apply` 才落库） |
| `data/_gate_scan.ts` | 逐章跑门禁 26（复读） |
| `data/_verify.mjs` | 对比修复前备份与当前库，出逐章前后对比表 |
| `data/_splice_audit.ts` | 拼接损伤审计（段内成环、跨段重复句、拼接段） |
| `data/_residual_scan.mjs`、`data/_residual_ctx.mjs` | 残余重复句统计与定位 |
| `data/_patch_text.ts`、`data/_patch45.ts` | 定点改字（写 repair 版本 + 重抽状态卡） |
| `data/_damage.py`、`data/_before_stats.mjs` | 修复前损伤统计 |
| `data/_probe_one.ts`、`data/_probe_pairs.ts`、`data/_show_paras.mjs` | 逐章/逐段排查工具 |
