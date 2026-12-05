-- ============================================================================
-- AI 长篇小说生成器 · 数据库结构 v1
-- 约定：全 STRICT；布尔用 INTEGER(0/1)；时间用 epoch ms（INTEGER）；
--       id 用 ULID（TEXT, 26 字符）；scope_key 统一 '' / 'vol:3' / 'ch:37' / 'batch:37-46'
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- 项目与配置
CREATE TABLE IF NOT EXISTS project (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL DEFAULT '',
  channel         TEXT,
  genre           TEXT,
  sub_genre       TEXT,
  status          TEXT NOT NULL DEFAULT 'setup'
                  CHECK (status IN ('setup','writing','paused','done')),
  phase           TEXT NOT NULL DEFAULT 'setup'
                  CHECK (phase IN ('setup','overview','opening','spine','body')),
  target_chapters INTEGER NOT NULL DEFAULT 60,
  chapter_words   INTEGER NOT NULL DEFAULT 2300,
  cover_note      TEXT,
  world_digest    TEXT,
  world_digest_v  INTEGER NOT NULL DEFAULT 0,
  bible_digest    TEXT,
  style_sample_id TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS app_config (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- 名词替换（全局词表 · 所有作品共用）
CREATE TABLE IF NOT EXISTS term_rule (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT    REFERENCES project(id) ON DELETE CASCADE,
  source     TEXT    NOT NULL,
  target     TEXT    NOT NULL,
  tag        TEXT,
  is_regex   INTEGER NOT NULL DEFAULT 0 CHECK (is_regex IN (0,1)),
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  builtin    INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
  priority   INTEGER NOT NULL DEFAULT 100,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- project_id 为 NULL = 全局规则（所有作品共用）；非 NULL = 某本书的覆盖规则（同原文覆盖全局）
CREATE UNIQUE INDEX IF NOT EXISTS idx_term_rule_scope_source ON term_rule(COALESCE(project_id, ''), source);
CREATE INDEX IF NOT EXISTS idx_term_rule_enabled ON term_rule(enabled, priority);

-- ---------------------------------------------------------------- 立项向导
CREATE TABLE IF NOT EXISTS project_brief (
  project_id        TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  step              INTEGER NOT NULL DEFAULT 1 CHECK (step BETWEEN 1 AND 6),
  step_state_json   TEXT,
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','confirmed','reopened')),
  channel           TEXT,
  genre             TEXT,
  sub_genre         TEXT,
  tone              TEXT,
  scale             TEXT DEFAULT 'serial'
                    CHECK (scale IN ('serial','short')),
  target_chapters   INTEGER,
  chapter_words     INTEGER,
  commercial_intensity TEXT DEFAULT 'strong'
                    CHECK (commercial_intensity IN ('strong','standard','soft')),
  protagonist_seed_json TEXT,
  gf_preference_json    TEXT,
  hook_preference_json  TEXT,
  must_have_json        TEXT,
  avoid_json            TEXT,
  free_text             TEXT,
  revision          INTEGER NOT NULL DEFAULT 0,
  confirmed_at      INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS project_brief_field (
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  field       TEXT NOT NULL,
  value_json  TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT 'manual'
              CHECK (source IN ('recommend','manual','ai_refine')),
  revision    INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, field)
) STRICT;

CREATE TABLE IF NOT EXISTS wizard_step_log (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  step       INTEGER NOT NULL,
  action     TEXT NOT NULL,
  payload_json TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_wizard_log_pid ON wizard_step_log(project_id, created_at);

CREATE TABLE IF NOT EXISTS brief_change (
  id           TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  from_revision INTEGER NOT NULL,
  to_revision   INTEGER NOT NULL,
  changed_fields_json TEXT NOT NULL,
  impact_json  TEXT,
  decision     TEXT CHECK (decision IN ('pending','applied','cancelled')),
  created_at   INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- 题材配方
CREATE TABLE IF NOT EXISTS genre_recipe (
  id           TEXT PRIMARY KEY,
  channel      TEXT NOT NULL,
  genre        TEXT NOT NULL,
  sub_genre    TEXT,
  label        TEXT NOT NULL,
  why          TEXT,
  payload_json TEXT NOT NULL,
  builtin      INTEGER NOT NULL DEFAULT 1,
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_recipe_ch ON genre_recipe(channel, genre);

-- ---------------------------------------------------------------- 总览草稿
CREATE TABLE IF NOT EXISTS overview_draft (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  revision          INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','committed','superseded')),
  brief_revision    INTEGER NOT NULL DEFAULT 0,
  model             TEXT,
  prompt_snapshot_id TEXT,
  completeness_json TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_od_pid ON overview_draft(project_id, status);

CREATE TABLE IF NOT EXISTS overview_block (
  id             TEXT PRIMARY KEY,
  draft_id       TEXT NOT NULL REFERENCES overview_draft(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL,
  block_key      TEXT NOT NULL CHECK (block_key IN (
                   'title','blurb','selling_point','logline','main_arc','world',
                   'power_system','factions','protagonist','supporting',
                   'golden_finger','opening_hook','pacing')),
  ord            INTEGER NOT NULL,
  content_json   TEXT NOT NULL,
  raw_md         TEXT,
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft','edited','confirmed','regen_pending','rejected')),
  gen_revision   INTEGER NOT NULL DEFAULT 1,
  field_hash_json TEXT NOT NULL DEFAULT '{}',
  edited_by      TEXT DEFAULT 'ai' CHECK (edited_by IN ('ai','user')),
  validation_json TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (draft_id, block_key)
) STRICT;

CREATE TABLE IF NOT EXISTS block_candidate (
  id         TEXT PRIMARY KEY,
  draft_id   TEXT NOT NULL REFERENCES overview_draft(id) ON DELETE CASCADE,
  block_key  TEXT NOT NULL,
  ord        INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  chosen     INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_bc ON block_candidate(draft_id, block_key, ord);

CREATE TABLE IF NOT EXISTS overview_commit (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  draft_id          TEXT NOT NULL,
  revision          INTEGER NOT NULL DEFAULT 1,
  block_versions_json TEXT NOT NULL,
  materialized_json TEXT,
  created_at        INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- 设定
CREATE TABLE IF NOT EXISTS setting_entry (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN (
                'world_rule','power_system','geography','faction','history','taboo','item')),
  key         TEXT NOT NULL,
  title       TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  content     TEXT NOT NULL DEFAULT '',
  constraint_text TEXT,
  consequence TEXT,
  importance  INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  locked      INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'overview',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, kind, key)
) STRICT;

CREATE TABLE IF NOT EXISTS character (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('protagonist','deuteragonist','antagonist','supporting','minor')),
  name        TEXT NOT NULL,
  profile_json TEXT NOT NULL DEFAULT '{}',
  state_json  TEXT NOT NULL DEFAULT '{}',
  arc_json    TEXT,
  locked      INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'overview',
  first_appear_chapter INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, name)
) STRICT;

CREATE TABLE IF NOT EXISTS golden_finger (
  project_id  TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  summary     TEXT NOT NULL DEFAULT '',
  rules_json  TEXT NOT NULL,
  reveal_chapter INTEGER NOT NULL DEFAULT 1,
  locked      INTEGER NOT NULL DEFAULT 0,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS story_arc (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN (
                'logline','selling_point','blurb','main_arc','theme','opening_hook')),
  summary     TEXT NOT NULL DEFAULT '',
  content_json TEXT,
  ordinal     INTEGER NOT NULL DEFAULT 0,
  locked      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS story_arc_beat (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  from_chapter INTEGER NOT NULL,
  to_chapter   INTEGER NOT NULL,
  beat_type    TEXT NOT NULL CHECK (beat_type IN (
                 'hook','setup','turn','payoff','cliff','reveal','breather')),
  intensity    INTEGER NOT NULL DEFAULT 3 CHECK (intensity BETWEEN 1 AND 5),
  description  TEXT NOT NULL DEFAULT '',
  fulfilled_chapter INTEGER,
  created_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_beat_range ON story_arc_beat(project_id, from_chapter, to_chapter);

-- ---------------------------------------------------------------- 开篇
CREATE TABLE IF NOT EXISTS opening_plan (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  revision      INTEGER NOT NULL DEFAULT 1,
  status        TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft','confirmed','superseded')),
  contract_json TEXT NOT NULL,
  hook_chain_json TEXT,
  validation_json TEXT,
  confirmed_at  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS ux_plan_confirmed
  ON opening_plan(project_id) WHERE status = 'confirmed';

CREATE TABLE IF NOT EXISTS opening_beat (
  id          TEXT PRIMARY KEY,
  plan_id     TEXT NOT NULL REFERENCES opening_plan(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL,
  chapter_idx INTEGER NOT NULL CHECK (chapter_idx BETWEEN 1 AND 3),
  ord         INTEGER NOT NULL,
  beat_type   TEXT NOT NULL CHECK (beat_type IN (
                'hook','setup','turn','payoff','cliff','reveal')),
  goal        TEXT NOT NULL,
  conflict    TEXT,
  info_gain   TEXT,
  emotion     TEXT,
  word_budget INTEGER NOT NULL DEFAULT 800,
  cast_json   TEXT,
  foreshadow_ops_json TEXT,
  must_hit_json TEXT NOT NULL DEFAULT '[]',
  UNIQUE (plan_id, chapter_idx, ord)
) STRICT;

-- ---------------------------------------------------------------- 正文与骨架
CREATE TABLE IF NOT EXISTS chapter (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx    INTEGER NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  content        TEXT NOT NULL DEFAULT '',
  word_count     INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft','streaming','generated','needs_review',
                                   'accepted','deslopped')),
  source         TEXT NOT NULL DEFAULT 'gen'
                 CHECK (source IN ('gen','manual','import')),
  current_version INTEGER NOT NULL DEFAULT 1,
  quality_json   TEXT,
  consistency_json TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (project_id, chapter_idx)
) STRICT;

CREATE TABLE IF NOT EXISTS chapter_version (
  id         TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  content    TEXT NOT NULL,
  word_count INTEGER NOT NULL DEFAULT 0,
  source     TEXT NOT NULL CHECK (source IN ('gen','repair','reroll','deslop','manual','derive')),
  note       TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_cv ON chapter_version(chapter_id, version DESC);

CREATE TABLE IF NOT EXISTS chapter_summary (
  chapter_id TEXT PRIMARY KEY REFERENCES chapter(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  chapter_idx INTEGER NOT NULL,
  l1         TEXT NOT NULL DEFAULT '',
  l2         TEXT NOT NULL DEFAULT '',
  mood       TEXT,
  created_at INTEGER NOT NULL
) STRICT;

-- 番外：独立于主线章节，不参与卷纲/章纲与字数目标
CREATE TABLE IF NOT EXISTS extra_chapter (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',
  theme      TEXT NOT NULL DEFAULT '',
  content    TEXT NOT NULL DEFAULT '',
  word_count INTEGER NOT NULL DEFAULT 0,
  status     TEXT NOT NULL DEFAULT 'draft'
             CHECK (status IN ('draft','generated')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_extra_pid ON extra_chapter(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outline_volume (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  idx           INTEGER NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  from_chapter  INTEGER NOT NULL,
  to_chapter    INTEGER NOT NULL,
  goal          TEXT NOT NULL DEFAULT '',
  conflict_escalation TEXT,
  climax_json   TEXT,
  arc_json      TEXT,
  beats_json    TEXT,
  status        TEXT NOT NULL DEFAULT 'draft'
                CHECK (status IN ('draft','confirmed','stale')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, idx)
) STRICT;

-- 全书大纲：只放书级内容，不掺单卷细节
CREATE TABLE IF NOT EXISTS book_outline (
  project_id  TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  logline     TEXT NOT NULL DEFAULT '',
  theme       TEXT NOT NULL DEFAULT '',
  ending      TEXT NOT NULL DEFAULT '',
  acts_json   TEXT NOT NULL DEFAULT '[]',
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','confirmed')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

-- 单卷卷纲：逐卷生成，和全书大纲分开
CREATE TABLE IF NOT EXISTS volume_outline (
  project_id          TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  volume_idx          INTEGER NOT NULL,
  goal                TEXT NOT NULL DEFAULT '',
  core_conflict       TEXT NOT NULL DEFAULT '',
  beats_json          TEXT NOT NULL DEFAULT '[]',
  climax              TEXT NOT NULL DEFAULT '',
  escalation          TEXT NOT NULL DEFAULT '',
  cast_json           TEXT NOT NULL DEFAULT '[]',
  foreshadow_ops_json TEXT NOT NULL DEFAULT '[]',
  ending_state        TEXT NOT NULL DEFAULT '',
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft','confirmed')),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  PRIMARY KEY (project_id, volume_idx)
) STRICT;

-- 全书大纲的详细契约：角色弧、势力、支线、转折点、力量/节奏计划等
CREATE TABLE IF NOT EXISTS book_outline_detail (
  project_id  TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

-- 单卷卷纲的详细契约：赌注、支线、关系变化、力量变化、新设定、交接等
CREATE TABLE IF NOT EXISTS volume_outline_detail (
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  volume_idx  INTEGER NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, volume_idx)
) STRICT;

CREATE TABLE IF NOT EXISTS outline_chapter (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx   INTEGER NOT NULL,
  volume_idx    INTEGER NOT NULL DEFAULT 1,
  source        TEXT NOT NULL DEFAULT 'planned'
                CHECK (source IN ('planned','opening','derived')),
  status        TEXT NOT NULL DEFAULT 'planned'
                CHECK (status IN ('planned','pending_text','derived','needs_resync','confirmed')),
  goal          TEXT NOT NULL DEFAULT '',
  title         TEXT,
  scenes_json   TEXT,
  cast_json     TEXT,
  conflict      TEXT,
  info_gain     TEXT,
  hook_type     TEXT,
  hook_text     TEXT,
  foreshadow_ops_json TEXT,
  must_hit_json TEXT DEFAULT '[]',
  taboo_json    TEXT,
  continuity_anchor TEXT,
  word_budget   INTEGER NOT NULL DEFAULT 2300,
  chapter_id    TEXT,
  from_beat_id  TEXT,
  derived_revision INTEGER,
  text_fingerprint TEXT,
  drift_json    TEXT,
  edited_by     TEXT NOT NULL DEFAULT 'ai' CHECK (edited_by IN ('ai','user')),
  -- 1 = 全书大结局章（允许超出 project.target_chapters，写完即收官）
  is_finale     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, chapter_idx)
) STRICT;

-- 章纲 ⟷ 正文 1:1 自动回填
CREATE TRIGGER IF NOT EXISTS trg_chapter_link_outline
AFTER INSERT ON chapter
BEGIN
  UPDATE outline_chapter
     SET chapter_id = NEW.id, updated_at = NEW.created_at
   WHERE project_id = NEW.project_id
     AND chapter_idx = NEW.chapter_idx
     AND chapter_id IS NULL;
END;

-- ---------------------------------------------------------------- 质量
CREATE TABLE IF NOT EXISTS chapter_quality (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL REFERENCES chapter(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL DEFAULT 1,
  metrics_json TEXT NOT NULL,
  gate_json    TEXT NOT NULL,
  rubric_json  TEXT,
  verdict    TEXT NOT NULL CHECK (verdict IN ('pass','warn','fail')),
  stage      TEXT NOT NULL CHECK (stage IN ('pre_deslop','post_deslop','manual')),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_cq ON chapter_quality(chapter_id, created_at DESC);

CREATE TABLE IF NOT EXISTS style_profile (
  project_id        TEXT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  commercial_intensity TEXT NOT NULL DEFAULT 'strong'
                    CHECK (commercial_intensity IN ('strong','standard','soft')),
  tone              TEXT NOT NULL DEFAULT 'terse'
                    CHECK (tone IN ('terse','lush','suspense','hot')),
  long_short_ratio  REAL NOT NULL DEFAULT 1.0,
  avg_para_len      INTEGER NOT NULL DEFAULT 45,
  opening_mode      TEXT NOT NULL DEFAULT 'conflict'
                    CHECK (opening_mode IN ('hook','scene','conflict')),
  taboo_json        TEXT NOT NULL DEFAULT '[]',
  updated_at        INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS voice_card (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  character_id  TEXT NOT NULL REFERENCES character(id) ON DELETE CASCADE,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  by_mood_json  TEXT NOT NULL DEFAULT '{}',
  catchphrase   TEXT,
  frequent_actions_json TEXT NOT NULL DEFAULT '[]',
  updated_at    INTEGER NOT NULL,
  UNIQUE (project_id, character_id)
) STRICT;

-- ---------------------------------------------------------------- canon
CREATE TABLE IF NOT EXISTS opening_canon (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  chapter_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS canon_constraint (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN (
               'name','place','item','gf_reveal','cast','foreshadow',
               'voice','world_fact','power_level')),
  key        TEXT NOT NULL,
  value_json TEXT NOT NULL,
  source     TEXT NOT NULL DEFAULT 'opening_text'
             CHECK (source IN ('opening_text','overview','user')),
  locked     INTEGER NOT NULL DEFAULT 1,
  from_chapter INTEGER,
  evidence_quote TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (project_id, kind, key)
) STRICT;

CREATE TABLE IF NOT EXISTS canon_event (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'provisional'
             CHECK (status IN ('provisional','canon','rejected')),
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ce ON canon_event(project_id, chapter_idx);

CREATE TABLE IF NOT EXISTS canon_conflict (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  entity_kind TEXT NOT NULL,
  entity_key  TEXT NOT NULL,
  text_value_json TEXT,
  outline_value_json TEXT,
  chapter_idx INTEGER,
  severity   TEXT NOT NULL DEFAULT 'warn' CHECK (severity IN ('info','warn','error')),
  resolution TEXT NOT NULL DEFAULT 'text_wins'
             CHECK (resolution IN ('text_wins','outline_wins_pending_rewrite','ignored','manual')),
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS outline_adaptation (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  target_kind TEXT NOT NULL,
  target_id  TEXT NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  reason     TEXT,
  conflict_id TEXT,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS foreshadow (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  plant_chapter INTEGER NOT NULL,
  due_chapter   INTEGER,
  payoff_chapter INTEGER,
  open_priority TEXT NOT NULL DEFAULT 'small'
                CHECK (open_priority IN ('small','medium','large')),
  status      TEXT NOT NULL DEFAULT 'planned'
              CHECK (status IN ('planned','planted','developing','due_soon',
                                'paid_off','overdue','abandoned')),
  note        TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (project_id, key)
) STRICT;

CREATE TABLE IF NOT EXISTS foreshadow_event (
  id           TEXT PRIMARY KEY,
  foreshadow_id TEXT NOT NULL REFERENCES foreshadow(id) ON DELETE CASCADE,
  chapter_idx  INTEGER NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('plant','advance','payoff','abandon')),
  quote        TEXT,
  created_at   INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS directive (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('add_setting','style','ban','fix_fact','note')),
  scope      TEXT NOT NULL DEFAULT 'project',
  priority   INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  body       TEXT NOT NULL,
  apply_from_chapter INTEGER,
  consumed_json TEXT,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- 编排
CREATE TABLE IF NOT EXISTS project_stage_state (
  project_id     TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  stage          TEXT NOT NULL,
  scope_key      TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'ready'
                 CHECK (status IN ('locked','ready','running','needs_review','done','stale')),
  artifact_id    TEXT,
  artifact_version INTEGER,
  confirmed_at   INTEGER,
  last_run_at    INTEGER,
  last_task_id   TEXT,
  input_fingerprint TEXT,
  stale_level    TEXT NOT NULL DEFAULT 'none'
                 CHECK (stale_level IN ('none','advisory','structural')),
  stale_reason_json TEXT,
  stale_ack_at   INTEGER,
  stale_ack_fingerprint TEXT,
  gate_json      TEXT,
  progress_json  TEXT,
  quality_json   TEXT,
  degraded       INTEGER NOT NULL DEFAULT 0,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (project_id, stage, scope_key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_pss ON project_stage_state(project_id, stage);

CREATE TABLE IF NOT EXISTS artifact_watch_hash (
  project_id TEXT NOT NULL,
  stage      TEXT NOT NULL,
  scope_key  TEXT NOT NULL DEFAULT '',
  watch_path TEXT NOT NULL,
  hash       TEXT NOT NULL,
  PRIMARY KEY (project_id, stage, scope_key, watch_path)
) STRICT;

CREATE TABLE IF NOT EXISTS artifact_dep (
  project_id TEXT NOT NULL,
  from_stage TEXT NOT NULL,
  from_scope TEXT NOT NULL DEFAULT '',
  to_stage   TEXT NOT NULL,
  to_scope   TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL DEFAULT 'hard' CHECK (kind IN ('hard','soft')),
  PRIMARY KEY (project_id, from_stage, from_scope, to_stage, to_scope)
) STRICT;

CREATE TABLE IF NOT EXISTS stage_run (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  stage      TEXT NOT NULL,
  scope_key  TEXT NOT NULL DEFAULT '',
  gate_json  TEXT,
  degraded   INTEGER NOT NULL DEFAULT 0,
  missing_json TEXT,
  task_id    TEXT,
  ok         INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_sr ON stage_run(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS generation_task (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL,
  scope_key   TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'queued'
              CHECK (status IN ('queued','running','paused','done','failed','cancelled')),
  locked_by   TEXT,
  cursor_json TEXT,
  progress_json TEXT,
  result_json TEXT,
  error_json  TEXT,
  heartbeat_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_gt ON generation_task(project_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS llm_call_log (
  id         TEXT PRIMARY KEY,
  project_id TEXT,
  stage      TEXT NOT NULL,
  model      TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'json' CHECK (kind IN ('json','text','stream')),
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok         INTEGER NOT NULL DEFAULT 1,
  error_code TEXT,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_lcl ON llm_call_log(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS prompt_snapshot (
  id         TEXT PRIMARY KEY,
  project_id TEXT,
  stage      TEXT NOT NULL,
  scope_key  TEXT NOT NULL DEFAULT '',
  messages_json TEXT NOT NULL,
  segments_json TEXT NOT NULL DEFAULT '[]',
  est_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_ps ON prompt_snapshot(project_id, created_at DESC);

-- ---------------------------------------------------------------- 数值台账
-- 从正文抽取的数值事件：余额、收支、状态值（百分比/倒计时）
CREATE TABLE IF NOT EXISTS ledger_event (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  metric      TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('balance','transition','gain','spend','state')),
  value       REAL NOT NULL,
  value2      REAL,
  value_text  TEXT NOT NULL,
  value2_text TEXT,
  quote       TEXT NOT NULL,
  pos         INTEGER NOT NULL,
  text_hash   TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_le ON ledger_event(project_id, metric, chapter_idx, pos);

-- 抽取缓存：即使某章没有任何数值事件，也记录“已抽过”，避免反复重抽
CREATE TABLE IF NOT EXISTS ledger_extract_cache (
  project_id   TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx  INTEGER NOT NULL,
  text_hash    TEXT NOT NULL,
  extracted_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, chapter_idx)
) STRICT;

-- ---------------------------------------------------------------- 检索（bigram）
CREATE TABLE IF NOT EXISTS search_doc (
  rowid      INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  doc_kind   TEXT NOT NULL,
  ref_id     TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  bigram_text TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, doc_kind, ref_id)
) STRICT;

CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
  bigram_text,
  content='search_doc',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_search_ai AFTER INSERT ON search_doc BEGIN
  INSERT INTO search_fts(rowid, bigram_text) VALUES (new.rowid, new.bigram_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_search_ad AFTER DELETE ON search_doc BEGIN
  INSERT INTO search_fts(search_fts, rowid, bigram_text)
    VALUES ('delete', old.rowid, old.bigram_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_search_au AFTER UPDATE ON search_doc BEGIN
  INSERT INTO search_fts(search_fts, rowid, bigram_text)
    VALUES ('delete', old.rowid, old.bigram_text);
  INSERT INTO search_fts(rowid, bigram_text) VALUES (new.rowid, new.bigram_text);
END;

-- ---------------------------------------------------------------- 状态卡
-- 每章从正文抽取的当前状态（数值/物品/阶位/位置/限时），写下一章时作为权威基线注入。
CREATE TABLE IF NOT EXISTS chapter_state (
  chapter_id  TEXT PRIMARY KEY REFERENCES chapter(id) ON DELETE CASCADE,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  state_json  TEXT NOT NULL,
  text_hash   TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;

-- 状态卡里的长期事实（专名/设定/身份），按 project+kind+key 取最新值。
CREATE TABLE IF NOT EXISTS chapter_fact (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  value_json  TEXT NOT NULL,
  quote       TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  UNIQUE(project_id, kind, key)
) STRICT;

-- ---------------------------------------------------------------- 章末结算
-- 每章写完后的最后一次「契约 vs 正文」对账结果；clean/settled 表示对平，unresolved 需要人工看。
CREATE TABLE IF NOT EXISTS chapter_settle (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('clean','settled','unresolved','skipped')),
  drift_json  TEXT NOT NULL DEFAULT '[]',
  note        TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  UNIQUE(project_id, chapter_idx)
) STRICT;

-- 每次结算的历史（保留最近 20 次/章），用于回看「这一章怎么从待处理变成对平的」。
CREATE TABLE IF NOT EXISTS chapter_settle_run (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('clean','settled','unresolved','skipped')),
  drift_json  TEXT NOT NULL DEFAULT '[]',
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_settle_run ON chapter_settle_run(project_id, chapter_idx, created_at);
-- 全书事实登记表：人物/物品/任务。大纲期写入，正文与结算按它核对，避免「名字/任务状态满天飞」。
CREATE TABLE IF NOT EXISTS story_fact (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('person','item','task')),
  key         TEXT NOT NULL,
  value_json  TEXT NOT NULL DEFAULT '{}',
  chapter_idx INTEGER NOT NULL DEFAULT 0,
  locked      INTEGER NOT NULL DEFAULT 1,
  source      TEXT NOT NULL DEFAULT 'outline',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(project_id, kind, key)
) STRICT;
CREATE INDEX IF NOT EXISTS idx_story_fact ON story_fact(project_id, kind);
-- 作者/裁决锁定的「真相」：某一章某个指标/物品的权威值。修复时优先按它传播。
CREATE TABLE IF NOT EXISTS continuity_fact (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  chapter_idx INTEGER NOT NULL,
  value_json  TEXT NOT NULL,
  quote       TEXT NOT NULL DEFAULT '',
  note        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  UNIQUE(project_id, kind, key)
) STRICT;

-- ---------------------------------------------------------------- 索引
-- ---------------------------------------------------------------- 大纲期设定契约
-- 总纲 / 卷纲 / 章纲在生成时承诺的数值、物品、阶位、时间线；修复与写正文都以它为准。
CREATE TABLE IF NOT EXISTS outline_contract (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  scope         TEXT NOT NULL CHECK(scope IN ('book','volume','chapter')),
  ref_idx       INTEGER NOT NULL,
  contract_json TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','stale')),
  errors_json   TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(project_id, scope, ref_idx)
) STRICT;

-- ---------------------------------------------------------------- 人工意见
CREATE TABLE IF NOT EXISTS review_note (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  instruction TEXT NOT NULL,
  scope_json  TEXT NOT NULL DEFAULT '{}',
  status      TEXT NOT NULL DEFAULT 'located' CHECK(status IN ('located','fixing','fixed','partial','dismissed')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS review_match (
  id           TEXT PRIMARY KEY,
  note_id      TEXT NOT NULL REFERENCES review_note(id) ON DELETE CASCADE,
  chapters_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  description  TEXT NOT NULL,
  suggestion   TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','applied','reverted','skipped','failed')),
  result_json  TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_review_note_pid ON review_note(project_id, chapter_idx, created_at);
CREATE INDEX IF NOT EXISTS idx_review_match_nid ON review_match(note_id, status);

CREATE INDEX IF NOT EXISTS idx_state_pid ON chapter_state(project_id, chapter_idx);
CREATE INDEX IF NOT EXISTS idx_settle_pid ON chapter_settle(project_id, chapter_idx);
CREATE INDEX IF NOT EXISTS idx_fact_pid ON chapter_fact(project_id, chapter_idx);
CREATE INDEX IF NOT EXISTS idx_cfact_pid ON continuity_fact(project_id, kind);
CREATE INDEX IF NOT EXISTS idx_setting_pid ON setting_entry(project_id, kind);
CREATE INDEX IF NOT EXISTS idx_char_pid ON character(project_id, role);
CREATE INDEX IF NOT EXISTS idx_oc_pid ON outline_chapter(project_id, chapter_idx);
CREATE INDEX IF NOT EXISTS idx_vol_pid ON outline_volume(project_id, idx);
CREATE INDEX IF NOT EXISTS idx_volume_outline_pid ON volume_outline(project_id, volume_idx);
CREATE INDEX IF NOT EXISTS idx_volume_outline_detail_pid ON volume_outline_detail(project_id, volume_idx);
CREATE INDEX IF NOT EXISTS idx_ch_pid ON chapter(project_id, chapter_idx);
CREATE INDEX IF NOT EXISTS idx_fs_pid ON foreshadow(project_id, status);
CREATE INDEX IF NOT EXISTS idx_dir_pid ON directive(project_id, active);

-- ---------------------------------------------------------------- 小说知识库
-- 项目级「人物 / 地点 / 势力 / 物品 / 力量体系 / 术语 / 事件 / 规则」词条。
-- 与 setting_entry（总览生成的结构化设定）、character（本书角色）、story_fact（全书事实）互补：
-- 知识库是作者可编辑、可追溯、可注入写作上下文的统一资料层。
CREATE TABLE IF NOT EXISTS kb_entry (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK(kind IN ('character','location','faction','item','power','term','event','rule','other')),
  name          TEXT NOT NULL,
  aliases_json  TEXT NOT NULL DEFAULT '[]',
  summary       TEXT NOT NULL DEFAULT '',
  detail        TEXT NOT NULL DEFAULT '',
  tags_json     TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'canon' CHECK(status IN ('canon','draft','archived')),
  importance    INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  locked        INTEGER NOT NULL DEFAULT 0,
  first_chapter INTEGER,
  source        TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','outline','chapter','sync','import')),
  source_ref    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE(project_id, kind, name)
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_source_ref ON kb_entry(project_id, source_ref);
CREATE INDEX IF NOT EXISTS idx_kb_entry_pid ON kb_entry(project_id, kind, importance);
CREATE INDEX IF NOT EXISTS idx_kb_entry_name ON kb_entry(project_id, name);

CREATE TABLE IF NOT EXISTS kb_relation (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  from_id    TEXT NOT NULL REFERENCES kb_entry(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES kb_entry(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK(kind IN ('ally','rival','family','belongs','owns','located','causes','knows','other')),
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(project_id, from_id, to_id, kind)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_kb_rel_pid ON kb_relation(project_id, from_id);
CREATE INDEX IF NOT EXISTS idx_kb_rel_to ON kb_relation(project_id, to_id);

CREATE TABLE IF NOT EXISTS kb_mention (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  entry_id    TEXT NOT NULL REFERENCES kb_entry(id) ON DELETE CASCADE,
  chapter_idx INTEGER NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  first_quote TEXT NOT NULL DEFAULT '',
  updated_at  INTEGER NOT NULL,
  UNIQUE(entry_id, chapter_idx)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_kb_mention_pid ON kb_mention(project_id, chapter_idx);

-- ---------------------------------------------------------------- 写作知识库（全局）
-- 供「生成小说」时检索注入：方法论 / 拆书案例 / 素材片段 / 设定资产 / 题材模板。
-- 与项目级 kb_entry（某本书自己的设定）分开：这里是跨书复用的写作知识，不随项目删除。
CREATE TABLE IF NOT EXISTS craft_doc (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK(kind IN ('methodology','case','fragment','asset','template')),
  title        TEXT NOT NULL,
  summary      TEXT NOT NULL DEFAULT '',
  body         TEXT NOT NULL DEFAULT '',
  tags_json    TEXT NOT NULL DEFAULT '[]',
  channel      TEXT NOT NULL DEFAULT '' CHECK(channel IN ('','男频','女频')),
  genre        TEXT NOT NULL DEFAULT '',
  stage        TEXT NOT NULL DEFAULT '',
  source       TEXT NOT NULL CHECK(source IN ('manual','import','extract','skills','builtin','sync')),
  source_ref   TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  importance   INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  locked       INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)),
  usage_count  INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  bigram_text  TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_craft_source ON craft_doc(source, source_ref) WHERE source_ref <> '';
CREATE INDEX IF NOT EXISTS idx_craft_kind ON craft_doc(kind, status, importance);
CREATE INDEX IF NOT EXISTS idx_craft_stage ON craft_doc(stage, status);

CREATE VIRTUAL TABLE IF NOT EXISTS craft_fts USING fts5(
  bigram_text,
  content='craft_doc',
  content_rowid='rowid',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_craft_ai AFTER INSERT ON craft_doc BEGIN
  INSERT INTO craft_fts(rowid, bigram_text) VALUES (new.rowid, new.bigram_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_craft_ad AFTER DELETE ON craft_doc BEGIN
  INSERT INTO craft_fts(craft_fts, rowid, bigram_text)
    VALUES ('delete', old.rowid, old.bigram_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_craft_au AFTER UPDATE ON craft_doc BEGIN
  INSERT INTO craft_fts(craft_fts, rowid, bigram_text)
    VALUES ('delete', old.rowid, old.bigram_text);
  INSERT INTO craft_fts(rowid, bigram_text) VALUES (new.rowid, new.bigram_text);
END;

-- 拆书任务（全局，不绑项目）：拆别人的书 → 只存方法与证据位置，不存原文
CREATE TABLE IF NOT EXISTS craft_job (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL DEFAULT 'deconstruct'
                CHECK (kind IN ('deconstruct')),
  title         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running','done','failed','cancelled')),
  progress_json TEXT,
  result_json   TEXT,
  error_json    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_craft_job ON craft_job(created_at DESC);

-- 写作知识库向量（可选能力）：只有配置了 NOVEL_EMBED_MODEL 才会写入。
-- 向量按 doc_id 缓存，doc 更新后 updated_at 落后于 craft_doc.updated_at 就重算。
CREATE TABLE IF NOT EXISTS craft_vec (
  doc_id     TEXT PRIMARY KEY REFERENCES craft_doc(id) ON DELETE CASCADE,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vec        BLOB NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- ---------------------------------------------------------------- 样板书（参考画像）
-- 用户导入的样板书只用来提炼「画像」：切入角度、节奏、爽点密度、副本结构、标题命名法。
-- 原文不参与后续生成（避免整本复刻），落库的是画像 JSON 与少量标题样本；
-- 原始 txt 副本另存在 data/samples/<id>.txt，供人工核对。
CREATE TABLE IF NOT EXISTS style_sample (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL DEFAULT '',
  author        TEXT,
  genre         TEXT,
  intro         TEXT,
  source_path   TEXT,
  chapter_count INTEGER NOT NULL DEFAULT 0,
  char_count    INTEGER NOT NULL DEFAULT 0,
  arc_count     INTEGER NOT NULL DEFAULT 0,
  arcs_json     TEXT,
  titles_json   TEXT,
  profile_json  TEXT,
  profile_model TEXT,
  profile_at    INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;
