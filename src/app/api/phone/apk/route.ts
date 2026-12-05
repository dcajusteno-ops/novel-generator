import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/core/config/paths";
import { fail, handleError } from "@/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * 下载最新构建好的安卓安装包。
 * 构建脚本把 APK 放在 data/android/ 下（data/ 已被 git 忽略）。
 */
export async function GET() {
  try {
    const dir = path.join(DATA_DIR, "android");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".apk"));
    } catch {
      files = [];
    }
    if (files.length === 0) {
      return fail(
        "NOT_FOUND",
        "还没有构建安卓安装包：在项目根目录运行 npm run android:build（需要本机 Android SDK 与 JDK 8），构建产物会出现在 data/android/",
        404,
      );
    }
    files.sort();
    const name = files[files.length - 1];
    const file = path.join(dir, name);
    const buf = fs.readFileSync(file);
    return new Response(new Uint8Array(buf), {
      headers: {
        "content-type": "application/vnd.android.package-archive",
        "content-disposition": `attachment; filename="${name}"`,
        "content-length": String(buf.length),
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    return handleError(e);
  }
}
