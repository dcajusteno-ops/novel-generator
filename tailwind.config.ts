import type { Config } from "tailwindcss";

/**
 * 设计令牌（v0.0.37 UI 重做）
 *
 * 全站只从这里取色：页面层 bg → 表面 surface → 内嵌 surface2 → 悬浮 elevated，
 * 描边 line / lineStrong 两级，正文 ink → 次级 ink2 → 说明 muted → 极弱 faint。
 * 主色 primary 只给「主动作、选中态、进度」；accent 金色只给「正在进行的任务、需要注意的提示」。
 */
const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "#100D16",
        surface: "#17131E",
        surface2: "#1D1826",
        elevated: "#241E2E",
          elevated2: "#2B2436",
        line: "#2C2536",
        lineStrong: "#3A3146",
        ink: "#F4F1F7",
        ink2: "#D5CEE0",
        muted: "#9C93AB",
        faint: "#6E6579",
        primary: {
          DEFAULT: "#A886E8",
          soft: "#2A2136",
          hover: "#BB9DF2",
          ink: "#17111F",
        },
        accent: {
          DEFAULT: "#D9A253",
          soft: "#3A2D1B",
        },
        ok: { DEFAULT: "#5CC08B", soft: "#16301F" },
        warn: { DEFAULT: "#E3B25A", soft: "#332816" },
        danger: { DEFAULT: "#E4736F", soft: "#33191A" },
      },
      fontFamily: {
        ui: ["Inter", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", "system-ui", "sans-serif"],
        prose: ["Songti SC", "Noto Serif SC", "SimSun", "Georgia", "serif"],
      },
      fontSize: {
        display: ["32px", { lineHeight: "1.25", letterSpacing: "0.01em" }],
        h1: ["24px", { lineHeight: "1.32", letterSpacing: "0.01em" }],
        h2: ["18px", { lineHeight: "1.45", letterSpacing: "0.01em" }],
        h3: ["15px", { lineHeight: "1.5" }],
        body: ["14px", { lineHeight: "1.72" }],
        small: ["13px", { lineHeight: "1.65" }],
        micro: ["12px", { lineHeight: "1.6" }],
        "2xs": ["11px", { lineHeight: "1.5" }],
      },
      borderRadius: {
        md: "8px",
        lg: "10px",
        xl: "14px",
        xl2: "14px",
      },
      boxShadow: {
        card: "0 1px 0 rgba(255,255,255,0.02) inset",
        panel: "0 1px 0 rgba(255,255,255,0.03) inset, 0 12px 32px -24px rgba(0,0,0,0.9)",
        pop: "0 18px 48px -20px rgba(0,0,0,0.85)",
      },
      maxWidth: {
        content: "1200px",
        workspace: "1320px",
        reading: "72ch",
      },
    },
  },
  plugins: [],
};

export default config;
