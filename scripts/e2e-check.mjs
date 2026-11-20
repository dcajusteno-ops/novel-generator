#!/usr/bin/env node
/**
 * 端到端验收（不调模型）：
 *   起 dev server → 建项目 → 填立项 → 确认 → 逐块写入 13 块 fixture → 提交物化 → 断言数据库。
 *
 * 这条链路能过，说明「数据流 + 校验 + 物化」是通的，剩下的只是提示词质量。
 *   node scripts/e2e-check.mjs
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const PORT = Number(process.env.PORT ?? 3211);
const BASE = `http://127.0.0.1:${PORT}`;
// 独立测试库：验收脚本绝不碰 data/novel.db
const dbPath = path.join(cwd, "data", "test-e2e.db");
for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });

let pass = 0;
let failN = 0;
const ok = (m) => {
  pass++;
  console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
};
const bad = (m) => {
  failN++;
  console.log(`  \x1b[31mFAIL\x1b[0m ${m}`);
};

const FIXTURES = {
  title: {
    candidates: [
      { text: "残卷记账人", why: "身份反差 + 动作，前四字就能看出是古风" },
      { text: "我在宗门当账房", why: "直给身份，代入感强" },
      { text: "这本账簿会杀人", why: "金手指直给，悬念足" },
    ],
  },
  blurb: {
    candidates: [
      {
        text: "他在青云宗当了十年杂役，每天扫三遍地，记一笔账。直到那天，账簿上多出一个名字。\n\n名字下面只有一行小字：三日后，死于剑下。\n\n他抬头看了看院子里那个正在练剑的少年。",
      },
      {
        text: "被逐出山门那天，他只带走了一本残破的账簿。\n\n账簿记的不是钱，是人命。\n\n谁的名字被写上去，谁就活不过三天。",
      },
    ],
  },
  selling_point: {
    oneLine: "一个记账的杂役，靠一本能看见死期的账簿，在宗门里活下来",
    targetReader: "爱看扮猪吃虎和步步为营的男频读者，尤其是喜欢「信息差爽感」的那批",
    differentiator: "别的主角靠变强翻盘，他靠「知道谁什么时候会死」翻盘，而且每次记录都要拿自己的命换",
  },
  logline: {
    text: "被逐出宗门的杂役林昭，靠一本记下名字就能看见死期的残破账簿，一步步查出十年前那场灭门案的真相",
  },
  main_arc: {
    acts: [
      { name: "第一幕 · 活下来", goal: "在宗门里不被灭口，攒够买通守门的钱", turn: "他发现账簿上第一个名字是自己" },
      { name: "第二幕 · 查下去", goal: "顺着死期名单找到十年前灭门案的活口", turn: "唯一的活口是被他记过名字的人" },
      { name: "第三幕 · 算总账", goal: "把名单上最后一个名字划掉", turn: "划掉之后账簿开始记他自己的命" },
    ],
    ending: "他烧掉账簿，用最后一条记录换回师父的命，自己成了新的记账人",
    stakes: "输了不只是死，而是所有被他记过名字的人一起死",
  },
  world: {
    oneLine: "灵气靠「窍」计量，而窍是可以被夺走的——所以这个世界的本质是抢",
    rules: [
      { rule: "窍可夺不可生", constraint: "杀人可以夺窍，夺来的窍有原主的残念", consequence: "夺窍过多者会疯，疯之前会先杀了自己最亲近的人" },
      { rule: "宗门不许私斗，但可以立生死状", constraint: "立状必须有一位长老作保", consequence: "作保的长老要承担一半后果" },
      { rule: "账簿类法器一律登记在册", constraint: "未登记的账簿一经发现即刻销毁", consequence: "持有者按私藏禁器论处，废窍逐出" },
    ],
    geography: "青云宗在苍梧山南麓，山下是青石镇，镇外三十里是乱葬岗，十年前那场灭门案就发生在那里",
    history: "十年前苍梧山一夜死了三百七十六人，官方说法是妖兽破山，但当年守山的弟子全部失踪",
    taboos: ["不能出现真正的复活术", "不能让主角一次性夺走全部窍"],
  },
  power_system: {
    resource: "窍",
    levels: [
      { name: "开窍", desc: "打开第一处窍穴，能感知灵气" },
      { name: "凝窍", desc: "窍穴稳固，可外放灵气伤敌" },
      { name: "通窍", desc: "窍穴贯通成脉，可御物飞行" },
      { name: "夺窍", desc: "能夺取他人窍穴，从此被各方忌惮" },
      { name: "合窍", desc: "全身窍穴合一，可短暂化作灵体" },
      { name: "无窍", desc: "传说境界，窍穴尽消，反而不受任何夺窍之术影响" },
    ],
    ceiling: "无窍境无人达到过，因为合窍之后必须亲手废掉自己全部窍穴，几乎等于自杀",
  },
  factions: {
    items: [
      { name: "青云宗", stance: "表面收留，暗中监视", goal: "守住十年前那件事的秘密", firstAppearEstimate: 1 },
      { name: "听雪楼", stance: "中立买卖情报", goal: "把消息卖给出价最高的人", firstAppearEstimate: 8 },
      { name: "乱葬岗守墓人", stance: "敌意", goal: "不让任何人挖开那座坟", firstAppearEstimate: 15 },
    ],
  },
  protagonist: {
    name: "林昭",
    identity: "青云宗外门杂役，负责扫藏经阁与记宗门流水账",
    want: "三日内凑齐三十块下品灵石，否则妹妹的药就断了",
    flaw: "太护短。为了一个不相干的人，他能把自己搭进去，事后还嘴硬",
    bottomLine: "不拿女人和孩子做筹码",
    arc: ["只想活着把妹妹养大", "开始用名单换命，也越来越像那些他恨的人", "烧掉账簿，认下所有账"],
    voice: "话少，爱用反问，从不说软话，急了会结巴",
  },
  supporting: {
    items: [
      { name: "陈砚", role: "师兄", relation: "唯一肯借他钱的人", goal: "攒够功劳调去内门，把母亲接出来", exit: "第 18 章为护他被废窍" },
      { name: "苏晚", role: "听雪楼掮客", relation: "买卖关系，逐渐变成同盟", goal: "查出自己父亲的死因", exit: "中期反水又回头" },
      { name: "赵崇", role: "外门管事", relation: "明面上的第一道阻碍", goal: "把林昭赶出宗门，掩盖自己贪墨", exit: "第 9 章被当众揭穿" },
    ],
  },
  golden_finger: {
    name: "残卷账簿",
    type: "relic",
    trigger: "用指尖血在账簿空白页写下对方姓名",
    effect: "能看到此人最近一次死亡的日期与死法，无法看到具体过程",
    limits: [
      "每天只能记一个名字",
      "只能记见过面的人",
      "记下的名字无法擦除",
    ],
    cost: "每记一次，自己少活一天，且会梦见那人的死状",
    weakness: "对已经死过一次的人无效，对方若改名换姓也查不到",
    growthLadder: [
      { stage: "记账", unlockAtChapter: 1, ability: "看到死期与死法" },
      { stage: "追问", unlockAtChapter: 12, ability: "能看到死前最后一句话" },
      { stage: "改名", unlockAtChapter: 40, ability: "把一个人的死期挪到另一个人身上" },
      { stage: "销账", unlockAtChapter: 90, ability: "划掉名字，代价是记账人自身的寿元" },
    ],
    revealChapter: 1,
    antiInflation: "每往后一届，代价翻倍；且账簿只记死，不记生，永远无法用来直接获取力量",
  },
  opening_hook: {
    firstScene: "天没亮，林昭蹲在藏经阁后墙根下擦剑，手冻得发僵，剑身上映出一个人影，站在他背后已经很久了",
    inciting: "管事赵崇丢给他一本残破账簿，让他三天内把宗门三个月的流水重新抄一遍",
    firstPayoff: "他随手在账簿空白页写下赵崇的名字，第二天赵崇当众摔断了腿",
    chapter1End: "账簿最后一页浮出一行血字：林昭，三日后，死于剑下",
  },
  pacing: {
    beats: [
      { fromChapter: 1, toChapter: 1, type: "hook", intensity: 5, desc: "账簿显现，主角看见自己的死期" },
      { fromChapter: 2, toChapter: 2, type: "payoff", intensity: 4, desc: "第一次用小胜验证账簿是真的" },
      { fromChapter: 3, toChapter: 5, type: "turn", intensity: 4, desc: "赵崇背后的人开始注意他" },
      { fromChapter: 6, toChapter: 10, type: "setup", intensity: 3, desc: "攒钱救妹妹，同时被卷进听雪楼" },
      { fromChapter: 11, toChapter: 18, type: "payoff", intensity: 5, desc: "第一卷高潮：当众揭穿赵崇贪墨" },
    ],
  },
};

const child = spawn(
  process.execPath,
  [path.join(cwd, "node_modules/next/dist/bin/next"), "dev", "-p", String(PORT)],
  {
    cwd,
    env: { ...process.env, NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", NOVEL_DB: dbPath },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
child.stdout.on("data", (d) => (log += d.toString()));
child.stderr.on("data", (d) => (log += d.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, init) {
  const res = await fetch(BASE + pathname, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, json, text };
}

async function waitReady(timeout = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const r = await fetch(BASE + "/", { signal: AbortSignal.timeout(6000) });
      if (r.status < 500) return;
    } catch {
      /* not ready */
    }
    await sleep(1200);
  }
  throw new Error("dev server 未就绪\n" + log.slice(-2000));
}

let code = 1;
try {
  console.log(`启动 dev server :${PORT} …`);
  await waitReady();

  console.log("\n=== 1. 配方库 ===");
  const recipes = await api("/api/recipes");
  if (recipes.json?.ok && recipes.json.data.items.length >= 8) ok(`配方 ${recipes.json.data.items.length} 条`);
  else bad(`配方加载异常：${recipes.text.slice(0, 200)}`);

  console.log("\n=== 2. 建项目 ===");
  const created = await api("/api/projects", {
    method: "POST",
    body: JSON.stringify({ title: "残卷记账人", channel: "男频", genre: "玄幻", subGenre: "升级流" }),
  });
  const pid = created.json?.data?.id;
  if (pid) ok(`项目 ${pid}`);
  else throw new Error("建项目失败：" + created.text);

  console.log("\n=== 3. 填立项 ===");
  const patch = await api(`/api/projects/${pid}/brief`, {
    method: "PATCH",
    body: JSON.stringify({
      step: 6,
      channel: "男频",
      genre: "玄幻",
      subGenre: "升级流",
      tone: "terse",
      scale: "serial",
      targetChapters: 60,
      chapterWords: 2300,
      commercialIntensity: "strong",
      protagonistSeed: { archetype: "废柴逆袭", flaw: "太护短", want: "三日内凑齐妹妹的药钱", bottomLine: "不拿女人孩子做筹码" },
      gfPreference: { type: "relic", name: "残破账簿" },
      hookPreference: ["扮猪吃虎", "智斗"],
      mustHave: ["宗门", "账房"],
      avoid: ["重生", "后宫"],
      freeText: "一个被逐出宗门的杂役，靠一本残破账簿记下了所有人的命，包括自己的。",
    }),
  });
  if (patch.json?.ok && patch.json.data.missing.length === 0) ok("立项完整，无缺失字段");
  else bad(`立项异常：${patch.text.slice(0, 300)}`);

  console.log("\n=== 4. 确认立项 ===");
  const conf = await api(`/api/projects/${pid}/brief/confirm`, { method: "POST" });
  if (conf.json?.ok && conf.json.data.brief.status === "confirmed") ok("立项已确认，phase → overview");
  else bad(`确认失败：${conf.text.slice(0, 300)}`);

  console.log("\n=== 5. 总览初始态 ===");
  const ov0 = await api(`/api/projects/${pid}/overview`);
  const total = ov0.json?.data?.state?.total;
  const emptyCount = ov0.json?.data?.state?.blocks?.filter((b) => b.status === "empty").length;
  if (total === 13 && emptyCount === 13) ok("13 块，全部为空");
  else bad(`初始态异常：total=${total} empty=${emptyCount}`);

  console.log("\n=== 6. 写入 13 块 fixture ===");
  for (const [key, content] of Object.entries(FIXTURES)) {
    const r = await api(`/api/projects/${pid}/overview/blocks/${key}`, {
      method: "PATCH",
      body: JSON.stringify({ content, status: "confirmed" }),
    });
    if (!r.json?.ok) bad(`${key} 写入失败：${r.text.slice(0, 200)}`);
  }
  const ov1 = await api(`/api/projects/${pid}/overview`);
  const st = ov1.json?.data?.state;
  if (st?.confirmed === 13 && st?.readyToCommit) ok("13 块全部确认，可提交");
  else bad(`确认数 ${st?.confirmed}，readyToCommit=${st?.readyToCommit}`);

  const badBlocks = st?.blocks?.filter((b) => !b.validation.ok) ?? [];
  if (badBlocks.length === 0) ok("13 块全部通过 zod 校验");
  else bad(`校验未过：${badBlocks.map((b) => b.key).join(",")}`);

  console.log("\n=== 7. 提交物化 ===");
  const commit = await api(`/api/projects/${pid}/overview/commit`, { method: "POST" });
  const result = commit.json?.data?.result;
  if (result) {
    ok(`物化完成：设定 ${result.settings} 条 / 人物 ${result.characters} 个 / 弧线 ${result.arcs} 条 / 节拍 ${result.beats} 拍`);
    if (result.title === "残卷记账人") ok("书名取自已选候选");
    else bad(`书名不对：${result.title}`);
  } else bad("提交失败：" + commit.text.slice(0, 400));

  console.log("\n=== 7.5 质检接口（纯规则、不调模型）===");
  const sample = `　　他一脚踹开门，屋里的人全站起来了。
“你叫什么名字？”赵崇问。
“林昭。”
赵崇说：“从今天起，你负责把宗门三个月的流水重新抄一遍。抄不完，就别吃饭了。”
林昭没接话。他低头看了看那本账簿，封皮已经烂得看不出原来的颜色。
他翻开最后一页。上面只有一行字：林昭，三日后，死于剑下。`;
  const qc = await api("/api/quality/check", {
    method: "POST",
    body: JSON.stringify({ text: sample, projectId: pid, chapterIdx: 1 }),
  });
  const q = qc.json?.data;
  if (q) {
    const gateCount = q.gate.results.length;
    if (gateCount === 12) ok(`12 条门禁全部返回（verdict=${q.gate.verdict}，error ${q.gate.errorCount} / warn ${q.gate.warnCount}）`);
    else bad(`门禁数量异常：${gateCount}`);
    if (q.metrics.cjk > 0 && q.metrics.dialogRatio > 0) ok(`度量：${q.summary}`);
    else bad(`度量异常：${JSON.stringify(q.metrics)}`);
    if (q.gate.verdict === "fail") {
      const names = q.gate.results.filter((r) => r.level === "error" && r.status === "fail").map((r) => r.name);
      ok(`短样本被判 fail，命中：${names.join("、")}`);
    } else {
      ok(`样本判定 ${q.gate.verdict}`);
    }
    const skipped = q.gate.results.filter((r) => r.status === "skipped").map((r) => r.name);
    console.log(`        skip：${skipped.join("、") || "无"}`);
  } else {
    bad(`质检接口失败：${qc.text.slice(0, 300)}`);
  }

  console.log("\n=== 8. 校验落库结果 ===");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  const p = db.prepare("SELECT title, phase, world_digest, world_digest_v FROM project WHERE id = ?").get(pid);
  if (p?.phase === "opening" && p?.world_digest_v === 1) ok("项目 phase=opening，world_digest 已升到 v1");
  else bad(`项目状态异常：${JSON.stringify(p)}`);
  if ((p?.world_digest ?? "").includes("金手指")) ok("world_digest 含金手指条目");
  else bad("world_digest 缺金手指");

  const counts = {
    setting: db.prepare("SELECT count(*) c FROM setting_entry WHERE project_id = ?").get(pid).c,
    char: db.prepare("SELECT count(*) c FROM character WHERE project_id = ?").get(pid).c,
    gf: db.prepare("SELECT count(*) c FROM golden_finger WHERE project_id = ?").get(pid).c,
    arc: db.prepare("SELECT count(*) c FROM story_arc WHERE project_id = ?").get(pid).c,
    beat: db.prepare("SELECT count(*) c FROM story_arc_beat WHERE project_id = ?").get(pid).c,
    constraint: db.prepare("SELECT count(*) c FROM canon_constraint WHERE project_id = ?").get(pid).c,
    search: db.prepare("SELECT count(*) c FROM search_doc WHERE project_id = ?").get(pid).c,
  };
  console.log("   ", JSON.stringify(counts));
  if (counts.setting >= 8 && counts.char >= 4 && counts.gf === 1 && counts.arc >= 5 && counts.beat >= 4) {
    ok("物化数量符合预期");
  } else bad("物化数量不足");

  const fts = db
    .prepare(
      `SELECT d.title FROM search_fts JOIN search_doc d ON d.rowid = search_fts.rowid
        WHERE search_fts MATCH ? AND d.project_id = ? LIMIT 5`,
    )
    .all('"残卷" AND "账簿"', pid);
  if (fts.length > 0) ok(`bigram 检索「残卷账簿」命中：${fts.map((f) => f.title).join("/")}`);
  else bad("bigram 检索「残卷账簿」无命中");

  const ftsName = db
    .prepare(
      `SELECT d.doc_kind FROM search_fts JOIN search_doc d ON d.rowid = search_fts.rowid
        WHERE search_fts MATCH ? AND d.project_id = ? AND d.doc_kind = 'character' LIMIT 3`,
    )
    .all('"林昭"', pid);
  if (ftsName.length > 0) ok("人物名「林昭」可被检索到");
  else bad("人物名检索失败");

  const st2 = db.prepare("SELECT status FROM project_stage_state WHERE project_id = ? AND stage = 'overview'").get(pid);
  if (st2?.status === "done") ok("stage_state: overview=done");
  else bad(`stage_state 异常：${JSON.stringify(st2)}`);

  console.log("\n=== 9. 开篇方案确认关（注入 fixture，不调模型）===");
  {
    const t = Date.now();
    const planId = "plan-fixture-1";
    const contract = {
      coreConflict: "他必须在三日内查出账簿上第一个名字为什么会是自己",
      gfReveal: { chapter: 1, mode: "血写名字时账簿自行翻页", firstEffect: "看见对方三日后死于剑下", cost: "右眼失明半刻" },
      firstPayoff: { chapter: 2, type: "小胜：赵崇当众摔断腿" },
      stakes: "查不出来，妹妹的药钱和命一起没",
      protagonistDecision: "决定写下赵崇的名字验证真假",
      forbidden: ["大段世界观", "主角自我介绍"],
      wordBudget: [2400, 2500, 2500],
    };
    const hookChain = [
      { idx: 1, hookType: "反常识画面", hookText: "账簿浮出一行血字：林昭，三日后，死于剑下" },
      { idx: 2, hookType: "门被推开", hookText: "门被推开，来人是内门弟子，手里拿着他的账簿" },
      { idx: 3, hookType: "身份揭穿一半", hookText: "对方手腕上有块胎记，和他一模一样" },
    ];
    db.prepare(
      `INSERT INTO opening_plan (id, project_id, revision, status, contract_json, hook_chain_json, validation_json, created_at, updated_at)
       VALUES (?, ?, 1, 'draft', ?, ?, '[]', ?, ?)`,
    ).run(planId, pid, JSON.stringify(contract), JSON.stringify(hookChain), t, t);

    const ins = db.prepare(
      `INSERT INTO opening_beat (id, plan_id, project_id, chapter_idx, ord, beat_type, goal, conflict, info_gain, emotion,
        word_budget, cast_json, foreshadow_ops_json, must_hit_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    let c1 = 0;
    for (const idx of [1, 2, 3]) {
      for (let ord = 1; ord <= 3; ord++) {
        ins.run(
          `pb-${idx}-${ord}`,
          planId,
          pid,
          idx,
          ord,
          ord === 1 ? "hook" : ord === 2 ? "payoff" : "cliff",
          `第${idx}章第${ord}拍的目标`,
          "阻力：有人不想让他查",
          null,
          null,
          800,
          JSON.stringify(["林昭"]),
          "[]",
          JSON.stringify([`第${idx}章必达点${ord}`]),
        );
        c1++;
      }
    }
    ok(`注入方案 fixture：3 章 × 3 拍（${c1} 条 beat）`);

    const cf = await api(`/api/projects/${pid}/opening/plan/confirm`, { method: "POST" });
    if (cf.json?.ok && cf.json.data.plan.status === "confirmed") ok("方案确认成功");
    else bad(`确认失败：${cf.text.slice(0, 300)}`);

    const ocs = db
      .prepare(
        `SELECT chapter_idx, source, status, hook_type, must_hit_json FROM outline_chapter
          WHERE project_id = ? AND chapter_idx <= 3 ORDER BY chapter_idx`,
      )
      .all(pid);
    if (ocs.length === 3) ok("1–3 章章纲占位行各 1 条");
    else bad(`章纲占位行数量异常：${ocs.length}`);
    if (ocs.every((o) => o.source === "opening" && o.status === "pending_text")) ok("占位行 source=opening / status=pending_text");
    else bad(`占位行状态异常：${JSON.stringify(ocs)}`);
    if (ocs.every((o) => o.hook_type && JSON.parse(o.must_hit_json).length > 0)) ok("章纲已带入断章类型与必达点");
    else bad("章纲缺断章类型或必达点");

    const st3 = db
      .prepare("SELECT status FROM project_stage_state WHERE project_id = ? AND stage = 'opening.plan'")
      .get(pid);
    if (st3?.status === "done") ok("stage_state: opening.plan=done");
    else bad(`stage_state 异常：${JSON.stringify(st3)}`);
  }

  db.close();
  code = failN === 0 ? 0 : 1;
} catch (e) {
  console.log("!! 异常：", e.message);
  console.log(log.slice(-1500));
  code = 1;
} finally {
  child.kill();
  await sleep(300);
  try {
    child.kill("SIGKILL");
  } catch {
    /* ignore */
  }
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(dbPath + suffix, { force: true });
    } catch {
      /* ignore */
    }
  }
  console.log(`\n${failN === 0 ? `\x1b[32m全部通过（${pass} 项）\x1b[0m` : `\x1b[31m${failN} 项失败\x1b[0m`}\n`);
  process.exit(code);
}
