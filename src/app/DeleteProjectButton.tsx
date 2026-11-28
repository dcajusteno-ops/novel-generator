"use client";
import { dialogAlert, dialogConfirm, dialogPrompt } from "@/components/ui/AppDialog.tsx";

import { useRouter } from "next/navigation";
import { useState } from "react";

export default function DeleteProjectButton({ id, title }: { id: string; title: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  return (
    <button
      className="btn-quiet btn-sm shrink-0 text-muted hover:bg-danger/10 hover:text-danger"
      disabled={busy}
      title="删除这个项目及其全部设定、大纲、正文"
      onClick={async () => {
        const yes = await dialogConfirm(
          `删除《${title}》？\n\n项目的设定、大纲、正文和全部版本历史都会一并删除，无法撤销。`,
        );
        if (!yes) return;
        setBusy(true);
        try {
          const res = await fetch(`/api/projects/${id}`, { method: "DELETE" });
          const json = (await res.json()) as { ok: boolean; error?: { message: string } };
          if (!json.ok) throw new Error(json.error?.message ?? "删除失败");
          router.refresh();
        } catch (err) {
          dialogAlert((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? "删除中…" : "删除"}
    </button>
  );
}
