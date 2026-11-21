import { z } from "zod";
import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { requireLlm } from "../config/store.ts";
import { callJson } from "../llm/callJson.ts";
import type { AuditIssue } from "../audit/audit.ts";

/**
 * 事实候选式检测：先用「摘要 + 状态卡」让模型找可疑的跨章冲突（廉价、1 次/10 章），
 * 再只把涉及的两三章正文给模型确认并给出逐字证据（1 次/组）。
 *
 * 与整段重读相比：输入从「每 3 章 ~2 万字」降到「摘要 1 千字 + 状态 1 千字」，
 * 调用从 22 次降到 2–4 次；代价是依赖摘要/状态卡本身的质量。
 */

const candidateSchema = z.object({
  candidates: z
    .array(
      z.object({
        type: z.string().min(2).max(20),
        chapters: z.array(z.number().int().min(1)).min(1).max(4),
        reason: z.string().min(4).max(160),
      }),
    )
    .max(6)
    .default([]),
});

const confirmSchema = z.object({
  confirmed: z
    .array(
      z.object({
        severity: z.enum(["error", "warn", "info"]).default("error"),
        type: z.string().min(2).max(20),
        chapters: z.array(z.number().int().min(1)).min(1).max(4),
        description: z.string().min(6).max(240),
        suggestion: z.string().max(200).default(""),
        evidence: z
          .array(z.object({ chapter: z.number().int().min(1), quote: z.string().min(6).max(240) }))
          .min(1)
          .max(4),
      }),
    )
    .max(6)
    .default([]),
});

interface Pick {
  type: string;
  chapters: number[];
  reason: string;
}

function dossier(projectId: string, chapters: number[], db: Db): string {
  const rows = db
    .prepare(
      `SELECT c.chapter_idx, c.title, s.l1, s.l2, cs.state_json
       FROM chapter c
       LEFT JOIN chapter_summary s ON s.chapter_id = c.id
       LEFT JOIN chapter_state cs ON cs.chapter_id = c.id
       WHERE c.project_id = ? AND c.chapter_idx IN (${chapters.map(() => "?").join(",")})
       ORDER BY c.chapter_idx`,
    )
    .all(projectId, ...chapters) as unknown as {
    chapter_idx: number;
    l1: string | null;
    l2: string | null;
    state_json: string | null;
  }[];
  const lines: string[] = [];
  for (const r of rows) {
    const parts: string[] = [`第${r.chapter_idx}章`];
    if (r.l1) parts.push(`摘要：${r.l1}`);
    if (r.l2) parts.push(`经过：${r.l2.slice(0, 100)}`);
    if (r.state_json) {
      try {
        const st = JSON.parse(r.state_json) as {
          numbers?: { metric: string; value: number }[];
          items?: { name: string; status: string; holder?: string }[];
          rank?: string;
          location?: string;
          timeLeft?: { what: string; at: string }[];
        };
        if (st.numbers?.length) parts.push(`数值：${st.numbers.map((n) => `${n.metric}=${n.value}`).join("，")}`);
        if (st.items?.length) parts.push(`物品：${st.items.map((i) => `${i.name}=${i.status}${i.holder ? `(${i.holder})` : ""}`).join("，")}`);
        if (st.rank) parts.push(`阶位：${st.rank}`);
        if (st.location) parts.push(`地点：${st.location}`);
        if (st.timeLeft?.length) parts.push(`倒计时：${st.timeLeft.map((t) => `${t.what}@${t.at}`).join("，")}`);
      } catch {
        /* 状态卡坏掉就只用摘要 */
      }
    }
    lines.push(parts.join("｜"));
  }
  return lines.join("\n");
}

function pickBodies(projectId: string, chapters: number[], db: Db): string {
  const rows = db
    .prepare(`SELECT chapter_idx, content FROM chapter WHERE project_id = ? AND chapter_idx IN (${chapters.map(() => "?").join(",")}) ORDER BY chapter_idx`)
    .all(projectId, ...chapters) as unknown as { chapter_idx: number; content: string }[];
  return rows
    .map((r) => {
      const t = r.content;
      const mid = Math.max(0, Math.floor(t.length / 2) - 800);
      const parts = [t.slice(0, 2200)];
      if (mid > 2200) parts.push(`……（中段）……${t.slice(mid, mid + 1600)}`);
      parts.push(`……（结尾）……${t.slice(-1200)}`);
      return `【第${r.chapter_idx}章正文】\n${parts.join("\n")}`;
    })
    .join("\n\n");
}

export async function reviewFactsByCandidates(
  projectId: string,
  range: { from: number; to: number },
  ctx: { signal?: AbortSignal; setProgress?: (p: { message?: string; done?: number; total?: number }) => void },
  db: Db = ensureMigrated(),
): Promise<{ issues: AuditIssue[]; unverified: number; calls: number }> {
  const cfg = requireLlm(db);
  const rows = db
    .prepare(`SELECT chapter_idx FROM chapter WHERE project_id = ? AND word_count > 300 AND chapter_idx BETWEEN ? AND ? ORDER BY chapter_idx`)
    .all(projectId, range.from, range.to) as unknown as { chapter_idx: number }[];
  const all = rows.map((r) => r.chapter_idx);
  if (all.length < 2) return { issues: [], unverified: 0, calls: 0 };

  const groups: number[][] = [];
  for (let i = 0; i < all.length; i += 10) groups.push(all.slice(i, i + 10));

  let calls = 0;
  const issues: AuditIssue[] = [];
  let unverified = 0;
  const total = groups.length;
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi]!;
    ctx.setProgress?.({ message: `事实候选核对（${group[0]}–${group[group.length - 1]} 章）`, done: gi, total });
    const text = dossier(projectId, group, db);
    let picks: Pick[] = [];
    try {
      const { value } = await callJson({
        cfg,
        schema: candidateSchema,
        stage: `audit.candidates.${group[0]}-${group[group.length - 1]}`,
        maxTokens: 900,
        temperature: 0.1,
        timeoutMs: 120_000,
        repairs: 1,
        signal: ctx.signal,
        system: [
          "你是长篇小说的连续性编辑。下面给出若干章的摘要与状态卡（不是全文）。",
          "只找「跨章硬矛盾」：同一人物的名字/身份/称呼、物品状态或归属、数值余额、时间线/倒计时、人物不该知道的信息。",
          "不要报文风、节奏、铺垫、单章内部修辞问题。没有可疑点就返回空 candidates。",
          '【输出】{"candidates":[{"type":"物品","chapters":[3,4],"reason":"玉佩第3章碎了，第4章又戴着"}]}',
        ].join("\n"),
        user: text,
      });
      calls += 1;
      picks = value.candidates as Pick[];
    } catch {
      calls += 1;
      picks = [];
    }
    if (!picks.length) continue;

    const involved = [...new Set(picks.flatMap((p) => p.chapters))].filter((c) => all.includes(c)).sort((a, b) => a - b);
    if (!involved.length) continue;
    try {
      const { value } = await callJson({
        cfg,
        schema: confirmSchema,
        stage: `audit.confirm.${involved.join("-")}`,
        maxTokens: 1400,
        temperature: 0.1,
        timeoutMs: 180_000,
        repairs: 1,
        signal: ctx.signal,
        system: [
          "你是连续性审核员。下面是候选冲突涉及的章节正文（节选）与候选理由。",
          "只确认能在正文里找到逐字原句的矛盾；每条的 evidence.quote 必须是从正文里原样复制的句子（6–80 字）。",
          "理由不成立、证据找不到、只是叙述顺序或记忆转述的，一律不报。",
          '【输出】{"confirmed":[{"severity":"error","type":"物品","chapters":[3,4],"description":"…","suggestion":"…","evidence":[{"chapter":3,"quote":"..."}]}]}',
        ].join("\n"),
        user: `候选：\n${picks.map((p) => `- [${p.type}] 第${p.chapters.join("、")}章：${p.reason}`).join("\n")}\n\n${pickBodies(projectId, involved, db)}`,
      });
      calls += 1;
      const raw = (value.confirmed ?? []).map((c) => ({
        ...c,
        chapters: c.chapters.filter((n) => all.includes(n)),
        description: c.description,
        suggestion: c.suggestion,
        source: "llm" as const,
      })) as AuditIssue[];
      // 证据核对交给调用方统一做（groundAuditIssues），这里只产出候选结论
      issues.push(...raw.filter((i) => i.chapters.length > 0));
    } catch {
      calls += 1;
    }
  }
  ctx.setProgress?.({ message: "事实候选核对完成", done: total, total });
  return { issues, unverified, calls };
}
