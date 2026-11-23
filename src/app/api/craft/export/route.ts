import { craftDb, exportCraft } from "@/core/craft/store";
import { handleError } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 导出整库（novel-craft v1），用于备份/跨机器迁移 */
export async function GET() {
  try {
    const bundle = exportCraft(craftDb());
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(JSON.stringify({ filename: `novel-craft-${stamp}.json`, bundle }, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="novel-craft-${stamp}.json"`,
      },
    });
  } catch (e) {
    return handleError(e);
  }
}
