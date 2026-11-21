import { z } from "zod";
import { ensureMigrated } from "@/core/db/migrate";
import { getProject } from "@/core/db/repos/project";
import { CHAIN_METRICS, applyChainPlan, buildChain, planChain, type ChainMetric } from "@/core/continuity/chainPlan";
import { fail, handleError, ok, readJson } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

function asMetric(raw: string | null): ChainMetric | null {
  return (CHAIN_METRICS as readonly string[]).includes(raw ?? "") ? (raw as ChainMetric) : null;
}

/** GET ?metric=积分 → 该指标的余额链（每章终值、收支、冲突） */
export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const metric = asMetric(new URL(req.url).searchParams.get("metric")) ?? "积分";
    const db = ensureMigrated();
    return ok({ metrics: CHAIN_METRICS, chain: buildChain(id, metric, db) });
  } catch (err) {
    return handleError(err);
  }
}

const bodySchema = z.object({
  metric: z.enum(CHAIN_METRICS),
  anchorChapter: z.number().int().min(1).max(9999).optional(),
  apply: z.boolean().optional(),
});

/** POST {metric, anchorChapter?, apply?} → 生成对齐方案；apply=true 才写正文 */
export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    if (!getProject(id)) return fail("NOT_FOUND", "项目不存在", 404);
    const body = await readJson(req);
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) return fail("BAD_REQUEST", "参数不合法：metric 只支持 积分/寿命", 422);
    const db = ensureMigrated();
    const chain = buildChain(id, parsed.data.metric, db);
    const plan = planChain(chain, parsed.data.anchorChapter);
    if (!parsed.data.apply) return ok({ plan, chain, applied: null });
    if (plan.edits.length === 0) {
      return ok({ plan, chain, applied: { applied: 0, rejected: 0, chapters: [], rejectedDetail: [] } });
    }
    const applied = applyChainPlan(id, plan, db);
    return ok({ plan, chain, applied });
  } catch (err) {
    return handleError(err);
  }
}
