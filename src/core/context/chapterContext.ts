import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { getProject } from "../db/repos/project.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { genreContract } from "../recipes/context.ts";
import { renderStageSkills } from "../skills/loader.ts";
import { policyOf } from "../skills/merge.ts";
import { resolveChapterBudget } from "../chapters/budget.ts";
import { renderStoryFacts } from "../story/facts.ts";
import { renderKnowledgeBlock } from "../knowledge/knowledge.ts";
import { renderCraftForProject } from "../craft/retrieval.ts";
import { styleBlockForProject } from "../samples/store.ts";
import { estimateTokens } from "../llm/tokens.ts";
import type { BookOutlineDetail } from "../outline/generate.ts";
import { renderStateBlock } from "../state/state.ts";
import { getRecentSummaries } from "../chapters/summary.ts";
import { getContract, renderBookContract, renderChapterContract, type BookContract, type ChapterContract } from "../outline/contract.ts";

export interface ContextSegment {
  key: string;
  label: string;
  chars: number;
  tokens: number;
  dropped?: boolean;
  note?: string;
}

export interface BuiltContext {
  system: string;
  user: string;
  segments: ContextSegment[];
  estTokens: number;
  /** 缺哪些关键素材（生成时如实告诉用户，而不是偷偷降级） */
  missing: string[];
}

const TONE_LABEL: Record<string, string> = {
  terse: "简洁利落：短句为主，少形容词，动词推进",
  suspense: "悬疑紧张：短句 + 留白，信息一点点漏",
  hot: "热血激昂：短促，允许短段，情绪外放",
  lush: "华丽铺陈：允许长句与意象，但不要堆四字词",
};

const BEAT_LABEL: Record<string, string> = {
  hook: "钩子",
  setup: "铺垫",
  turn: "转折",
  payoff: "爽点",
  cliff: "悬念",
  reveal: "揭示",
};

function seg(key: string, label: string, text: string, dropped = false, note?: string): ContextSegment & { text: string } {
  return { key, label, text, chars: text.length, tokens: estimateTokens(text), dropped, note };
}

/**
 * 单章上下文组装。
 * 原则：章纲与硬约束永不裁；可裁的先裁检索结果与摘要档位。
 * 这里不做复杂压缩（那是长篇阶段的事），但把每一段的体积都记下来，
 * 供"上下文预览"原样展示——用户必须能看见 AI 到底读了什么。
 */
export async function buildChapterContext(
  projectId: string,
  chapterIdx: number,
  db: Db = ensureMigrated(),
  /** 黄金三章起草时传 "opening.draft"，让开篇专门的方法论也能被检索到 */
  opts: { craftStage?: string } = {},
): Promise<BuiltContext> {
  const project = getProject(projectId, db);
  if (!project) throw new Error("项目不存在");
  const contract = genreContract(projectId, db);
  const protagonistName = getProtagonistName(projectId, db);

  const style = db
    .prepare(`SELECT commercial_intensity, tone FROM style_profile WHERE project_id = ?`)
    .get(projectId) as unknown as { commercial_intensity: string; tone: string } | undefined;
  const policy = policyOf(style?.commercial_intensity ?? "strong");
  const budget = resolveChapterBudget(projectId, chapterIdx, db);
  const tone = TONE_LABEL[style?.tone ?? "terse"] ?? TONE_LABEL.terse;

  const oc = db
    .prepare(
      `SELECT goal, scenes_json, cast_json, conflict, hook_type, hook_text, must_hit_json,
              foreshadow_ops_json, word_budget, continuity_anchor, is_finale,
              (SELECT MAX(x.chapter_idx) FROM outline_chapter x
                WHERE x.project_id = ? AND x.is_finale = 1) AS last_finale_idx
         FROM outline_chapter WHERE project_id = ? AND chapter_idx = ?`,
    )
    .get(projectId, projectId, chapterIdx) as unknown as
    | {
        goal: string;
        scenes_json: string | null;
        cast_json: string | null;
        conflict: string | null;
        hook_type: string | null;
        hook_text: string | null;
        must_hit_json: string;
        foreshadow_ops_json: string | null;
        word_budget: number;
        continuity_anchor: string | null;
        is_finale: number;
        last_finale_idx: number | null;
      }
    | undefined;

  /** 本章是全书大结局章 */
  const isFinale = oc?.is_finale === 1;
  /** 本章是全书「最后一章」（只有它要彻底收束，前面的大结局章还能留一口气） */
  const isLastFinale = isFinale && (oc?.last_finale_idx == null || oc.last_finale_idx === chapterIdx);

  const missing: string[] = [];
  if (!oc) missing.push("本章章纲");

  const prev = db
    .prepare(`SELECT content FROM chapter WHERE project_id = ? AND chapter_idx = ?`)
    .get(projectId, chapterIdx - 1) as unknown as { content: string } | undefined;
  const prevTail = prev?.content ? prev.content.slice(-700) : "";
  if (chapterIdx > 1 && !prevTail) missing.push("上一章正文");

  const prevSummary = db
    .prepare(
      `SELECT s.l1, s.l2 FROM chapter_summary s
         JOIN chapter c ON c.id = s.chapter_id
        WHERE c.project_id = ? AND c.chapter_idx = ?`,
    )
    .get(projectId, chapterIdx - 1) as unknown as { l1: string; l2: string } | undefined;

  // 本卷卷纲：正文最容易脱离的就是卷级目标，必须单独注入
  let vol = db
    .prepare(
      `SELECT v.idx, v.title, v.from_chapter, v.to_chapter, v.goal, v.climax_json, v.conflict_escalation,
              vo.goal AS detail_goal, vo.core_conflict, vo.beats_json, vo.climax, vo.escalation, vo.ending_state
         FROM outline_volume v
         LEFT JOIN volume_outline vo ON vo.project_id = v.project_id AND vo.volume_idx = v.idx
        WHERE v.project_id = ? AND ? BETWEEN v.from_chapter AND v.to_chapter
        LIMIT 1`,
    )
    .get(projectId, chapterIdx) as unknown as
    | {
        idx: number;
        title: string;
        from_chapter: number;
        to_chapter: number;
        goal: string;
        climax_json: string | null;
        conflict_escalation: string | null;
        detail_goal: string | null;
        core_conflict: string | null;
        beats_json: string | null;
        climax: string | null;
        escalation: string | null;
        ending_state: string | null;
      }
    | undefined;
  if (!vol && isFinale) {
    // 大结局章排在目标章数之后，不在任何卷的区间里：把末卷卷纲接过来当收尾依据
    const lastVol = db
      .prepare(
        `SELECT v.idx, v.title, v.from_chapter, v.to_chapter, v.goal, v.climax_json, v.conflict_escalation,
                vo.goal AS detail_goal, vo.core_conflict, vo.beats_json, vo.climax, vo.escalation, vo.ending_state
           FROM outline_volume v
           LEFT JOIN volume_outline vo ON vo.project_id = v.project_id AND vo.volume_idx = v.idx
          WHERE v.project_id = ?
          ORDER BY v.idx DESC LIMIT 1`,
      )
      .get(projectId) as unknown as typeof vol;
    if (lastVol) vol = lastVol;
  }
  if (!vol) missing.push("本卷卷纲");

  let volBeats: { title?: string; summary?: string; chapterHint?: number }[] = [];
  try {
    volBeats = JSON.parse(vol?.beats_json ?? "[]") as typeof volBeats;
  } catch {
    volBeats = [];
  }
  let legacyClimax = "";
  try {
    legacyClimax = (JSON.parse(vol?.climax_json ?? "{}") as { climax?: string }).climax ?? "";
  } catch {
    legacyClimax = "";
  }
  const volClimax = vol?.climax || legacyClimax;
  const volEscalation = vol?.escalation || vol?.conflict_escalation || "";
  const volText = vol
    ? [
        isFinale
          ? `大结局承接末卷：第 ${vol.idx} 卷《${vol.title}》（第 ${vol.from_chapter}–${vol.to_chapter} 章；这里的「卷/章」是稿务编号，正文、系统面板、任务名里都不许出现这类字样）`
          : `第 ${vol.idx} 卷《${vol.title}》（第 ${vol.from_chapter}–${vol.to_chapter} 章），本章是第 ${chapterIdx - vol.from_chapter + 1} 章 / 共 ${vol.to_chapter - vol.from_chapter + 1} 章（这里的「卷/章」是给作者的稿务编号：正文、系统面板、任务名里都不许出现「第几卷 / 第几章」这类字样）`,
        `本卷目标：${vol.detail_goal || vol.goal}`,
        vol.core_conflict ? `核心冲突：${vol.core_conflict}` : "",
        volBeats.length
          ? `关键节拍：\n${volBeats
              .slice(0, 8)
              .map(
                (b, i) =>
                  `${i + 1}. ${b.title ?? ""}${b.chapterHint ? `（稿务位置：约第 ${b.chapterHint} 章，不要写进正文）` : ""}：${b.summary ?? ""}`,
              )
              .join("\n")}`
          : "",
        volClimax ? `卷末高潮：${volClimax}` : "",
        volEscalation ? `压力升级：${volEscalation}` : "",
        vol.ending_state ? `卷末状态：${vol.ending_state}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "（本章不在任何卷的区间内：检查卷骨架）";

  const prevSummaryText = prevSummary
    ? [prevSummary.l1, prevSummary.l2].filter(Boolean).join("\n")
    : "";

  // 状态卡：跨章硬事实（数值/物品归属/阶位/倒计时）的权威来源
  const stateBlock = renderStateBlock(projectId, chapterIdx, db);
  // 近六章脉络：只给 l1 一行，避免模型只记住上一章而忘了前情
  const recentBlock = getRecentSummaries(projectId, chapterIdx, db, 6);

  // 全书大纲：书级契约，每章都要对齐核心冲突、主角弧与全书禁忌
  const bookRow = db
    .prepare(`SELECT logline, theme, ending, acts_json FROM book_outline WHERE project_id = ?`)
    .get(projectId) as unknown as
    | { logline: string; theme: string; ending: string; acts_json: string }
    | undefined;
  const bookDetailRow = db
    .prepare(`SELECT detail_json FROM book_outline_detail WHERE project_id = ?`)
    .get(projectId) as unknown as { detail_json: string } | undefined;
  let bd: BookOutlineDetail | null = null;
  try {
    bd = bookDetailRow ? (JSON.parse(bookDetailRow.detail_json) as BookOutlineDetail) : null;
  } catch {
    bd = null;
  }
  let bookActs: { name: string; goal: string; turn: string }[] = [];
  try {
    bookActs = JSON.parse(bookRow?.acts_json ?? "[]") as typeof bookActs;
  } catch {
    bookActs = [];
  }
  if (!bookRow) missing.push("全书大纲");
  const bookText = bookRow
    ? [
        `一句话故事：${bookRow.logline}`,
        `主题：${bookRow.theme}`,
        `结局方向：${bookRow.ending}`,
        bookActs.length
          ? `三幕：${bookActs.map((a) => `${a.name}（${a.goal}；转折：${a.turn}）`).join("；")}`
          : "",
        bd ? `读者承诺：${bd.readerPromise}` : "",
        bd ? `核心冲突：${bd.coreConflict}` : "",
        bd ? `主角弧：${bd.protagonistArc}` : "",
        bd ? `世界赌注：${bd.worldStakes}` : "",
        bd ? `情感线：${bd.emotionalLine}` : "",
        bd && bd.taboos.length ? `全书禁忌：${bd.taboos.join("；")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "（旧版大纲，没有独立全书大纲；按卷骨架执行）";

  const prevOutline = db
    .prepare(
      `SELECT goal, hook_type, hook_text FROM outline_chapter
        WHERE project_id = ? AND chapter_idx = ?`,
    )
    .get(projectId, chapterIdx - 1) as unknown as
    | { goal: string; hook_type: string | null; hook_text: string | null }
    | undefined;
  const continuity =
    (oc?.continuity_anchor ?? "").trim() ||
    (prevTail ? `上一章最后停在——「${prevTail.slice(-120)}」` : "") ||
    (prevSummaryText ? `上一章摘要：${prevSummary?.l1 ?? ""}` : "") ||
    (prevOutline?.hook_text ?? "").trim();
  const continuityText = continuity || "（第一章，无需承接上一章）";

  // 本章出场人物（取声线卡与当前状态）
  let castNames: string[] = [];
  try {
    castNames = oc?.cast_json ? (JSON.parse(oc.cast_json) as string[]) : [];
  } catch {
    castNames = [];
  }
  if (castNames.length === 0) {
    const p = db.prepare(`SELECT name FROM character WHERE project_id = ? AND role = 'protagonist'`).get(projectId) as unknown as
      | { name: string }
      | undefined;
    if (p) castNames = [p.name];
    else if (protagonistName) castNames = [protagonistName];
  }

  const charLines: string[] = [];
  for (const name of castNames) {
    const c = db
      .prepare(`SELECT id, name, role, profile_json FROM character WHERE project_id = ? AND name = ?`)
      .get(projectId, name) as unknown as
      | { id: string; name: string; role: string; profile_json: string }
      | undefined;
    if (!c) {
      charLines.push(
        name === protagonistName
          ? `- ${name}（主角，姓名固定，不得改名；按章纲里的描述写，不要新增未登记的核心设定）`
          : `- ${name}（未登记，按章纲里的描述写，不要给他加设定）`,
      );
      continue;
    }
    let prof: Record<string, unknown> = {};
    try {
      prof = JSON.parse(c.profile_json) as Record<string, unknown>;
    } catch {
      prof = {};
    }
    const vc = db
      .prepare(
        `SELECT catchphrase, frequent_actions_json, by_mood_json FROM voice_card WHERE project_id = ? AND character_id = ?`,
      )
      .get(projectId, c.id) as unknown as
      | { catchphrase: string | null; frequent_actions_json: string; by_mood_json: string }
      | undefined;
    const vcBits: string[] = [];
    if (vc?.catchphrase) vcBits.push(`口头禅「${vc.catchphrase}」`);
    try {
      const acts = vc ? (JSON.parse(vc.frequent_actions_json) as string[]) : [];
      if (acts.length) vcBits.push(`常用动作：${acts.slice(0, 3).join("、")}`);
    } catch {
      /* ignore */
    }
    charLines.push(
      `- ${c.name}（${c.role}）：想要 ${String(prof.want ?? "—")}｜缺陷 ${String(prof.flaw ?? "—")}｜底线 ${String(prof.bottomLine ?? "—")}｜说话 ${String(prof.voice ?? "—")}${
        vcBits.length ? `｜${vcBits.join("｜")}` : ""
      }`,
    );
  }

  // 用户指令（优先级 ≥4 的不裁）
  const directives = db
    .prepare(`SELECT kind, priority, body FROM directive WHERE project_id = ? AND active = 1 ORDER BY priority DESC LIMIT 8`)
    .all(projectId) as unknown as { kind: string; priority: number; body: string }[];
  const directiveText = directives.map((d) => `- [${d.kind}·P${d.priority}] ${d.body}`).join("\n");

  // 开篇契约（第 1 章之后才有意义，但注入始终有效）
  const canonRows = db
    .prepare(`SELECT kind, key, value_json FROM canon_constraint WHERE project_id = ? AND locked = 1 ORDER BY kind, key LIMIT 80`)
    .all(projectId) as unknown as { kind: string; key: string; value_json: string }[];
  const canonText = canonRows
    .map((r) => {
      try {
        const v = JSON.parse(r.value_json) as Record<string, unknown>;
        return `- [${r.kind}] ${r.key}：${JSON.stringify(v).slice(0, 120)}`;
      } catch {
        return `- [${r.kind}] ${r.key}`;
      }
    })
    .join("\n");

  const hookLine = oc?.hook_type ? `${isFinale ? "收官方式" : "断章方式"}：${oc.hook_type}${oc.hook_text ? `——「${oc.hook_text}」` : ""}` : "";
  // 章末纪律要单独讲：只给「断章方式」四个字，模型常常写一段总结收在情绪上，
  // 门禁判平收后再重写一遍，既慢又容易把剧情改散。
  // 大结局章反过来：最后一章要的是「收干净」，再逼它断章等于把结局撕成两半。
  const hookDiscipline = isLastFinale
    ? "收尾纪律：这是全书最后一章。必须把主线冲突真正解决、把结局方向落到具体画面上（谁赢了/拿回了什么/回到了哪里/和谁在一起），" +
      "最后一句写一个能当全书结尾的具体画面或台词，不要总结感慨、不要「未完待续」「下一部」，也不要停在半句话上。" +
      "前文埋下的主要伏笔（身份、承诺、债、仇、系统）要在这里给出交代，没交代的宁可不提。"
    : isFinale
      ? "收尾纪律：这是大结局的前一章。把最大的一条主线冲突往解决方向推到底，不开新的麻烦线、不引入新人物；" +
        "结尾可以留一口气把读者带到最后一章，但不要制造新的悬念坑。"
      : "章末纪律：最后 1–2 段必须把故事推到「下一章非看不可」的位置——留下新麻烦、新信息，或一句没说完的话；" +
        "最后一句不要写总结、感慨、顿悟，也不要用「后来……」「从此……」收束。" +
        (oc?.hook_type ? `本章按「${oc.hook_type}」收尾。` : "");
  const mustHit: string[] = (() => {
    try {
      return JSON.parse(oc?.must_hit_json ?? "[]") as string[];
    } catch {
      return [];
    }
  })();

  // 黄金三章的节拍表：章纲只存了合并后的 goal，节拍顺序会丢；这里单独注入，
  // 否则小模型容易只写前两拍、把 payoff / cliff 跳过去。
  const beatRows =
    chapterIdx <= 3
      ? (db
          .prepare(
            `SELECT ord, beat_type, goal, conflict, must_hit_json
               FROM opening_beat WHERE project_id = ? AND chapter_idx = ? ORDER BY ord`,
          )
          .all(projectId, chapterIdx) as unknown as {
          ord: number;
          beat_type: string;
          goal: string;
          conflict: string | null;
          must_hit_json: string;
        }[])
      : [];
  const beatText = beatRows
    .map((b) => {
      let hit: string[] = [];
      try {
        hit = JSON.parse(b.must_hit_json) as string[];
      } catch {
        hit = [];
      }
      return `${b.ord}. [${BEAT_LABEL[b.beat_type] ?? b.beat_type}] ${b.goal}${b.conflict ? `｜阻力：${b.conflict}` : ""}${
        hit.length ? `｜必达：${hit.join("；")}` : ""
      }`;
    })
    .join("\n");

  let sceneNames: string[] = [];
  try {
    const parsed = oc?.scenes_json ? (JSON.parse(oc.scenes_json) as unknown) : null;
    if (Array.isArray(parsed)) sceneNames = parsed.filter((s): s is string => typeof s === "string").slice(0, 8);
  } catch {
    sceneNames = [];
  }
  const sceneQuota = sceneNames.length ? Math.max(150, Math.round(budget.target / sceneNames.length)) : 0;
  const scenePlanLine =
    sceneNames.length && sceneQuota
      ? `场景配额（按顺序写，每个场景约 ${sceneQuota} 字，合计约 ${budget.target} 字）：\n${sceneNames
          .map((s, i) => `  ${i + 1}. ${s}（约 ${sceneQuota} 字）`)
          .join("\n")}`
      : "";

  const outlineText = oc
    ? [
        `本章目标：${oc.goal}`,
        protagonistName ? `主角姓名：${protagonistName}（必须原样使用，不得改名）` : "",
        oc.conflict ? `核心阻力：${oc.conflict}` : "",
        castNames.length ? `出场人物：${castNames.join("、")}` : "",
        mustHit.length ? `必须兑现：\n${mustHit.map((m) => `  · ${m}`).join("\n")}` : "",
        hookLine,
        hookDiscipline,
        scenePlanLine,
        `目标字数：${budget.target} 字（允许 ${budget.softMin}–${budget.softMax} 字；超过 ${budget.hardMax} 字会被压缩）`,
        `长度纪律：成稿必须落在 ${budget.softMin}–${budget.softMax} 字。写完后自己数一遍；超过 ${budget.softMax} 字就删减次要过场与重复心理描写后再输出，不要交付超长稿。`,
      ]
        .filter(Boolean)
        .join("\n")
    : "（本章还没有章纲，请按项目设定自由推进，但要保持单一视角与章末断章）";

  const bookContractRow = getContract<BookContract>(projectId, "book", 0, db);
  const chapterContractRow = getContract<ChapterContract>(projectId, "chapter", chapterIdx, db);
  const contractText = [
    bookContractRow ? renderBookContract(bookContractRow.value) : "",
    chapterContractRow ? renderChapterContract(chapterContractRow.value) : "",
  ]
    .filter(Boolean)
    .join("\n");

  const storyFactsText = renderStoryFacts(projectId, db, 700);
  const knowledgeText = renderKnowledgeBlock(projectId, chapterIdx, db, 1100);
  // 写作知识库：取与本章目标/场景最相关的写法参考（方法论、案例、素材片段）
  const craftText = await renderCraftForProject(
    projectId,
    opts.craftStage ?? "chapter",
    [oc?.goal ?? "", oc?.conflict ?? "", ...sceneNames.slice(0, 3), prevSummaryText.slice(0, 200)]
      .filter(Boolean)
      .join(" "),
    db,
    700,
  );

  // 参考样书画像（用户在「样板库」绑定了样书才注入；没绑定就是空串，不影响原有提示词）
  const styleText = styleBlockForProject(projectId, db);

  const S = [
    seg("genre", "题材契约", contract || "（无）"),
    seg("style", "参考样书（学角度与写法，不要复刻剧情）", styleText),
    seg("world", "世界硬约束", project.world_digest ?? "（未生成）", false, project.world_digest ? undefined : "缺 world_digest"),
    seg("canon", "已写正文契约", canonText || "（暂无）"),
    seg("chars", "本章人物", charLines.join("\n") || "（无登记人物）"),
    seg("book", "全书大纲", bookText),
    seg("volume", "本卷卷纲", volText),
    seg("state", "当前状态（数值/物品/阶位以这里为准）", stateBlock || "（暂无状态卡：从本章起按正文自己记录的状态推进，不要与最近几章冲突）"),
    seg("contract", "设定契约（本章必须落到这些值）", contractText || "（本章还没有契约：仍以状态卡与章纲为准，不要自造新的数值/物品）"),
    seg("facts", "全书事实（名字/物品/任务）", storyFactsText || "（还没有事实登记：人物名、物品与任务状态以状态卡与章纲为准）"),
    seg("knowledge", "知识库（已确认设定：人物/势力/地点/物品/规则）", knowledgeText || "（知识库为空：可在「资料 / 小说知识库」一键同步或手动补）"),
    seg("recent", "近六章脉络", recentBlock || "（前情不足六章）"),
    seg("prevSummary", "上一章摘要", prevSummaryText || "（暂无摘要，使用上一章末尾）"),
    seg("prev", "上一章末尾", prevTail || "（第一章，无前文）"),
    seg("outline", "本章章纲", outlineText),
    seg("beats", "本章节拍（按顺序）", beatText || "（无节拍表）"),
    seg("continuity", "开场承接", continuityText),
    seg("directive", "用户指令", directiveText || "（无）"),
  ];

  const system = [
    "你是这本书的作者，正在写连载正文。你不是在写作文，是在写让人想点下一章的东西。",
    "",
    "【铁律】",
    `1. 节奏：${policy.note}`,
    `2. 语气：${tone}`,
    "3. 单一视角：全章只跟一个人，不跳视角，不写「与此同时，千里之外」。",
    "4. 前 100 字必须已经在事件里：禁止景物开篇、禁止自我介绍、禁止世界观说明。",
    isLastFinale
      ? "5. 收束纪律：这是全书最后一章，禁止再抛新麻烦、新人物、新地图；把话说完整，停在一个能当全书结尾的画面上，不要停在半句话。"
      : "5. 章末必须断章：话说一半 / 门被推开 / 东西到手但不对 / 反常识画面 / 身份揭穿一半 / 时间压力。",
    "6. 对话是硬指标：**对话段要占全章 30%–55%，优先 35%–50%**。每 500 字至少写 3 段人物对话，禁止连续 5 段纯叙述，也不要连续超过 3 段纯对话。",
    "   人物说的话要短、要带情绪、要推动事情；不要写「他思考了很久」这类内心独白替代对话。",
    "7. 只输出正文，不要标题、不要「第 X 章」、不要任何解释或总结。",
    "8. 不要写「他知道，从这一刻起，一切都不同了」这类总结句结尾。",
    "9. 人物说的话必须符合他的声线，宁可粗鲁也不要客气。",
    "10. 如果给了【本章节拍（按顺序）】，必须按顺序写完全部节拍。payoff 拍必须让主角拿到具体好处（钱/名额/面子/救人），cliff 拍必须落在章末，不能跳过或合并。",
    "11. 这些词是 AI 味重灾区，尽量不用：微微、缓缓、似乎、仿佛、一丝、一缕、瞬间、叹了口气、不容置疑、意味深长、眼中闪过。用具体动作和细节替代。",
    "12. 必须遵守【题材契约】：这是本书的题材边界，不能写成别的类型，也不能触发契约里的禁忌。",
    isFinale
      ? "13. 本章就是全书的高潮与结局：必须主动解决全书核心冲突，把【全书大纲】里的结局方向写实，这不算「提前解决高潮」。"
      : "13. 本章必须服务【全书大纲】的核心冲突与主角弧线；不能提前解决全书高潮，不能违背全书禁忌。",
    isFinale
      ? "14. 本章是大结局，承接【本卷卷纲】的目标收尾；不要跳到下一卷，也不要重新打开本卷已经解决的冲突。"
      : "14. 本章必须服务【本卷卷纲】的目标与核心冲突；不能提前解决卷末高潮，不能跳到下一卷，也不能重复上一卷已经完成的升级。",
    "15. 本章开头必须承接【开场承接】：先接住上一章留下的问题/动作/情绪，再推进本章目标。不要重新介绍人物和世界。",
    "16. 如果【本章章纲】与【本卷卷纲】冲突，以本章章纲为准，但必须保持本卷目标不变；不要新增未登记的核心设定。",
    "17. 【必须兑现】是硬指标：每一条都要在正文里发生，不能只用一句总结带过。",
    "18. 数值、物品归属/消耗、阶位、倒计时以【当前状态】为权威基线：变化必须在正文里写明原因（获得/消耗/转让/突破），不得无故改回旧值，也不得凭空多出或消失。",
    "19. 人物名、别名、物品与任务状态以【全书事实】为准：同一人只能用登记名或登记别名，任务只能写到契约标明的状态，禁止临时改名、换称呼、跳过任务结算。",
    "20. 严格遵守【目标字数】区间：超出上限就是不合格稿；宁可少写一个过场，也不要靠堆描写凑字数。",
    "21. 输出前自检（不要写进正文）：①每个人名/称呼都能在【全书事实】里找到；②上一章已丢失/用尽的物品不能凭空出现；③每个数字与【当前状态】【设定契约】一致；④已结算的任务不能再次结算；⑤「次日/三日后/半个时辰后」等时间说法要与倒计时变化对得上。任一条过不了，先改到过为止。",
    "22. 正文是纯叙事文本：不要输出 markdown（# 标题、**加粗**、- 列表、~~~ 代码块、表格、链接），不要写章节标题、作者注、场景小标题或「本章完」。",
    "23. 人物、地点、势力、物品、力量体系与规则以【知识库】为准：已确认词条的别名、归属、位置、代价与限制不得改写；知识库没写的核心设定可以新造，但不能与已确认词条矛盾。",
    "24. 【写作知识库】是写法参考，不是本章设定：只借鉴结构与手法（节奏、钩子、对话写法、场景调度），不得照抄句子，也不得把参考案例里的人名、地名、势力名搬进本书。",
    "27. 不写现实专名：手机品牌、聊天软件、购物/短视频平台、汽车品牌、连锁餐饮、国家与星球名这些现实世界的专有名词一律不写，改写成架空代称（华为手机→玄枢手机、微信→雁信、抖音→回声、淘宝→万宝阁、中国→华国、日本→樱花国、联合国→万国联盟、地球→蓝星这类，不要用同音字，保留「是什么东西」的具体感，不要写成「那台手机」这种泛称）；架空世界可以自造名称，但同样不许出现现实品牌名。",
    "26. 不许写稿务编号：「第 X 章」「第 X 卷」「第 X 节」「本章 / 上一章」这类字样是给作者看的，正文、系统面板、任务名、回忆、引用里都不许出现；系统要交代任务，用任务名、世界名、剩余天数，不要用章节号。",
    "25. 不许复读：同一段落、同一句话全章只出现一次；系统面板里的数值行同一组只写一次，不要反复刷同一块面板；不要为了凑字数复述前面写过的话。写完自查一遍，任何一段连着出现两次，就是废稿。",
    "",
    renderStageSkills("chapter"),
    ...(craftText ? ["", craftText] : []),
  ].join("\n");

  const user = [
    `书名：${project.title}`,
    "",
    ...S.filter((s) => s.text.trim()).map((s) => `【${s.label}】\n${s.text}`),
    "",
    "现在开始写这一章。直接给正文。",
  ].join("\n");

  const segments = S.map(({ key, label, chars, tokens, dropped, note }) => ({ key, label, chars, tokens, dropped, note }));
  const estTokens = estimateTokens(system) + estimateTokens(user);

  return { system, user, segments, estTokens, missing };
}
