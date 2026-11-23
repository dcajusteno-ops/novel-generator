import { seedCraftLibrary } from "@/core/craft/seed";
import { craftDb } from "@/core/craft/store";
import { handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 播种内置知识：技能库 55 节方法论 + 内置题材配方 + 番茄分类定义。
 * 幂等（按 source/source_ref 合并），锁定的条目不会被覆盖。
 */
export async function POST() {
  try {
    const db = craftDb();
    const seeded = seedCraftLibrary(db);
    return ok({ seeded });
  } catch (e) {
    return handleError(e);
  }
}
