"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const TABS = [
  { href: "/settings", label: "模型配置", hint: "文本模型与分角色路由" },
  { href: "/settings/image", label: "生图 API", hint: "封面出图" },
  { href: "/settings/terms", label: "术语表", hint: "替换词典" },
];

export default function SettingsLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  return (
    <div className="mx-auto w-full max-w-content px-4 py-4 sm:px-6 lg:flex lg:h-[calc(100vh-3.5rem)] lg:gap-6 lg:overflow-hidden lg:px-8 lg:py-0">
      {/* 桌面：左侧固定设置子导航，右侧内容区独立滚动 */}
      <aside className="hidden w-[180px] shrink-0 flex-col border-r border-line py-6 lg:flex">
        <p className="px-3 text-2xs font-semibold uppercase tracking-[0.16em] text-faint">设置</p>
        <nav className="mt-3 space-y-1">
          {TABS.map((t) => {
            const on = pathname === t.href;
            return (
              <Link
                key={t.href}
                href={t.href}
                className={`flex flex-col gap-0.5 rounded-md px-3 py-2 transition-colors ${
                  on ? "bg-primary/10 text-ink" : "text-muted hover:bg-elevated hover:text-ink2"
                }`}
              >
                <span className="flex items-center gap-2 text-small font-medium">
                  {on && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
                  {t.label}
                </span>
                <span className="text-2xs text-faint">{t.hint}</span>
              </Link>
            );
          })}
        </nav>
        <p className="mt-auto px-3 pt-4 text-2xs leading-relaxed text-faint">
          配置只存在本机 data 目录，
          <br />
          不会上传到任何服务器。
        </p>
      </aside>

      {/* 移动端：横向子导航 */}
      <div className="flex gap-1 overflow-x-auto pb-3 lg:hidden">
        {TABS.map((t) => {
          const on = pathname === t.href;
          return (
            <Link
              key={t.href}
              href={t.href}
              className={`shrink-0 rounded-md border px-3 py-1.5 text-small transition-colors ${
                on
                  ? "border-primary/50 bg-primary/10 text-ink"
                  : "border-line text-muted hover:border-lineStrong hover:text-ink2"
              }`}
            >
              {t.label}
            </Link>
          );
        })}
      </div>

      <div className="min-w-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain lg:py-6 lg:pr-1">
        {children}
      </div>
    </div>
  );
}
