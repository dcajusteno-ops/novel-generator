"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

/**
 * 应用内确认 / 提示对话框。
 *
 * 不使用原生 `window.confirm` / `alert` / `prompt`：原生弹窗的样式和这套暗色界面无关，
 * 也没法把「删掉会发生什么」写清楚。这里统一成一张卡片：标题 + 说明 + 主次按钮；
 * 危险操作用红色主按钮，并且默认焦点落在「取消」上，避免顺手回车就把东西删了。
 *
 * 用法（任意客户端组件里直接调用，不需要 hook）：
 *   if (!(await dialogConfirm({ message: "重新生成会覆盖当前内容", danger: true }))) return;
 *   await dialogAlert("已保存");
 *   const name = await dialogPrompt({ message: "新的支线名" });
 */

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  /** 危险操作：主按钮红色，默认焦点落在「取消」 */
  danger?: boolean;
}

export interface AlertOptions {
  title?: string;
  message: string;
  okText?: string;
}

export interface PromptOptions {
  title?: string;
  message: string;
  placeholder?: string;
  defaultValue?: string;
  confirmText?: string;
  cancelText?: string;
}

type Kind = "confirm" | "alert" | "prompt";

interface DialogState {
  id: number;
  kind: Kind;
  title: string;
  message: string;
  confirmText: string;
  cancelText: string;
  danger: boolean;
  placeholder?: string;
  value: string;
  resolve: (v: unknown) => void;
}

const DEFAULT_TITLE: Record<Kind, string> = {
  confirm: "确认操作",
  alert: "提示",
  prompt: "请输入",
};

let current: DialogState | null = null;
let seq = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

function open<T>(state: Omit<DialogState, "id">): Promise<T> {
  // 同一时间只留一个：新弹窗出现前先把上一个按「取消」收掉，避免叠在一起
  if (current) {
    current.resolve(current.kind === "prompt" ? null : current.kind === "confirm" ? false : undefined);
  }
  return new Promise<T>((resolve) => {
    current = { ...state, id: ++seq, resolve: resolve as (v: unknown) => void };
    emit();
  });
}

function settle(result: unknown) {
  const cur = current;
  if (!cur) return;
  current = null;
  cur.resolve(result);
  emit();
}

function cancelValue(cur: DialogState): unknown {
  return cur.kind === "prompt" ? null : cur.kind === "confirm" ? false : undefined;
}

export function dialogConfirm(opts: ConfirmOptions | string): Promise<boolean> {
  const o = typeof opts === "string" ? { message: opts } : opts;
  return open<boolean>({
    kind: "confirm",
    title: o.title ?? DEFAULT_TITLE.confirm,
    message: o.message,
    confirmText: o.confirmText ?? "确定",
    cancelText: o.cancelText ?? "取消",
    danger: Boolean(o.danger),
    value: "",
    resolve: () => {},
  });
}

export function dialogAlert(opts: AlertOptions | string): Promise<void> {
  const o = typeof opts === "string" ? { message: opts } : opts;
  return open<void>({
    kind: "alert",
    title: o.title ?? DEFAULT_TITLE.alert,
    message: o.message,
    confirmText: o.okText ?? "知道了",
    cancelText: "",
    danger: false,
    value: "",
    resolve: () => {},
  });
}

export function dialogPrompt(opts: PromptOptions | string): Promise<string | null> {
  const o = typeof opts === "string" ? { message: opts } : opts;
  return open<string | null>({
    kind: "prompt",
    title: o.title ?? DEFAULT_TITLE.prompt,
    message: o.message,
    confirmText: o.confirmText ?? "确定",
    cancelText: o.cancelText ?? "取消",
    danger: false,
    placeholder: o.placeholder,
    value: o.defaultValue ?? "",
    resolve: () => {},
  });
}

/** 挂在根布局里的渲染宿主。 */
export function DialogHost() {
  const state = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
    () => null,
  );
  const [draft, setDraft] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const okayRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  // 每次打开新弹窗：prompt 预填默认值
  useEffect(() => {
    if (!state) return;
    setDraft(state.value);
    const t = window.setTimeout(() => {
      if (state.kind === "prompt") {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else if (state.danger) {
        cancelRef.current?.focus();
      } else {
        okayRef.current?.focus();
      }
    }, 30);
    return () => window.clearTimeout(t);
  }, [state?.id]);

  useEffect(() => {
    if (!state) return;
    const snapshot = state;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        settle(cancelValue(snapshot));
      } else if (e.key === "Enter" && !e.shiftKey) {
        const el = e.target as HTMLElement | null;
        if (el?.tagName === "TEXTAREA") return;
        e.preventDefault();
        settle(snapshot.kind === "prompt" ? draft.trim() : true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state, draft]);

  if (!state) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      style={{ animation: "dialogFadeIn 120ms ease-out" }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) settle(cancelValue(state));
      }}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={state.title}
        className="w-full max-w-[440px] overflow-hidden rounded-xl border border-lineStrong bg-elevated shadow-pop"
        style={{ animation: "dialogRiseIn 140ms ease-out" }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3.5 px-6 pt-6">
          <span
            aria-hidden
            className={`mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full text-small font-semibold ${
              state.danger ? "bg-danger/15 text-danger" : "bg-primary/15 text-primary"
            }`}
          >
            {state.danger ? "!" : "i"}
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-h3 font-semibold text-ink">{state.title}</h2>
            <p className="mt-2 whitespace-pre-wrap break-words text-small leading-[1.75] text-ink2">
              {state.message}
            </p>
          </div>
        </div>

        {state.kind === "prompt" ? (
          <div className="px-6 pt-4">
            <input
              ref={inputRef}
              value={draft}
              placeholder={state.placeholder}
              onChange={(e) => setDraft(e.target.value)}
              className="input"
            />
          </div>
        ) : null}

        <div className="mt-6 flex items-center justify-end gap-2 border-t border-line bg-surface2/50 px-6 py-3.5">
          {state.cancelText ? (
            <button ref={cancelRef} type="button" className="btn-secondary" onClick={() => settle(cancelValue(state))}>
              {state.cancelText}
            </button>
          ) : null}
          <button
            ref={okayRef}
            type="button"
            className={state.danger ? "btn-danger" : "btn-primary"}
            onClick={() => settle(state.kind === "prompt" ? draft.trim() : true)}
          >
            {state.confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
