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
    <>
      <div className="sticky top-14 z-20 border-b border-line bg-bg/85 backdrop-blur">
        <nav className="mx-auto flex w-full max-w-content gap-1 overflow-x-auto px-6 lg:px-8">
          {TABS.map((t) => {
            const on = pathname === t.href;
            return (
              <Link
                key={t.href}
                href={t.href}
                className={`-mb-px flex shrink-0 items-center gap-2 border-b-2 px-3 py-3 text-small transition-colors ${
                  on
                    ? "border-primary text-ink"
                    : "border-transparent text-muted hover:border-lineStrong hover:text-ink2"
                }`}
              >
                {t.label}
                <span className="hidden text-micro text-faint sm:inline">{t.hint}</span>
              </Link>
            );
          })}
        </nav>
      </div>
      {children}
    </>
  );
}
