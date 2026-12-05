# 界面系统：「夜书房」

v0.0.37 起界面按一套统一的设计令牌与组件类重建，v0.0.38 重排了布局，v0.0.39 把设置页改成左右两栏。
这份文档是改界面时的对照表；具体类名以 `tailwind.config.ts` 与 `src/app/globals.css` 为准。

---

## 一、设计令牌

### 颜色（`tailwind.config.ts`）

| 令牌 | 值 | 用途 |
|---|---|---|
| `bg` | `#100D16` | 页面底色 |
| `surface` | `#17131E` | 面板 / 卡片 |
| `surface2` | `#1D1826` | 面板内的次级块（代码、预览） |
| `elevated` / `elevated2` | `#241E2E` / `#2B2436` | 悬停、浮层、对话框 |
| `line` / `lineStrong` | `#2C2536` / `#3A3146` | 描边（普通 / 强调） |
| `ink` / `ink2` | `#F4F1F7` / `#D5CEE0` | 主文字 / 次文字 |
| `muted` / `faint` | `#9C93AB` / `#6E6579` | 说明 / 极弱提示 |
| `primary`（+`soft`/`hover`/`ink`） | `#A886E8` | 主操作 |
| `accent`（+`soft`） | `#D9A253` | 进行中任务（金色） |
| `ok` / `warn` / `danger`（各带 `soft`） | `#5CC08B` / `#E3B25A` / `#E4736F` | 状态 |

> **坑**：Tailwind 的透明度只支持 5 的倍数（`/5 /10 /15 /20 … /90`）。写 `bg-danger/16` 编译会直接失败，
> 写 `bg-primary/12` 在 TSX 里则静默不生效。需要 12% 就用 `/10` 或 `/15`。

### 字号

`text-display 32` · `text-h1 24` · `text-h2 18` · `text-h3 15` · `text-body 14`（默认）· `text-small 13` · `text-micro 12` · `text-2xs 11`

字号只用这套令牌，不要写 `text-[11px]` 这类任意值。正文中文 `leading-[1.7]`，长篇正文 `1.85–1.95`。

### 字体

- UI：`fontFamily.ui` = Inter → PingFang SC → 微软雅黑 → Noto Sans SC → system-ui（不引 webfont）
- 书名、正文预览：`font-prose` = 宋体 / 思源宋体 / Georgia

### 其他

- 圆角：`rounded-md 8` · `lg 10` · `xl 14`
- 阴影：`shadow-card`（卡片）· `shadow-panel`（浮层）· `shadow-pop`（对话框）
- 内容宽度：`max-w-content 1200px`（普通页）· `max-w-workspace 1320px`（工作区）· `max-w-reading 72ch`（正文栏）

---

## 二、组件类（`src/app/globals.css`，`@layer components`）

| 类 | 说明 |
|---|---|
| `.page` / `.page-wide` | 普通页面容器（上下留白 + 居中 + 最大宽） |
| `.page-head` `.page-title` `.page-desc` `.kicker` | 页头文字（一般直接用 `PageHeader` 组件） |
| `.panel` `.panel-head` `.panel-title` `.panel-body` `.panel-body-tight` | 面板；面板里的次级块用 `.inset`，**不要再套 `.panel`** |
| `.btn` `.btn-sm` `.btn-lg` `.btn-primary` `.btn-secondary` `.btn-ghost` `.btn-quiet` `.btn-danger` `.icon-btn` | 按钮体系 |
| `.input` `.label` `.hint` | 表单控件与说明 |
| `.badge` `.badge-ok` `.badge-warn` `.badge-danger` `.badge-primary` `.badge-muted` `.chip` `.dot` | 状态与标签 |
| `.table` | 表格：`thead` 粘顶、行高 ≥40px、数字用 `tabular-nums` |
| `.stat-value` `.stat-label` | 数字块 |
| `.empty-state` `.prose-body` `.divider` | 空态、正文排版、分隔 |

---

## 三、组件（`src/components/ui/`）

- `primitives.tsx`（服务端可用）：`PageHeader`、`SectionHead`、`Panel`、`Stat`、`ProgressBar`、`EmptyState`、`TableWrap`、`MetaRow`
- `TopNav.tsx`：站外页面（`/`、`/quick`、`/knowledge`、`/settings/**`）的顶部导航；`/projects/**` 下自动隐藏
- `AppDialog.tsx`：确认对话框

页面骨架约定：

1. 工作区页面（`src/app/projects/[id]/**`）**不要**再加 `max-w-*` 和 `px-*`，外层 `layout.tsx` 已经给了；
   站外页面用 `.page` 包一层。
2. 一个页面只用一个 `PageHeader`；操作按钮放它的 `actions`，放不下就换行（`flex-wrap`）。
3. 两栏布局：`grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]`，主栏放内容，窄栏放状态与入口。
4. 面板之间统一 `space-y-5`；面板内分区用 `.inset` 或 `divide-y divide-line`，不做卡片套卡片。

---

## 四、页面结构

| 页面 | 结构 |
|---|---|
| 书架 `/` | PageHeader（统计一句话）→「继续写作」横条 → 作品网格（2 / 3 / 4 列） |
| 工作台 `/projects/:id` | PageHeader → 继续写作大块（第 N 章 + 指标 + 进度）→ 全书流程（三条轨道）→ 最近章节 + 右侧栏（封面 / 连续性健康 / 字数 / 入口与导出） |
| 工作区外壳 | 256px 固定侧栏：工作台 + 四组（设定与大纲 / 正文 / 资料 / 质检），底部全书进度；顶栏 44px 显示当前区块与字数；<lg 折成顶部 chips |
| 设置 `/settings/**` | 左右两栏：左侧竖排三页导航，右侧内容区独立滚动（`h-[calc(100vh-3.5rem)]` + `overflow-y-auto`） |
| 编辑器 `/chapters/:idx` | 页头（上/下一章、目录、重新生成、保存）+ 正文栏（`max-w-reading`）+ 320px 侧栏（本章设定 / 质量 / 连续性 / 台账） |
| 阅读器 `/read/:id` | 不挂侧栏与顶栏：44px 顶栏（返回 / 书名 / 章节信息 / 目录 / 改题 / 编辑 / Aa）+ 居中正文（`max-w-reading`，宋体、段首缩进）+ 底部固定翻页条；左右抽屉放目录与阅读设置，设置与进度存 localStorage |
| 手机同步 `/projects/:id/mobile` | PageHeader（打开阅读器 / 下载 APK）→ 四个 Panel：手机安装步骤 / 连接表单（IP·端口·PIN，localStorage 记住）/ 电脑→手机推送 / 手机→电脑比对表（勾选后写回） |

---

## 五、已知坑（改界面时踩过）

- `truncate` 在 flex 子项里要配 `min-w-0`，否则不收缩。
- 表格里想截断，必须 `table-fixed` + 明确列宽；`auto` 布局下 `truncate` 无效，单元格会把表格撑出容器。
- 网格的隐式 `auto` 轨道会按 `max-content` 撑宽，窄屏溢出时用 `grid-cols-1` 显式声明，光给子项 `min-w-0` 不够。
- sticky 元素高于视口时永远钉在顶部、下半截无法滚到；要么给它 `max-h` + `overflow-y-auto`，要么别 sticky。
- 两层 sticky（顶栏 + 子导航）叠在一起时，锚点跳转会被盖住，需要 `html { scroll-padding-top }`。
- 页面组件常用 `if (!data) return 加载中`，**任何新加 hook（useState/useEffect/useCallback/useMemo）都必须放在这个早返回之前**，否则首屏 hook 数量不一致，整页白屏并报 React #310。
- 安卓 WebView（内置 Chrome 74 系内核）不支持 `inset` 简写与 flex `gap`：手机端样式用 `top/right/bottom/left` 与 `margin` 兜底，grid 的 `gap` 可以用；`button` 的 `white-space` 默认不换行，竖排断字时要显式 `white-space: normal`。

---

## 六、验证方式

```bash
npx tsc --noEmit && node --test tests/     # 类型与单测
node scripts/start.mjs                     # 生产模式
```

视觉回归用无头 Edge 截图（必须传 Windows 绝对路径）：

```bash
"/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" \
  --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
  --user-data-dir='F:\demo\NG_shot_profile' --window-size=1440,1200 \
  --virtual-time-budget=9000 \
  --screenshot='F:\demo\shot.png' http://127.0.0.1:3210/
```

窄屏别用 `--window-size=390,…`（会被当成桌面窗口最小值裁切），走 CDP `Emulation.setDeviceMetricsOverride` 390×844 DPR2 + `Page.captureScreenshot{captureBeyondViewport:true}`。
