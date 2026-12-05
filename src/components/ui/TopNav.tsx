"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/**
 * 全局顶栏：只出现在「书架 / 一键开书 / 知识库 / 设置 / 新建作品」这些非项目页，
 * 项目工作区有自己的一套左侧栏 + 顶部条，所以在 /projects/* 下自动隐藏。
 */
const NAV: { href: string; label: string; match: (p: string) => boolean }[] = [
  { href: "/", label: "作品列表", match: (p) => p === "/" },
  { href: "/quick", label: "一键开书", match: (p) => p.startsWith("/quick") },
  { href: "/samples", label: "样板库", match: (p) => p.startsWith("/samples") },
  { href: "/knowledge", label: "写作知识库", match: (p) => p.startsWith("/knowledge") },
  { href: "/settings", label: "模型设置", match: (p) => p.startsWith("/settings") },
];

export function TopNav() {
  const pathname = usePathname() || "/";
  if (pathname.startsWith("/projects/") || pathname.startsWith("/read/")) return null;

  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 w-full max-w-content items-center gap-3 px-4 sm:gap-6 sm:px-6 lg:px-8">
        <Link href="/" className="flex shrink-0 items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-md bg-primary font-ui text-body font-bold text-primary-ink">
            N
          </span>
          <span className="hidden flex-col leading-none sm:flex">
            <span className="text-small font-semibold text-ink">长篇生成器</span>
            <span className="mt-1 text-[9px] uppercase tracking-[0.2em] text-faint">Novel Generator</span>
          </span>
        </Link>

        <nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {NAV.map((item) => {
            const active = item.match(pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-small transition-colors ${
                  active ? "bg-elevated text-ink" : "text-muted hover:bg-elevated/60 hover:text-ink"
                }`}
              >
                {item.label}
              </Link>
            );
          })}
        </nav>

        <Link href="/projects/new" className="btn-primary btn-sm shrink-0">
          <span aria-hidden="true">+</span>
          <span className="hidden sm:inline">新建作品</span>
          <span className="sr-only sm:hidden">新建作品</span>
        </Link>
      </div>
    </header>
  );
}
