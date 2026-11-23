import type { Db } from "../db/driver.ts";
import { ensureMigrated } from "../db/migrate.ts";
import { tx } from "../db/tx.ts";
import { now, ulid } from "../util/id.ts";
import { getOverview } from "./generate.ts";
import { getProtagonistName } from "../db/repos/brief.ts";
import { BLOCK_LABELS, type BlockKey } from "./schemas.ts";

interface AnyBlock {
  [k: string]: unknown;
}

function pick<T = string>(obj: AnyBlock, path: string, fallback = ""): T {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== "object") return fallback as T;
    cur = (cur as Record<string, unknown>)[p];
  }
  return (cur as T) ?? (fallback as T);
}

/** title/blurb 存的是候选数组，用户选中的下标在 chosen */
function chosenText(content: unknown, fallbackIndex = 0): string {
  const c = content as { candidates?: { text: string }[]; chosen?: number } | null;
  if (!c?.candidates?.length) return "";
  const idx = typeof c.chosen === "number" && c.candidates[c.chosen] ? c.chosen : fallbackIndex;
  return c.candidates[idx]?.text ?? "";
}

export interface CommitResult {
  projectId: string;
  title: string;
  settings: number;
  characters: number;
  arcs: number;
  beats: number;
  /** 跨块一致性的非致命缺口（已写入 canon 提示，不阻塞提交） */
  warnings: string[];
}

/**
 * 把 13 块草稿物化成结构化设定，供后续所有 stage 消费。
 * 纯映射、不调模型、单事务；中途失败整体回滚，不会留半套设定。
 */
export function commitOverview(projectId: string, db: Db = ensureMigrated()): CommitResult {
  const state = getOverview(projectId, db);
  if (!state.draftId) throw new Error("还没有总览草稿");
  const missing = state.blocks.filter((b) => b.status !== "confirmed" || !b.validation.ok);
  if (missing.length) {
    throw new Error(`还有 ${missing.length} 块未确认或未通过校验：${missing.map((b) => b.label).join("、")}`);
  }

  const byKey = new Map<BlockKey, unknown>(state.blocks.map((b) => [b.key, b.content]));
  const get = (k: BlockKey) => (byKey.get(k) ?? {}) as AnyBlock;

  const world = get("world");
  const power = get("power_system");
  const factions = get("factions");
  const protagonist = get("protagonist");
  // 用户指定的主角姓名优先级最高：即使模型改名，提交时也强制纠正回来
  const fixedName = getProtagonistName(projectId, db);
  if (fixedName) protagonist.name = fixedName;
  const supporting = get("supporting");
  const gf = get("golden_finger");
  const mainArc = get("main_arc");
  const pacing = get("pacing");
  const opening = get("opening_hook");
  const selling = get("selling_point");
  const logline = get("logline");

  const title = chosenText(byKey.get("title")) || "未命名作品";
  const blurb = chosenText(byKey.get("blurb"));

  // 跨块一致性：13 块各写各的，最容易出现「主角/金手指只在某一两块里存在」
  const crossIssues: string[] = [];
  const protagonistName = (protagonist as { name?: string }).name || fixedName;
  const worldText = [world, power, factions, logline, blurb].map((x) => JSON.stringify(x)).join("\n");
  if (protagonistName && !worldText.includes(protagonistName)) {
    crossIssues.push(`主角「${protagonistName}」没有出现在世界/能力/一句话故事中`);
  }
  const gfName = (gf as { name?: string }).name;
  if (gfName && !worldText.includes(gfName)) {
    crossIssues.push(`金手指「${gfName}」没有写进世界设定或能力体系`);
  }
  if (crossIssues.length) {
    // 不再阻塞提交：把缺口作为 canon 提示写入，后续章节提示词与检测都能看见。
    // 生成链路各块由模型分别产出，硬卡会让整本书停在提交这一步。
    console.warn("[overview] 跨块一致性提示：", crossIssues.join("；"));
  }

  const t = now();

  return tx(db, () => {
    // 清掉旧的物化产物，避免二次提交时重复
    db.prepare(`DELETE FROM setting_entry WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM character WHERE project_id = ? AND source = 'overview'`).run(projectId);
    db.prepare(`DELETE FROM story_arc WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM story_arc_beat WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM golden_finger WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM canon_constraint WHERE project_id = ? AND source = 'overview'`).run(projectId);

    const insertSetting = db.prepare(
      `INSERT INTO setting_entry
        (id, project_id, kind, key, title, summary, content, constraint_text, consequence,
         importance, locked, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'overview', ?, ?)`,
    );
    let settings = 0;
    const addSetting = (kind: string, key: string, titleStr: string, summary: string, content: string, constraint = "", consequence = "", importance = 3) => {
      insertSetting.run(ulid(), projectId, kind, key, titleStr, summary, content, constraint || null, consequence || null, importance, t, t);
      settings++;
    };

    // 世界
    addSetting("world_rule", "world.oneline", "一句话世界", String(world.oneLine ?? ""), JSON.stringify({ oneLine: world.oneLine }), "", "", 5);
    const rules = (world.rules as { rule: string; constraint: string; consequence: string }[] | undefined) ?? [];
    rules.forEach((r, i) => {
      addSetting("world_rule", `world.rule.${i + 1}`, r.rule, r.constraint, JSON.stringify(r), r.constraint, r.consequence, 5);
    });
    if (world.geography) addSetting("geography", "world.geo", "地理", String(world.geography), String(world.geography), "", "", 3);
    if (world.history) addSetting("history", "world.history", "历史", String(world.history), String(world.history), "", "", 3);
    const taboos = (world.taboos as string[] | undefined) ?? [];
    taboos.forEach((x, i) => addSetting("taboo", `world.taboo.${i + 1}`, `禁忌${i + 1}`, x, x, x, "", 5));

    // 力量体系
    const levels = (power.levels as { name: string; desc: string }[] | undefined) ?? [];
    addSetting(
      "power_system",
      "power.main",
      "力量体系",
      `${String(power.resource ?? "")} · ${levels.map((l) => l.name).join("→")}`,
      JSON.stringify(power),
      "",
      "",
      5,
    );

    // 势力
    const factionItems = (factions.items as { name: string; stance: string; goal: string; firstAppearEstimate: number }[] | undefined) ?? [];
    factionItems.forEach((f, i) => {
      addSetting("faction", `faction.${i + 1}.${f.name}`, f.name, f.stance, JSON.stringify(f), "", "", 3);
    });

    // 人物
    const insertChar = db.prepare(
      `INSERT INTO character
        (id, project_id, role, name, profile_json, state_json, arc_json, locked, source, first_appear_chapter, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', ?, 0, 'overview', ?, ?, ?)`,
    );
    let characters = 0;
    if (protagonist.name) {
      insertChar.run(
        ulid(),
        projectId,
        "protagonist",
        String(protagonist.name),
        JSON.stringify(protagonist),
        JSON.stringify(protagonist.arc ?? []),
        null,
        t,
        t,
      );
      characters++;
    }
    const sup = (supporting.items as { name: string; role: string; relation: string; goal: string; exit: string }[] | undefined) ?? [];
    for (const s of sup) {
      if (!s.name) continue;
      insertChar.run(ulid(), projectId, "supporting", s.name, JSON.stringify(s), null, null, t, t);
      characters++;
    }

    // 金手指
    if (gf.name) {
      db.prepare(
        `INSERT INTO golden_finger (project_id, name, summary, rules_json, reveal_chapter, locked, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?)`,
      ).run(
        projectId,
        String(gf.name),
        String(gf.effect ?? ""),
        JSON.stringify(gf),
        Number(gf.revealChapter ?? 1),
        t,
      );
      db.prepare(
        `INSERT INTO canon_constraint
          (id, project_id, kind, key, value_json, source, locked, from_chapter, evidence_quote, created_at)
         VALUES (?, ?, 'gf_reveal', 'golden_finger', ?, 'overview', 1, ?, NULL, ?)`,
      ).run(ulid(), projectId, JSON.stringify({ name: gf.name, revealChapter: gf.revealChapter }), Number(gf.revealChapter ?? 1), t);
    }

    // 跨块缺口写成 canon 提示：名字没在世界/能力里出现，后续章节仍以登记名为准
    // 注意 kind 必须落在 schema 的 CHECK 白名单里（name/place/item/gf_reveal/cast/
    // foreshadow/voice/world_fact/power_level），用 'gap' 会让整次提交回滚。
    const insertGap = db.prepare(
      `INSERT INTO canon_constraint
        (id, project_id, kind, key, value_json, source, locked, from_chapter, evidence_quote, created_at)
       VALUES (?, ?, 'world_fact', ?, ?, 'overview', 1, 1, NULL, ?)`,
    );
    crossIssues.forEach((msg, i) => {
      insertGap.run(ulid(), projectId, `overview_gap_${i + 1}`, JSON.stringify({ note: msg }), t);
    });

    // 故事弧
    const insertArc = db.prepare(
      `INSERT INTO story_arc (id, project_id, kind, summary, content_json, ordinal, locked, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
    );
    let arcs = 0;
    if (selling.oneLine) {
      insertArc.run(ulid(), projectId, "selling_point", String(selling.oneLine), JSON.stringify(selling), 0, t);
      arcs++;
    }
    if (blurb) {
      insertArc.run(ulid(), projectId, "blurb", blurb, JSON.stringify({ text: blurb }), 1, t);
      arcs++;
    }
    if (logline.text) {
      insertArc.run(ulid(), projectId, "logline", String(logline.text), JSON.stringify(logline), 2, t);
      arcs++;
    }
    insertArc.run(ulid(), projectId, "main_arc", String(mainArc.ending ?? ""), JSON.stringify(mainArc), 3, t);
    arcs++;
    insertArc.run(ulid(), projectId, "opening_hook", String(opening.firstScene ?? ""), JSON.stringify(opening), 4, t);
    arcs++;

    // 爽点节拍
    const beats = (pacing.beats as { fromChapter: number; toChapter: number; type: string; intensity: number; desc: string }[] | undefined) ?? [];
    const insertBeat = db.prepare(
      `INSERT INTO story_arc_beat (id, project_id, from_chapter, to_chapter, beat_type, intensity, description, fulfilled_chapter, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    );
    for (const b of beats) {
      insertBeat.run(ulid(), projectId, b.fromChapter, b.toChapter, b.type, b.intensity, b.desc, t);
    }

    // world_digest：永不裁剪的 T0
    const digest = [
      `一句话：${String(world.oneLine ?? "")}`,
      `铁律：${rules.map((r, i) => `${i + 1}) ${r.rule}——${r.constraint}`).join("；")}`,
      levels.length ? `阶位：${levels.map((l) => l.name).join(" → ")}` : "",
      gf.name ? `金手指：${gf.name}｜限制：${((gf.limits as string[]) ?? []).join("、")}｜代价：${String(gf.cost ?? "")}` : "",
      protagonist.bottomLine ? `主角底线：${String(protagonist.bottomLine)}` : "",
      protagonist.flaw ? `主角缺陷：${String(protagonist.flaw)}` : "",
    ]
      .filter(Boolean)
      .join("\n")
      .slice(0, 900);

    db.prepare(
      `UPDATE project SET title = ?, phase = 'opening', status = 'writing',
              world_digest = ?, world_digest_v = world_digest_v + 1, updated_at = ?
        WHERE id = ?`,
    ).run(title, digest, t, projectId);

    db.prepare(`UPDATE overview_draft SET status = 'committed', updated_at = ? WHERE id = ?`).run(t, state.draftId);

    db.prepare(
      `INSERT INTO overview_commit (id, project_id, draft_id, revision, block_versions_json, materialized_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ulid(),
      projectId,
      state.draftId,
      1,
      JSON.stringify(state.blocks.map((b) => ({ key: b.key, rev: b.genRevision }))),
      JSON.stringify({ settings, characters, arcs, beats: beats.length }),
      t,
    );

    db.prepare(
      `INSERT INTO project_stage_state (project_id, stage, scope_key, status, confirmed_at, last_run_at, updated_at)
       VALUES (?, 'overview', '', 'done', ?, ?, ?)
       ON CONFLICT(project_id, stage, scope_key) DO UPDATE SET status = 'done', confirmed_at = excluded.confirmed_at, updated_at = excluded.updated_at`,
    ).run(projectId, t, t, t);

    // 索引设定条目，供后续检索
    const entries = db
      .prepare(`SELECT id, title, summary, content FROM setting_entry WHERE project_id = ?`)
      .all(projectId) as unknown as { id: string; title: string; summary: string; content: string }[];
    const delDoc = db.prepare(`DELETE FROM search_doc WHERE project_id = ? AND doc_kind = 'setting'`);
    delDoc.run(projectId);
    const insDoc = db.prepare(
      `INSERT INTO search_doc (project_id, doc_kind, ref_id, title, bigram_text, updated_at) VALUES (?, 'setting', ?, ?, ?, ?)`,
    );
    for (const e of entries) {
      insDoc.run(projectId, e.id, e.title, bigramLocal(`${e.title} ${e.summary} ${e.content}`), t);
    }

    // 人物与金手指也要可检索：检索时最常查的就是人名和法宝名
    db.prepare(`DELETE FROM search_doc WHERE project_id = ? AND doc_kind IN ('character','canon')`).run(projectId);
    const insDoc2 = db.prepare(
      `INSERT INTO search_doc (project_id, doc_kind, ref_id, title, bigram_text, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const charRows = db
      .prepare(`SELECT id, name, profile_json FROM character WHERE project_id = ?`)
      .all(projectId) as unknown as { id: string; name: string; profile_json: string }[];
    for (const c of charRows) {
      insDoc2.run(projectId, "character", c.id, c.name, bigramLocal(`${c.name} ${c.profile_json}`), t);
    }
    if (gf.name) {
      insDoc2.run(
        projectId,
        "canon",
        "golden_finger",
        String(gf.name),
        bigramLocal(`${gf.name} ${JSON.stringify(gf)}`),
        t,
      );
    }

    return { projectId, title, settings, characters, arcs, beats: beats.length, warnings: crossIssues };
  });
}

/** 与 core/db/fts.ts 同算法的本地实现，避免事务里跨模块依赖 */
function bigramLocal(input: string): string {
  const s = input.normalize("NFKC").toLowerCase();
  const out: string[] = [];
  const re = /(\p{Script=Han}+)|([\p{L}\p{N}]+)/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const han = m[1];
    if (han) {
      for (let i = 0; i < han.length; i++) out.push(han[i]);
      for (let i = 0; i < han.length - 1; i++) out.push(han[i] + han[i + 1]);
    } else if (m[2]) out.push(m[2]);
  }
  return out.join(" ");
}

export function blocksSummary(db: Db, projectId: string) {
  return getOverview(projectId, db).blocks.map((b) => ({
    key: b.key,
    label: BLOCK_LABELS[b.key],
    status: b.status,
    ok: b.validation.ok,
  }));
}
