import type { Metadata } from "next";
import "./globals.css";
import { DialogHost } from "@/components/ui/AppDialog.tsx";

export const metadata: Metadata = {
  title: "长篇生成器 · Novel Generator",
  description: "从零生成整本长篇小说：立项 → 总览 → 黄金三章 → 大纲 → 正文",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-bg text-ink antialiased">
        <DialogHost />
        {children}
      </body>
    </html>
  );
}
