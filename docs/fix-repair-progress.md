# 连贯性检测 · 定点修复 进度备忘（2026-11-27 01:50 暂停）

用户原话（m02245）：「你这根本不好修复成功啊」——指全文检测页「一键修复全部」跑完仍是「解决 0 · 仍存在 1」。
本轮已把「修不成功」的链路逐层修掉，实测从「0 成功」变成抽样多数能修。

## 一、已改的代码（都已 tsc 通过）

| 文件 | 改动 | 解决什么 |
| --- | --- | --- |
| `src/core/audit/numericEdit.ts` | ①SYSTEM 规则 3 允许「证据里本来就是负数」时把后续值统一成负数；②新增 `negativeBaselineAllowed(issue, text)`；③`baselineKeyValue` / `keyValueOf` 做基准校验；④模型把负数写成正数时按基准自动补符号，差得更大则丢弃并带反馈重试一次；⑤`countOccurrences` + 补丁带 `all` | 第 1/2 章积分 −100↔500 这类唯一正确解是负数的矛盾，原来被三处负值保护全部拦掉 |
| `src/core/audit/fix.ts` | ①`introducedHardConflict(res, issue)` 只回滚「证据之外的新负数」；②新增 `numericConflictGone()` 规则复核（该键只剩一个值且等于最早证据基准即算解决），`verdict.resolved || rulesOk` 才落库；③复检提示词加「已改成同一个值且别处无旧值就必须判 resolved」；④新增 `withRetry()`（`LlmError.retryable` 时重试 3 次）包住 `editNumbers` / `proposePatches` / `fixIssueBySentence` / `verifySingleIssue`；⑤`FIX_DEBUG=1` 打补丁、复检结论、异常栈 | 复检过严导致「明明改对却被回滚」；502/超时被误算成「修不了」 |
| `src/core/audit/patch.ts` | `PatchProposal` 增加 `all?: boolean`；`applyPatches` 支持同一句多处一起替换，并按 `章|find|replace` 去重 | 面板行在章内被写了两遍时 `find 在正文中出现多次，不唯一` |
| `tests/patch.test.ts` | 新增两个用例：`all=true` 全部替换（含 `restoreChapters` 还原）、不传 `all` 仍拒收 | 回归保护（该文件 8 pass） |
| `data/_fix_batch.ts` | 按 `fingerprint` 重新定位 issue（修「报告被重写 → 索引漂移」）、日志带失败原因 | 批量实测可信 |

## 二、实测（副本库 `data/_fix_test.db`，从 `data/novel.db` 复制，不碰用户库）

- 单条：0 号（能力·积分 1–2 章）→ 已解决。
- 抽样 9 条（0/4/5/14/21/28/32/40/43），暂停前完成 3 条：0、4、5 全部「已解决」。
- 改动前同一条 issue 是「补丁已回滚 / 复检未通过」，即 0 成功。
- 早前一轮 8 条抽样（未加 withRetry、索引会漂移）是 5 成功 3 回滚；其中 28 号单独重跑已成功 → 部分「回滚」是模型随机性 + 502 抖动，不是必败。

## 三、下次继续时按这个顺序

1. `rm -f data/_fix_test.db* && cp data/novel.db data/_fix_test.db`
2. `NOVEL_DB=data/_fix_test.db node --experimental-strip-types data/_fix_batch.ts 0 4 5 14 21 28 32 40 43`（后台跑，3–5 分钟/条）
3. 看 `data/_fix_batch.md` 合计行统计「已解决 / 回滚 / 转人工」；回滚多时用 `FIX_DEBUG=1` 看是 verdict 判死还是异常。
4. 达标后把数字补进 `docs/continuity-detection-report.md` 3.6 节，再决定是否对用户库跑「自动修复全书」（先备份 `data/novel.backup-*.db`）。
5. Windows 下 `job_kill` 不一定杀掉 node 子进程，必要时用 `Get-CimInstance Win32_Process -Filter "name='node.exe'"` 找 `_fix_batch.ts` 再 `Stop-Process`。

## 四、仍未处理的

- 转人工类（`needsFullRewrite`，跨章过多）本来就不自动改，页面会写明原因；「一键修复全部」的计数里别把它当失败。
- 51–63 章（新增章节）还没跑过全文检测。
