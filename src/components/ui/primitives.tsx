import Link from "next/link";
import type { ReactNode } from "react";

/**
 * 页面级通用积木。
 * 只放「纯展示」组件，不带状态、不发请求，服务端与客户端都能直接用。
 */

export function PageHeader({
  kicker,
  title,
  desc,
  actions,
  back,
}: {
  kicker?: ReactNode;
  title: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  back?: { href: string; label: string };
}) {
  return (
    <header className="page-head">
      <div className="page-head-main">
        {back && (
          <Link
            href={back.href}
            className="mb-2 inline-flex items-center gap-1 text-micro text-faint transition-colors hover:text-ink"
          >
            <span aria-hidden="true">←</span>
            {back.label}
          </Link>
        )}
        {kicker && <div className="kicker">{kicker}</div>}
        <h1 className="page-title">{title}</h1>
        {desc && <p className="page-desc">{desc}</p>}
      </div>
      {actions && (
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">{actions}</div>
      )}
    </header>
  );
}

export function SectionHead({
  title,
  hint,
  actions,
}: {
  title: ReactNode;
  hint?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="section-head">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="section-title">{title}</h2>
        {hint && <span className="section-hint">{hint}</span>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  desc,
  actions,
  children,
  className = "",
  bodyClass = "panel-body",
  headClass = "",
}: {
  title?: ReactNode;
  desc?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClass?: string;
  headClass?: string;
}) {
  const hasHead = Boolean(title || desc || actions);
  return (
    <section className={`panel ${className}`}>
      {hasHead && (
        <div className={`panel-head ${headClass}`}>
          <div className="min-w-0">
            {title && <h2 className="panel-title">{title}</h2>}
            {desc && <p className="mt-1 text-micro text-muted">{desc}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={bodyClass}>{children}</div>
    </section>
  );
}

export function Stat({
  label,
  value,
  unit,
  hint,
}: {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="inset px-4 py-3">
      <div className="stat-label">{label}</div>
      <div className="mt-1 flex items-baseline gap-1">
        <span className="text-h2 font-semibold tabular-nums text-ink">{value}</span>
        {unit && <span className="text-2xs text-faint">{unit}</span>}
      </div>
      {hint && <div className="mt-0.5 text-2xs text-faint">{hint}</div>}
    </div>
  );
}

export function ProgressBar({ value, tone = "primary" }: { value: number; tone?: "primary" | "accent" | "ok" }) {
  const cls = tone === "ok" ? "bg-ok" : tone === "accent" ? "bg-accent" : "bg-primary";
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
      <div
        className={`h-full rounded-full ${cls} transition-[width] duration-300`}
        style={{ width: `${Math.max(0, Math.min(100, value))}%` }}
      />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  desc,
  action,
}: {
  icon?: ReactNode;
  title: ReactNode;
  desc?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon && (
        <div className="mb-1 flex h-11 w-11 items-center justify-center rounded-full border border-lineStrong bg-elevated text-primary">
          {icon}
        </div>
      )}
      <p className="text-h3 font-medium text-ink">{title}</p>
      {desc && <p className="max-w-md text-small text-muted">{desc}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/** 表格外层：统一横向滚动与描边 */
export function TableWrap({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`overflow-x-auto rounded-lg border border-line ${className}`}>
      <table className="table">{children}</table>
    </div>
  );
}

/** 键值信息行（右栏元信息常用） */
export function MetaRow({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-micro">
      <span className="shrink-0 text-faint">{label}</span>
      <span className="min-w-0 truncate text-right text-ink2">{children}</span>
    </div>
  );
}
