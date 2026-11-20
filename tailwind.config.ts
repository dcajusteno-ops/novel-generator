import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        bg: "#18121C",
        surface: "#221A28",
        elevated: "#2C2234",
        line: "#3A2E45",
        ink: "#EDEFF3",
        muted: "#A79FB2",
        primary: {
          DEFAULT: "#A479C3",
          soft: "#4A3A57",
          ink: "#F3E9FA",
        },
        accent: {
          DEFAULT: "#D9A253",
          soft: "#5A4526",
        },
        ok: "#6FBF73",
        warn: "#E0B04A",
        danger: "#E06A6A",
      },
      fontFamily: {
        ui: ["Inter", "PingFang SC", "Microsoft YaHei", "system-ui", "sans-serif"],
        prose: ["Noto Serif SC", "Songti SC", "SimSun", "serif"],
      },
      fontSize: {
        "2xs": ["11px", "16px"],
      },
      borderRadius: {
        xl2: "14px",
      },
      boxShadow: {
        card: "0 1px 0 rgba(255,255,255,0.03) inset, 0 8px 24px -12px rgba(0,0,0,0.6)",
      },
    },
  },
  plugins: [],
};

export default config;
