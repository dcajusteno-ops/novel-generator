import type { Metadata } from "next";
import "./globals.css";
import { DialogHost } from "@/components/ui/AppDialog.tsx";
import { TopNav } from "@/components/ui/TopNav";

export const metadata: Metadata = {
  title: "长篇生成器 · Novel Generator",
  description: "从零生成整本长篇小说：立项 → 总览 → 黄金三章 → 大纲 → 正文",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-bg text-ink antialiased">
        <div
          aria-hidden
          className="pointer-events-none fixed inset-x-0 top-0 -z-10 h-[560px] bg-[radial-gradient(900px_420px_at_50%_-8%,rgba(168,134,232,0.13),transparent_70%)]"
        />
        <TopNav />
        <DialogHost />
        {children}
      </body>
    </html>
  );
}
