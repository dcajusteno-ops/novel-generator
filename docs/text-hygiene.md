# 正文卫生：稿务编号与现实专名

这本书（《快穿：她靠还债成神》，`01M81RSPA84F3TKHTYWKHCH817`）在生成过程中出现两类「出戏文本」，
以下是现象、根因、修法和验证记录。

---

> **⚠️ 2026-11-28 更新（v0.0.40.1）**
> 本文记录的是 v0.0.36 之前的**谐音方案**。该方案已废弃：现在统一用**架空代称**——
> 华为→玄枢、微信→雁信、淘宝→万宝阁、中国→华国、日本→樱花国、地球→蓝星、联合国→万国联盟。
> 内置表 129 条，按版本号（`term_builtin_version`）在启动时合并升级；下文出现的「华威 / 威信 / 抖乐 / 京西」
> 等仅为当时的历史记录，不再生效。现行说明见 README「六、名词替换词表」。

---

## 一、「第几卷 / 第几章 / 上一章」写进正文

### 现象
- 系统面板任务文本里带稿务编号：
  - 第 73 章：【任务「揭露毒保姆」完成确认（第72章）：积分+1500…】
  - 第 76 章：【新主线任务（第6卷）：29天内夺回「…」专利所有权…】
- 叙述里出现「上一章」：第 19、21、23、25、29、40、59、61、78、79 等章，共 15 章被改，
  例：「和**上一章**假妹妹左眼里藏的标记一模一样」「调出**上一章**在法院门口拍的陈道平的照片」
  「【当前积分：1000（**上一章**结算）+1500-750+50=1800！】」。

### 根因
1. `src/core/context/chapterContext.ts` 的【本卷卷纲】把稿务编号直接写进提示词：
   `第 ${vol.idx} 卷《…》（第 ${from}–${to} 章），本章是第 ${k} 章 / 共 ${n} 章`，
   节拍行还有 `（约第 ${chapterHint} 章）`；
2. 系统提示的「铁律 22」只禁了「输出 markdown / 章节标题行」，没禁**正文里的编号**，
   模型就把「第 72 章」「第 6 卷」当成任务编号抄进面板；
3. 「上一章」来自模型对【近六章脉络】【上一章摘要】这些上下文标签的模仿。

### 修法（第二版：改代称，不删词）

> 第一版把品牌换成了「手机」「聊天软件」这类泛称，读起来像把词删掉了。2026-11-28 按用户要求重做为**音近的虚构代称**：句子结构、词性、长短都不变，读者仍知道那是什么东西，但不会对上现实公司。

1. **词表替换**：`src/core/chapters/realia.ts`
   - `sanitizeRealia(text)`：按「先长后短、先具体后笼统」的规则表替换，规则全部用无 flag 的 RegExp 存、应用时补 `g`；
   - `countRealTerms(text)`：按「依次替换」计数（否则「华为手机」会被两条规则各算一次）。
   - 典型映射：`华为→华威`、`三星→三兴`、`小米→米家`、`红米→穗米`、`苹果手机→苹谷手机`、
     `微信→威信`（`微信支付/转账→威信转账`、`微信群→威信群`）、`支付宝→支付保`、`淘宝→淘贝`、`京东→京西`、`京东物流→京西速运`、
     `抖音→抖乐`、`快手→慢手`、`微博→微薄`、`百度云→百渡云`、`B站→弹幕站`、`知乎→知呼`、`QQ→扣扣`、
     `美团/饿了么→美美外卖`、`滴滴+车/司机/二十分钟→嘀嗒…`；汽车 `奔驰→奔弛`、`宝马→宝玛`、`奥迪→奥德`、`特斯拉→泰斯拉`；
     餐饮服饰 `星巴克→星巴客`、`麦当劳→麦丹劳`、`肯德基→肯德鸡`、`可口可乐→可乐汽水`、`耐克→耐可`、`优衣库→优衣仓`。
   - 拟声词不误伤：`对讲机「滴滴」响了两声` 保持原样（只在 `滴滴+车/司机/二十分钟…` 时替换）。
   - 词表外的专名**不删**，留给门禁 27 提醒，人工决定给他一个什么代称。
2. **清洗链路**：`sanitizeChapterText` 第一步 `sanitizeRealia(...)`，生成落库与手动清洗都会过一遍。
3. **提示词**：铁律 27「不写现实专名，改写成虚构代称（华威手机、威信、抖乐…这类音近的假名），不要写成『那台手机』这种泛称」。
4. **门禁**：`src/core/quality/gates.ts` **27 现实专名**（≥4 处 error，1–3 处 warn），右栏「质量」里可见。

### 验证（第二版）
- 从清洗前快照 `data/_realia_before.db` 取原文，用新代称表重跑 1–116 章：**66 章被改写**（`data/_realia_v2_report.md`），改后全库 `countRealTerms` 合计 **0 处**。
- 代称落库计数：华威 209、三兴 152、威信 60、穗米 9、抖乐 4、米家 4、奥德 2、微薄 2、京西 1、支付保 1、百渡 1、弹幕站 1。
- 前后对照（`data/_alias_sample.md` 摘录）：
  - `原主那台破华为机` → `原主那台破华威…`
  - `用我兜缝那台旧三星` → `用我兜缝那台旧三兴`
  - `“明月，看微信。”` → `“明月，看威信。”`
  - `正趴在桌上刷抖音` → `正趴在桌上刷抖乐`
  - `印着“京东物流”的纸箱` → `印着“京西速运”的纸箱`
- 回填脚本：`node --experimental-strip-types data/_realia_v2.ts --dry` 看方案，去掉 `--dry` 落库（写 `source='repair'` 版本，note「现实专名改代称」）。
- `tests/realia.test.ts` 7 个用例已改为断言代称（华威/威信/抖乐/京西速运/百渡云/弹幕站/微薄/淘贝/嘀嗒），拟声「滴滴」仍保持原样；全量测试与 `npx tsc --noEmit` 通过。

---

## 回滚与遗留
- 回滚：本轮所有改动都写的是 `chapter_version.source='repair'` 的新版本，旧版本仍在；
  清理前的整库快照：`data/_realia_before.db`。
- 保留：「派出所」「法院」「纪委」这类现实机构名**没有**替换——它们是剧情必需的社会机构，不是品牌；
  如果希望连机构名也虚构成「治安所」「审判庭」，在 `realia.ts` 词表里加一条即可。
- 主动豁免：拟声「滴滴」、量词/人名里的同形词不在替换范围。
- 新章自动生效：51 章之后继续生成时，提示词与清洗两层都会拦住这两类文本；历史 116 章已回填完毕。

---

## 三、名词替换词表：从「写死在代码里」改成「页面可改、全局生效」

### 为什么要改
代称表原来是 `src/core/chapters/realia.ts` 里的常量：只想改一个词也得出代码，而且只在本仓生效一次。2026-11-28 改成 **数据库表 + 管理页面**。

### 数据与读取链路
- 新表 `term_rule`（`src/core/db/schema.sql`）：`source`（匹配式）、`target`（代称，正则里可用 `$1`）、`tag`（标签）、`is_regex`、`enabled`、`builtin`（是否内置）、`priority`（执行顺序）、`project_id`（`NULL` = 全局规则，有值 = 某本书的覆盖规则）。唯一索引是表达式索引 `(COALESCE(project_id,''), source)`。schema 版本 → 16。
- 首次迁移（`src/core/db/migrate.ts` 的 `seedTermRules`）把内置默认表（`src/core/chapters/realiaData.ts`，本次的 81 条代称）灌进表里；**之后一律以表为准**，迁移不会覆盖用户改过的词。
- `src/core/chapters/realia.ts` 改成从表里读规则：`termRules()` 带 5 秒缓存，`invalidateTermRules()` 在增删改后清缓存；**表里一条启用规则都没有时不会偷偷回退内置表**（用户全关掉就是全不换），只有表为空/库不可用才用内置表兜底。
- 新增 `src/core/chapters/termStore.ts`：列表 / 新增 / 修改 / 删除 / 恢复默认 / 试改，负责校验（空词、重复原文、坏正则、替换为空都报中文错）。

### 全局生效范围（贯穿整个项目，不只这本）
所有写作链路最终都过 `sanitizeChapterText`，所以只改这一处就全项目生效：

| 链路 | 入口 |
| --- | --- |
| 自动写作 / 重新生成 | `src/core/chapters/write.ts` 的 `cleanChapterText` |
| 单章清洗按钮 | `src/app/api/projects/[id]/chapters/[idx]/clean/route.ts` |
| 按建议修改 | `src/core/chapters/revise.ts` |
| 去 AI 味 | `src/core/chapters/deslop.ts` |
| 压缩到预算 | `src/core/chapters/trim.ts` |
| 定点修复补丁 | `src/core/audit/fix.ts` |
| 周边内容（开篇/番外等） | `src/core/extras/extras.ts` |
| MCP 工具写作 | `src/mcp/tools.ts` → 同样走 `write.ts` |

「现实专名」门禁 27 读的也是同一张表（`countRealTerms`），所以页面里加的词既会被替换、也会被门禁统计。

### 页面与接口
- 页面：**设置 → 名词替换**（`/settings/terms`，`src/app/settings/terms/page.tsx`）
  - 搜索、按标签筛选、启用/停用开关、行内编辑、删除；
  - 「新增一条」支持普通词（按字面量匹配）与正则（如 `华为(手机|机)` → `华威$1`）；
  - 「恢复内置默认」（保留自定义）/「清空并重置」（只留内置）；
  - 右侧「试改一段」：不写库，直接看当前词表把示例文字改成什么样、命中哪几条。
- 接口：`GET/POST /api/terms`、`PATCH/DELETE /api/terms/[id]`、`POST /api/terms/preview`、`POST /api/terms/reset`。

### 验证
- `node --experimental-strip-types --test tests/terms.test.ts` → **10 pass**（内置灌库并生效、字面量新增/删除、正则捕获、停用/启用、改词即时生效、校验报错、两种重置、试改、全停不外退）。
- 全量测试 **234 pass / 0 fail**；`npx tsc --noEmit` 通过。
- 切换成表驱动后回归：119 章逐章 `sanitizeChapterText(库内正文)` 与库内正文**逐字相同（0 章有差异）**、`countRealTerms` 合计 0 —— 说明换成数据表没有改变既有行为。
- 接口实测：`POST /api/terms` 建了「自测牌饮水机→自测牌净水机」，`/api/terms/preview` 正确替换，`PATCH` 停用、`DELETE` 删除后词表回到 81 条内置。

### 注意
- 词表是**全局**的：换书、换项目共用一张表；如果将来要做「某本书单独的替换规则」，得在 `term_rule` 上加 `project_id` 维度。
- 已经写完的章节不会自动回改：新词只对**之后**的生成/清洗生效；要回填旧章，用 `data/_realia_v2.ts` 那种脚本重跑一遍清洗。

## 四、单本覆盖：同一张词表，某本书可以单独一套叫法

### 规则怎么合并
- 全局规则（`project_id IS NULL`）是打底，所有作品共用。
- 选中某本书时，**同一「原文」有本书规则就用本书的**（可以改代称，也可以 `enabled=0` 表示"本书这条不换"），没有则继续用全局。
- 页面顶部「作用域」下拉：`全局（所有作品共用）` / 某本书。选中某本书后：
  - 「新增一条」只对这本书生效；
  - 全局行右侧出现「本书改叫法」，点一下就能给这本书单独换叫法（生成一条覆盖，改完保存）；
  - 本书覆盖行带「本书覆盖」标签，删掉即恢复用全局；
  - 顶部「恢复内置默认」在本书作用域下变成「清掉这本书的覆盖，跟全局一致」。
- 接口变化：`GET /api/terms?project=<id>`（返回全局 + 本书，全局行带 `overriddenByProject`）、`POST /api/terms`（可带 `projectId`）、`POST /api/terms/override`（`{globalId, projectId, target?, enabled?}` 给某本书建覆盖）、`POST /api/terms/preview`（可带 `projectId`）、`POST /api/terms/reset`（可带 `projectId`）。
- 清洗链路：`sanitizeChapterText(raw, projectId)` → `sanitizeRealia(raw, projectId)`；`cleanChapterText(raw, projectId)` 及 8 个调用点（写作/清洗/修订/去 AI 味/压缩/定点修复/番外/MCP）全部把作品 id 传下去；门禁 27 也按 `ctx.projectId` 计数，保证"页面里看到的规则 = 正文实际用的规则 = 门禁判的规则"。

### 回填脚本（把词表套到已写好的章节上）
```bash
# 只看会改哪些章、不改库
node --experimental-strip-types data/_terms_backfill.ts --dry
# 默认回填《快穿：她靠还债成神》
node --experimental-strip-types data/_terms_backfill.ts
# 指定作品 / 指定章
node --experimental-strip-types data/_terms_backfill.ts --project=<项目id> [--dry]
node --experimental-strip-types data/_terms_backfill.ts --project=<项目id> --chapter=7,8
```
- 做法：逐章 `sanitizeChapterText(content, projectId)`，**有变化才写**一条 `source='repair'` 的新版本（旧版本保留可回滚），字数变化 >15% 视为异常跳过并记进报告。
- 报告：`data/_terms_backfill_report.md`（逐章「改了多少字 / 剩余专名」+ 合计）。
- 2026-11-28 实跑结果：`changed 0 / unchanged 119 / skipped 0 / leftoverTotal 0` —— 这本书上一轮已经全部换成代称，全局词表再跑一遍是幂等的（没有把代称再换一次）。

### 验证
- `tests/terms.test.ts` 扩到 **14 例**，新增：本书改叫法只影响本书、本书停用全局规则、本书新增规则只作用于本书、清空本书覆盖不动全局、章节清洗链路透传 `projectId`。
- 全量测试 **238 pass / 0 fail**；`npx tsc --noEmit` 通过。
- 接口实测（`next dev -p 3210`）：给这本书建覆盖 `华为(手机|机) → 华伟$1` 后，`POST /api/terms/preview` 带 `projectId` 输出「破华伟手机」；删掉覆盖后词表回到 81 条全局规则。
- 迁移实测：旧库（v15，没有 `project_id` 列）启动时先补列再执行 schema，`[db] schema v15 → v16` 正常，无 "no such column: project_id" 报错。

### 注意
- 单本规则也是**数据**，备份 `data/novel.db` 时会一起带走；覆盖行跟着作品走（`term_rule.project_id` 有外键，删作品会级联删掉它的覆盖）。
- 新规则只影响**之后**的生成/清洗；已写好的正文要跑上面的回填脚本才会变。
- 「全局」作用域下新建的规则对所有作品生效，改之前先想清楚是不是只给这本。
