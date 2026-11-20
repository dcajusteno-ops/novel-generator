import { backupTo } from "@/core/db/driver";
import { handleError, ok } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** 手动备份数据库（VACUUM INTO），自动只保留最近 10 份 */
export async function POST() {
  try {
    const file = backupTo();
    return ok({ path: file });
  } catch (e) {
    return handleError(e);
  }
}
