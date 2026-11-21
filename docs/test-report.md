# v0.0.5 全链路测试报告

- 时间：2026-11-21
- 环境：Windows / Node 26.8 / Next.js 15.5 / `node:sqlite` / 模型 deepseek-chat
- 服务：`http://127.0.0.1:3210`（`node scripts/start.mjs`）
- 结论：核心链路可用，发现并修复 5 个真实缺陷；单元测试 24/24、类型检查 0 错；短篇端到端两次跑通；剩余的 14 条问题来自测试样书本身的设定冲突，不是工具故障。

## 一、测试范围

| 层 | 方法 | 结果 |
| --- | --- | --- |
| 单元 | `node --test tests/`（patch/audit/state/continuity/number/gates） | 24/24 通过 |
| 类型 | `npx tsc --noEmit` | 0 错 |
| API | 直接用 HTTP 打 47 个路由中的核心 20 个 | 见第三节 |
| UI | 12 个页面 GET 200 + 关键按钮文案存在 | 通过（页面为客户端渲染，只做壳冒烟） |
| E2E | `scripts/e2e-novel.mjs`：立项→总览→大纲→开篇→章纲→正文→检测→意见→修复 | 2 次 exit 0 |
| 产品入口 | 审计页「自动修复全书」POST `/repair` | 跑通，含回滚与终检 |
| 数据层 | 备份/删除/导出/取消/并发 409 | 通过 |

## 二、端到端样书

1. `01M7YRC0J57152P9Y89VQX2K2Q`《快穿：系统让我清算全世界》
   - 女频/幻言/快穿，8 章，21,464 字，13 块总览已确认。
   - 全书大纲、卷 1 契约（契约层报「积分收支不平/阶位倒退」，已按设计存 error 而不阻塞）、4–8 章章纲、8 章正文、8 张摘要与状态卡齐全。
   - 检测：14 error / 1 warn；均为样书真实矛盾（兄弟关系、积分 1150/1180、烟灰缸复用、记账本归属、证据链 2/2.5/3、时间线「明天」串线）。
2. `01M7YT2CC1N0WWDDB3HP9HCMPT`（e2e 脚本生成）
   - 8 章 22,690 字；检测 14 error / 7 warn（过滤 2 条无证据）；意见「主角名统一为阿昭」定位 2 处，全部 applied。

## 三、API 实测

- 生成类：`/brief`、`/brief/confirm`、`/overview`、`/overview/commit`、`/outline`、`/outline/volume/1..3`、`/opening/plan`、`/opening/run`、`/outline/chapters`、`/chapters/batch`、`/audit`、`/audit/fix`、`/repair`、`/reviews`、`/reviews/[id]`、`/state/rebuild`、`/ledger/extract`、`/foreshadows/sync`。
- 运维类：`/api/admin/backup` 200 且落盘；export md/txt/skill-bundle 200，非法格式 422；`DELETE /tasks` 取消成功（status cancelled）；审计运行中再启 `state.rebuild` → 409 BUSY；`count:99` 被夹到 5；非法 `from` 回落 1。
- 缺陷口径：`GET /api/projects/<id>` 405、`GET /chapters` 404 —— 这两条路由只实现了 PATCH/DELETE，属设计缺口，暂未补。

## 四、发现并修复的缺陷

1. **空正文保存会清空章节（数据丢失）**
   - 复现：`PATCH /chapters/1 {content:""}` → 200，章节变 0 字。
   - 修复：`cjk < 200` 拒绝（422）；原章 >400 字时删除超过 60% 也拒绝；已从 `chapter_version` 恢复样书第 1 章。
2. **中文数字导致状态卡数值为空**
   - 复现：正文写「一千二/四百五/三百五十」，状态卡 numbers 全空 → 契约对账失效。
   - 修复：新增 `cnNumbers`（标准与口语省略读法），`numberInQuote` 同时接受阿拉伯数字与中文数字；提示词要求换算。
3. **截断章节无法识别**
   - 复现：样书第 8 章 989 字，结尾「外面站着五六个穿工」戛然而止，旧门禁只卡 300 字下限，判定通过。
   - 修复：新增门禁 14「章节完整度」（error）；审计本地检查新增「截断」问题；生成时若结尾未收束会自动补写一次结尾。
4. **截断章无法自动修复**
   - 修复：`fixAuditIssues` 对 `type==="截断"` 走「补完结尾」：模型只续写 150–400 字收束，写 `chapter_version(source=repair)`，可回滚。实测第 8 章 989 → 1,586 字，门禁转 pass。
5. **开篇 1–3 章没有状态卡**
   - 修复：`opening/run` 两条分支写完后抽 `chapter_state`；已回填样书 1–3 章。

## 五、自动修复实测

- 入口：`POST /api/projects/<id>/repair {maxRounds:8,fixBatch:8}`。
- 结果：开跑 9 条，解决 6、回滚 2、跳过 0；开跑清单 resolved 5 / retained 4，复查另检出 12 条新表述（措辞波动）。
- 回滚原因：补丁引入新矛盾（负数/跨章链），安全阀按设计生效。
- 截断单条修复：`{done:1}`，正文 989 → 1,586 字。

## 六、已知问题与风险

1. 检测器同一文本重跑有 ±10 条波动（等价事实换表述），报告条数只能横向看趋势，纵向以「开跑清单 resolved/retained」为准。
2. 结构性问题（多章互斥、跨 4 章以上）仍转人工 `needsRewrite`；自动定点修复单轮成功率约 70–80%。
3. 契约质量取决于大纲模型：卷契约可能出现收支不平/阶位倒退，当前存 `error` 不阻塞生成，需要作者在大纲页回改后点「按当前大纲重新校验」。
4. UI 只做了 HTTP 壳冒烟，客户端交互没有自动化（无 Playwright 依赖）。
5. 样书前 3 章由开篇计划生成，缺少逐章章纲，审计会稳定报「章纲」warn（设计如此）。

## 七、复现命令

```powershell
node scripts/start.mjs            # 起 3210
npx tsc --noEmit                  # 类型
node --test tests/                # 24 项单测
node scripts/e2e-novel.mjs        # 全链路（约 6–10 分钟）
node -e "fetch('http://127.0.0.1:3210/api/projects/<id>/repair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({maxRounds:8,fixBatch:8})}).then(r=>r.text()).then(console.log)"
```
