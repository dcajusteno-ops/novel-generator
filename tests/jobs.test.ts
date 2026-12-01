import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const dbFile = path.join(os.tmpdir(), `novel-jobs-test-${process.pid}-${Date.now()}.db`);
process.env.NOVEL_DB = dbFile;

const { ensureMigrated } = await import("../src/core/db/migrate.ts");
const { startJob, listJobs, reapStaleJobs, cancelJob, getJobView } = await import("../src/core/jobs/runner.ts");

const db = ensureMigrated();
const P = "JOBS";
const t = Date.now();
db.prepare(
  `INSERT INTO project (id, title, status, phase, target_chapters, chapter_words, created_at, updated_at)
   VALUES (?, '任务测试', 'writing', 'body', 10, 2000, ?, ?)`,
).run(P, t, t);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function row(id: string): Record<string, unknown> | undefined {
  return db.prepare(`SELECT * FROM generation_task WHERE id = ?`).get(id) as unknown as
    | Record<string, unknown>
    | undefined;
}

function insertRow(id: string, status: string, heartbeatAt: number): void {
  db.prepare(
    `INSERT INTO generation_task (id, project_id, stage, scope_key, status, progress_json, created_at, updated_at, heartbeat_at)
     VALUES (?, ?, 'autopilot', '1-10', ?, '{}', ?, ?, ?)`,
  ).run(id, P, status, heartbeatAt, heartbeatAt, heartbeatAt);
}

async function waitStatus(id: string, wanted: string, timeoutMs = 4000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (row(id)?.status === wanted) return;
    await sleep(20);
  }
  assert.fail(`任务 ${id} 没有在 ${timeoutMs}ms 内变成 ${wanted}（当前 ${String(row(id)?.status)}）`);
}

test("心跳超时的行会被清成 failed，并标记 reaped", () => {
  const old = Date.now() - 10 * 60_000;
  insertRow("stale-row", "running", old);
  assert.ok(reapStaleJobs(db) >= 1);
  const r = row("stale-row");
  assert.equal(r?.status, "failed");
  assert.equal((JSON.parse(String(r?.error_json)) as { reaped?: boolean }).reaped, true);
});

test("心跳新鲜的任务不会被误判", () => {
  insertRow("fresh-row", "running", Date.now());
  reapStaleJobs(db);
  assert.equal(row("fresh-row")?.status, "running");
});

test("本进程里还在跑的任务不会被 reaper 判死", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const { id } = startJob(
    {
      projectId: P,
      stage: "autopilot-live",
      scopeKey: "1-10",
      run: async () => {
        await gate;
        return { reason: "target" };
      },
    },
    db,
  );
  await waitStatus(id, "running");

  // 模拟「事件循环被卡住 10 分钟」：心跳和 updated_at 都停在过去
  db.prepare(`UPDATE generation_task SET heartbeat_at = ?, updated_at = ? WHERE id = ?`).run(
    Date.now() - 10 * 60_000,
    Date.now() - 10 * 60_000,
    id,
  );
  reapStaleJobs(db);
  assert.equal(row(id)?.status, "running", "本进程里活着的任务不该被心跳超时误杀");

  // 万一仍被外部判死（另一个进程/旧代码），任务收尾仍要能正常落 done
  db.prepare(`UPDATE generation_task SET status = 'failed', error_json = ? WHERE id = ?`).run(
    JSON.stringify({ message: "心跳超时", reaped: true }),
    id,
  );
  const view = getJobView(P, id, db);
  assert.ok(view);
  release();
  await waitStatus(id, "done");

  const doneRow = row(id);
  assert.equal(JSON.parse(String(doneRow?.result_json)).reason, "target");
  // 任务列表要把返回值带给页面，页面才能说清「为什么停了」
  const listed = listJobs(P, db);
  const hit = [...listed.active, ...listed.recent].find((j) => j.id === id);
  assert.equal((hit?.result as { reason?: string } | undefined)?.reason, "target");
});

test("已判死的行只要任务还活着，下一次进度写入就会自愈成 running", async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let push: ((p: { message?: string; done?: number; total?: number }) => void) | undefined;
  const { id } = startJob(
    {
      projectId: P,
      stage: "autopilot-heal",
      run: async ({ setProgress }) => {
        push = setProgress;
        await gate;
        return null;
      },
    },
    db,
  );
  await waitStatus(id, "running");

  db.prepare(`UPDATE generation_task SET status = 'failed', error_json = ? WHERE id = ?`).run(
    JSON.stringify({ message: "心跳超时", reaped: true }),
    id,
  );
  assert.equal(row(id)?.status, "failed");

  push?.({ message: "继续写第 3 章", done: 2, total: 10 });
  assert.equal(row(id)?.status, "running");
  assert.equal(row(id)?.error_json, null);

  release();
  await waitStatus(id, "done");
});

test("startJob 不会复用心跳已经停了的僵尸行", () => {
  insertRow("zombie-row", "running", Date.now() - 10 * 60_000);
  const { id } = startJob(
    {
      projectId: P,
      stage: "autopilot",
      scopeKey: "1-10",
      run: async () => null,
    },
    db,
  );
  assert.notEqual(id, "zombie-row");
  assert.equal(row("zombie-row")?.status, "failed");
});

test("取消任务：内存里的任务被中断，状态落成 cancelled", async () => {
  const { id } = startJob(
    {
      projectId: P,
      stage: "autopilot-cancel",
      run: async ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
    },
    db,
  );
  await waitStatus(id, "running");
  assert.equal(cancelJob(P, "autopilot-cancel", db), true);
  await waitStatus(id, "cancelled");
  assert.equal(getJobView(P, id, db)?.status, "cancelled");
});
