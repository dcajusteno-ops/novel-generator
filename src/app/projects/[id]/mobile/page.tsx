"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { PageHeader, Panel } from "@/components/ui/primitives.tsx";
import { dialogAlert } from "@/components/ui/AppDialog.tsx";

type PullStatus = "synced" | "pc-only" | "phone-only" | "conflict" | "phone-new";

interface PullRow {
  chapterIdx: number;
  title: string | null;
  status: PullStatus;
  phoneWords: number;
  pcWords: number;
  phoneUpdatedAt: number;
  pcUpdatedAt: number | null;
  phoneHash: string;
  pcHash: string | null;
  baseHash: string | null;
}

interface PhoneStatus {
  ip: string;
  port: number;
  version: string;
  lanEnabled: boolean;
  books: { bookId: string; title: string; chapters: number; updatedAt: number }[];
}

interface PushResult {
  added: number;
  updated: number;
  unchanged: number;
  conflicts: number[];
  title: string;
}

interface PullResult {
  phone: { ip: string; port: number; version: string };
  title: string;
  rows: PullRow[];
  safeChapters: number[];
  lastRead: { chapterIdx: number; ratio: number } | null;
  applied: { chapterIdx: number; ok: boolean; version?: number; wordCount?: number; error?: string }[];
  appliedLimit: number;
}

interface AppliedRow {
  chapterIdx: number;
  ok: boolean;
  version?: number;
  wordCount?: number;
  error?: string;
}

const TARGET_KEY = "novel-phone-target:v1";

const STATUS_META: Record<PullStatus, { label: string; cls: string; desc: string }> = {
  synced: { label: "一致", cls: "badge-muted", desc: "两边内容相同" },
  "pc-only": { label: "电脑改过", cls: "badge-primary", desc: "手机没动，不需要取回" },
  "phone-only": { label: "手机改过", cls: "badge-ok", desc: "手机上改过、电脑没动，可以安全取回" },
  conflict: { label: "双方都改", cls: "badge-warn", desc: "手机和电脑都改过，勾选才会用手机版覆盖电脑" },
  "phone-new": { label: "手机新增", cls: "badge-primary", desc: "电脑没有这一章，勾选会新建" },
};

function fmtTime(ts: number | null): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
  const json = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; error?: { message?: string } }
    | null;
  if (!res.ok || !json?.ok) throw new Error(json?.error?.message || `请求失败（HTTP ${res.status}）`);
  return json.data as T;
}

export default function MobileSyncPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";

  const [title, setTitle] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("8765");
  const [pin, setPin] = useState("");

  const [testing, setTesting] = useState(false);
  const [testErr, setTestErr] = useState<string | null>(null);
  const [phone, setPhone] = useState<PhoneStatus | null>(null);

  const [pushing, setPushing] = useState(false);
  const [pushErr, setPushErr] = useState<string | null>(null);
  const [push, setPush] = useState<PushResult | null>(null);

  const [pulling, setPulling] = useState(false);
  const [pullErr, setPullErr] = useState<string | null>(null);
  const [pull, setPull] = useState<PullResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState<AppliedRow[] | null>(null);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(TARGET_KEY) ?? "null") as { host?: string; pin?: string } | null;
      if (saved?.host) setHost(saved.host);
      if (saved?.pin) setPin(saved.pin);
    } catch {
      /* 忽略 */
    }
    fetch(`/api/projects/${id}/hub`, { cache: "no-store" })
      .then((r) => r.json())
      .then((json: { ok?: boolean; data?: { project?: { title?: string } } }) => {
        if (json.ok && json.data?.project?.title) setTitle(json.data.project.title);
      })
      .catch(() => {});
  }, [id]);

  useEffect(() => {
    try {
      localStorage.setItem(TARGET_KEY, JSON.stringify({ host, pin }));
    } catch {
      /* 忽略 */
    }
  }, [host, pin]);

  const target = useCallback(
    () => ({ host: host.trim(), port: Number(port) || 8765, pin: pin.trim() }),
    [host, port, pin],
  );

  const doTest = async (): Promise<PhoneStatus | null> => {
    setTesting(true);
    setTestErr(null);
    setPhone(null);
    try {
      const data = await postJson<{ status: PhoneStatus }>(`/api/projects/${id}/phone/ping`, target());
      setPhone(data.status);
      return data.status;
    } catch (e) {
      setTestErr((e as Error).message);
      return null;
    } finally {
      setTesting(false);
    }
  };

  const doPush = async () => {
    setPushing(true);
    setPushErr(null);
    setPush(null);
    try {
      const data = await postJson<{
        phone: { ip: string; port: number; version: string };
        push: PushResult;
        chapters: number;
      }>(`/api/projects/${id}/phone/push`, target());
      setPush(data.push);
      await doTest();
    } catch (e) {
      setPushErr((e as Error).message);
    } finally {
      setPushing(false);
    }
  };

  const doPull = async () => {
    setPulling(true);
    setPullErr(null);
    setApplied(null);
    try {
      const data = await postJson<PullResult>(`/api/projects/${id}/phone/pull`, { ...target(), apply: false });
      setPull(data);
      setSelected(new Set(data.safeChapters));
    } catch (e) {
      setPullErr((e as Error).message);
    } finally {
      setPulling(false);
    }
  };

  const toggle = (chapterIdx: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(chapterIdx)) next.delete(chapterIdx);
      else next.add(chapterIdx);
      return next;
    });
  };

  const doApply = async () => {
    if (!pull || selected.size === 0) return;
    setApplying(true);
    setPullErr(null);
    try {
      const data = await postJson<PullResult>(`/api/projects/${id}/phone/pull`, {
        ...target(),
        apply: true,
        chapters: [...selected],
      });
      setApplied(data.applied);
      await doPull();
      const failed = data.applied.filter((a) => !a.ok);
      if (failed.length) {
        await dialogAlert({
          title: "有章节没写回",
          message: failed.map((a) => `第 ${a.chapterIdx} 章：${a.error ?? "未知原因"}`).join("；"),
        });
      }
    } catch (e) {
      setPullErr((e as Error).message);
    } finally {
      setApplying(false);
    }
  };

  const safeSet = new Set(pull?.safeChapters ?? []);

  return (
    <main>
      <PageHeader
        back={{ href: `/projects/${id}`, label: "工作台" }}
        title="手机同步"
        desc="同一个 Wi-Fi 下，把这本书传到手机上的阅读器；手机改完再传回来。手机不连电脑也能离线看。"
        actions={
          <>
            <Link href={`/read/${id}`} className="btn-quiet btn-sm">
              打开阅读器
            </Link>
            <a href="/api/phone/apk" className="btn-secondary btn-sm" download>
              下载安卓版 APK
            </a>
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="1 · 手机上装好阅读器">
          <ol className="list-decimal space-y-2 pl-4 text-small text-muted">
            <li>点右上角「下载安卓版 APK」把安装包装到安卓手机上（允许安装未知来源应用）。</li>
            <li>打开阅读器，把电脑推过去的书显示在书架上；不连电脑也能直接看。</li>
            <li>
              需要传书时，在手机里点底部的「传输」页，记下显示的 <span className="text-ink">IP 地址</span> 和{" "}
              <span className="text-ink">4 位 PIN</span>，填到右边第 2 步。
            </li>
          </ol>
          <p className="mt-3 text-micro text-faint">
            还没构建安装包？在项目根目录运行 <code className="text-ink">npm run android:build</code>，产物会放到{" "}
            <code className="text-ink">data/android/</code>，这个下载按钮会自动取最新的一份。
          </p>
          <p className="mt-2 text-micro text-faint">
            当前项目：{title || "载入中…"}。手机和电脑必须连同一个 Wi-Fi，电脑上的防火墙要放行阅读器的端口（默认 8765）。
          </p>
        </Panel>

        <Panel
          title="2 · 连接手机"
          actions={
            <button className="btn-secondary btn-sm" onClick={() => void doTest()} disabled={testing || !host.trim()}>
              {testing ? "连接中…" : "测试连接"}
            </button>
          }
        >
          <div className="grid grid-cols-[1fr_90px] gap-2">
            <label className="block">
              <span className="mb-1 block text-micro text-faint">手机的 IP 地址</span>
              <input
                className="input w-full"
                placeholder="例如 192.168.1.8"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                inputMode="decimal"
                autoComplete="off"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-micro text-faint">端口</span>
              <input
                className="input w-full"
                value={port}
                onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))}
                inputMode="numeric"
              />
            </label>
          </div>
          <label className="mt-2 block">
            <span className="mb-1 block text-micro text-faint">4 位 PIN（手机上「传输」页显示的）</span>
            <input
              className="input w-32 tracking-[0.3em]"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
              placeholder="0000"
              inputMode="numeric"
              autoComplete="off"
            />
          </label>

          {testErr ? <p className="mt-3 whitespace-pre-wrap text-small text-danger">{testErr}</p> : null}
          {phone ? (
            <div className="mt-3 rounded-lg border border-line bg-inset px-3 py-2 text-small">
              <p className="text-ink">已连上手机阅读器 {phone.version ? `v${phone.version}` : ""}</p>
              <p className="mt-1 text-muted">
                {phone.books.length === 0
                  ? "手机上还没有书。"
                  : `手机上有 ${phone.books.length} 本书：${phone.books.map((b) => `${b.title}（${b.chapters} 章）`).join("、")}`}
              </p>
            </div>
          ) : null}
        </Panel>

        <Panel
          title="3 · 电脑 → 手机"
          actions={
            <button className="btn-primary btn-sm" onClick={() => void doPush()} disabled={pushing || !host.trim() || pin.length !== 4}>
              {pushing ? "正在传输…" : "把这本书推到手机"}
            </button>
          }
        >
          <p className="text-small text-muted">
            只传有正文的章节。手机上改过、且电脑也改过同一章的，会保留手机上的版本（列为冲突），不会被电脑覆盖。
          </p>
          {pushErr ? <p className="mt-3 whitespace-pre-wrap text-small text-danger">{pushErr}</p> : null}
          {push ? (
            <div className="mt-3 rounded-lg border border-line bg-inset px-3 py-2 text-small">
              <p className="text-ink">《{push.title}》已传到手机</p>
              <p className="mt-1 text-muted">
                新增 {push.added} 章 · 更新 {push.updated} 章 · 未变 {push.unchanged} 章
                {push.conflicts.length ? ` · 冲突保留手机版 ${push.conflicts.length} 章（第 ${push.conflicts.join("、")} 章）` : ""}
              </p>
            </div>
          ) : null}
        </Panel>

        <Panel
          title="4 · 手机 → 电脑"
          actions={
            <button className="btn-secondary btn-sm" onClick={() => void doPull()} disabled={pulling || !host.trim() || pin.length !== 4}>
              {pulling ? "正在读取…" : "从手机取回并比对"}
            </button>
          }
        >
          <p className="text-small text-muted">
            「手机改过」的章会默认勾上；双方都改过或手机新增的章默认不动，确认要用手机版覆盖时再手动勾选。
          </p>
          {pullErr ? <p className="mt-3 whitespace-pre-wrap text-small text-danger">{pullErr}</p> : null}

          {pull ? (
            <>
              <div className="mt-3 overflow-hidden rounded-lg border border-line">
                <table className="w-full text-small">
                  <thead className="bg-inset text-micro text-faint">
                    <tr>
                      <th className="w-8 px-2 py-1.5" />
                      <th className="px-2 py-1.5 text-left">章</th>
                      <th className="px-2 py-1.5 text-left">标题</th>
                      <th className="px-2 py-1.5 text-left">状态</th>
                      <th className="px-2 py-1.5 text-right">手机字数</th>
                      <th className="px-2 py-1.5 text-right">电脑字数</th>
                      <th className="px-2 py-1.5 text-right">手机更新</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pull.rows.map((r) => {
                      const meta = STATUS_META[r.status];
                      const checked = selected.has(r.chapterIdx);
                      return (
                        <tr key={r.chapterIdx} className="border-t border-line">
                          <td className="px-2 py-1.5">
                            <input
                              type="checkbox"
                              className="checkbox"
                              checked={checked}
                              onChange={() => toggle(r.chapterIdx)}
                              aria-label={`选择第 ${r.chapterIdx} 章`}
                            />
                          </td>
                          <td className="px-2 py-1.5 tabular-nums">{r.chapterIdx}</td>
                          <td className="max-w-[160px] truncate px-2 py-1.5">{r.title || "—"}</td>
                          <td className="px-2 py-1.5">
                            <span className={meta.cls} title={meta.desc}>
                              {meta.label}
                            </span>
                            {safeSet.has(r.chapterIdx) ? <span className="ml-1 text-micro text-faint">默认</span> : null}
                          </td>
                          <td className="px-2 py-1.5 text-right tabular-nums">{r.phoneWords}</td>
                          <td className="px-2 py-1.5 text-right tabular-nums">{r.pcWords}</td>
                          <td className="px-2 py-1.5 text-right text-micro text-faint">{fmtTime(r.phoneUpdatedAt)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-micro text-faint">
                  已勾选 {selected.size} 章（单次最多写回 {pull.appliedLimit} 章）
                  {pull.lastRead ? ` · 手机上次读到第 ${pull.lastRead.chapterIdx} 章` : ""}
                </span>
                <button className="btn-primary btn-sm" onClick={() => void doApply()} disabled={applying || selected.size === 0}>
                  {applying ? "正在写回…" : "把勾选的章写回电脑"}
                </button>
              </div>
              {applied ? (
                <ul className="mt-2 space-y-1 text-micro">
                  {applied.map((a) => (
                    <li key={a.chapterIdx} className={a.ok ? "text-muted" : "text-danger"}>
                      第 {a.chapterIdx} 章：{a.ok ? `已写回（第 ${a.version} 版、${a.wordCount} 字，标记为待复核）` : a.error}
                    </li>
                  ))}
                </ul>
              ) : null}
              <p className="mt-3 text-micro text-faint">
                写回沿用「至少 200 字、不能一次删掉 60% 以上」的保护规则；不满足的章会保留电脑原稿并说明原因。
              </p>
            </>
          ) : null}
        </Panel>
      </div>
    </main>
  );
}
