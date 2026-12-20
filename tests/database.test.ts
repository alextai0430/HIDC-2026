import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { rankGlobal } from "../lib/scoring";
import { DEFAULT_SCORING_RULES } from "../lib/scoring-config";
import type { Competitor, ScoringRules, Snapshot, Submission } from "../lib/model";

const migration = (suffix: string) => {
  const matches = readdirSync("supabase/migrations").filter((name) => name.endsWith(suffix));
  assert.equal(matches.length, 1, `Expected one migration ending in ${suffix}, found: ${matches.join(", ")}`);
  return readFileSync(join("supabase/migrations", matches[0]), "utf8");
};
test("Performance Handbook migration seeds the guide and restricts direct database access", async () => {
  const db = new PGlite();
  try {
    await db.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;");
    await db.exec(migration("_performance_handbook.sql"));
    const result = await db.query<{ content: { criteria: { name: string; examples: { points: string }[] }[] }; revision: number }>("SELECT content, revision FROM public.performance_handbook");
    assert.equal(result.rows[0].revision, 1);
    assert.deepEqual(result.rows[0].content.criteria.map(row => row.name), ["Control", "Style", "Space Usage", "Choreography", "Construction", "Showmanship"]);
    assert.equal(result.rows[0].content.criteria[5].examples[0].points, "≥-1.5");
    await db.exec("SET ROLE authenticated");
    await assert.rejects(db.query("SELECT content FROM public.performance_handbook"), /permission denied/);
    await assert.rejects(db.exec("UPDATE public.performance_handbook SET revision = 2"), /permission denied/);
    await db.exec("RESET ROLE; SET ROLE service_role");
    await db.exec("UPDATE public.performance_handbook SET revision = 2 WHERE id AND revision = 1");
    const updated = await db.query<{ revision: number }>("SELECT revision FROM public.performance_handbook");
    assert.equal(updated.rows[0].revision, 2);
  } finally { await db.close(); }
});
test("PostgreSQL migration enforces RLS, lifecycle, deduplication, versions and attribution", async () => {
  const db = new PGlite();
  await db.exec(
    `create role anon;create role authenticated;create role service_role bypassrls;create role supabase_admin;create schema auth;create table auth.users(id uuid primary key);create function auth.uid() returns uuid language sql as $$select null::uuid$$;create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);`,
  );
  const sql = readFileSync("supabase/migrations/001_hidc.sql", "utf8").replace(
    "alter publication supabase_realtime add table public.competitors;",
    "",
  );
  await db.exec(sql);
  await db.exec(
    readFileSync("supabase/migrations/002_live_and_admin.sql", "utf8").replace(
      "alter publication supabase_realtime add table public.live_signal;",
      "",
    ),
  );
  const user = crypto.randomUUID(),
    other = crypto.randomUUID(),
    admin = crypto.randomUUID(),
    comp = crypto.randomUUID();
  await db.exec(
    `insert into auth.users values('${user}'),('${other}'),('${admin}');insert into profiles(id,name,slot,role) values('${user}','J1',1,'judge'),('${other}','J2',2,'judge'),('${admin}','Organizer',null,'server_admin');insert into competitors(id,name,division,position) values('${comp}','Test','Individual Open',1);`,
  );
  const invoke = (id: string, version: number, actor = user, slot = 1) =>
    db.query(`select apply_score($1,$2,$3,$4,$5,'put_event',$6)`, [
      actor,
      slot,
      id,
      comp,
      version,
      JSON.stringify({
        id: crypto.randomUUID(),
        trick: "T 3D",
        level: 1,
        features: [],
        at: new Date().toISOString(),
      }),
    ]);
  await assert.rejects(invoke(crypto.randomUUID(), 0), /not active/);
  await db.query(`select manage_competitor($1,'activate',$2)`, [
    admin,
    JSON.stringify({ id: comp }),
  ]);
  const op = crypto.randomUUID();
  await invoke(op, 0);
  await invoke(op, 0);
  const first = await db.query<{ version: number; events: unknown[] }>(
    "select version,events from submissions where user_id=$1",
    [user],
  );
  assert.equal(first.rows[0].version, 1);
  assert.equal(first.rows[0].events.length, 1);
  await assert.rejects(invoke(crypto.randomUUID(), 0), /Version conflict/);
  await assert.rejects(
    invoke(crypto.randomUUID(), 1, other, 1),
    /no longer active/,
  );
  await db.query(`select manage_competitor($1,'lock',$2)`, [
    admin,
    JSON.stringify({ id: comp }),
  ]);
  await invoke(crypto.randomUUID(), 1);
  await invoke(crypto.randomUUID(), 0, other, 2);
  await db.exec("set role authenticated");
  await assert.rejects(
    db.query("select * from submissions"),
    /permission denied/,
  );
  await assert.rejects(
    db.query(`select apply_score($1,1,$2,$3,2,'finish','{"finished":true}')`, [
      user,
      crypto.randomUUID(),
      comp,
    ]),
    /permission denied/,
  );
  await db.exec("reset role");
  const audit = await db.query<{ count: number }>(
    "select count(*)::int as count from audit",
  );
  assert.equal(audit.rows[0].count, 5);
  for (let i = 0; i < 6; i++) {
    const r = await db.query<{ consume_unlock_attempt: boolean }>(
      "select consume_unlock_attempt($1)",
      [user],
    );
    assert.equal(r.rows[0].consume_unlock_attempt, i < 5);
  }
  await db.exec(
    readFileSync(
      "supabase/migrations/003_usernames_and_development_access.sql",
      "utf8",
    ),
  );
  const usernames = await db.query<{ username: string }>(
    "select username from profiles",
  );
  assert.ok(usernames.rows.every((p) => p.username.length <= 32));
  await assert.rejects(
    db.query("select manage_competitor($1,'lock',$2,false)", [
      user,
      JSON.stringify({ id: comp }),
    ]),
    /Organizer required/,
  );
  await db.query("select manage_competitor($1,'lock',$2,true)", [
    user,
    JSON.stringify({ id: comp }),
  ]);
  await db.exec("set role authenticated");
  await assert.rejects(
    db.query("select manage_competitor($1,'lock',$2,true)", [
      user,
      JSON.stringify({ id: comp }),
    ]),
    /permission denied/,
  );
  await db.exec("reset role");
  // Upgrade an existing event with scores and acknowledged operation IDs already present.
  await db.query("update profiles set username='alexandertai' where id=$1", [
    user,
  ]);
  await db.query("update profiles set username='organizer' where id=$1", [
    admin,
  ]);
  const beforeProfiles = (await db.query("select * from profiles order by id"))
    .rows;
  const beforeScores = (await db.query("select * from submissions order by id"))
    .rows;
  const beforeOps = (await db.query("select * from operations order by id"))
    .rows;
  const beforeAudit = (await db.query("select * from audit order by id")).rows;
  await db.exec(
    readFileSync("supabase/migrations/004_admin_judge_access.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/005_profile_settings.sql", "utf8"),
  );
  await db.exec(
    readFileSync("supabase/migrations/006_division_judges.sql", "utf8"),
  );
  await db.exec(
    migration("_user_appearance_preferences.sql"),
  );
  const beforePointConfigScores = (
    await db.query("select * from submissions order by id")
  ).rows;
  await db.exec(
    migration("_technical_point_configuration.sql"),
  );
  const initialPointConfig = await db.query<{ revision: number; data_revision: number; t1d: string }>(
    "select revision,data_revision,rules->'bases'->'T'->>'1D' as t1d from scoring_configuration where config_id='global'",
  );
  assert.equal(initialPointConfig.rows[0].revision, 1);
  assert.equal(initialPointConfig.rows[0].data_revision, 1);
  assert.equal(initialPointConfig.rows[0].t1d, "0.1");
  await db.exec("set role authenticated");
  await assert.rejects(
    db.query("select * from scoring_configuration"),
    /permission denied/,
  );
  await assert.rejects(
    db.query(
      "select update_scoring_configuration($1,1,1,'{}','{}')",
      [user],
    ),
    /permission denied/,
  );
  await db.exec("reset role");
  const updatedRules = (
    await db.query<{ rules: Record<string, any> }>(
      "select rules from scoring_configuration where config_id='global'",
    )
  ).rows[0].rules;
  updatedRules.bases.T["1D"] = 3;
  const pointImpact = {
    technicalSubmissions: 1,
    technicalEventValues: 2,
    competitors: 1,
    rankingDivisions: 1,
    finalizedRankings: 0,
  };
  // A concurrent score-data write invalidates the impact snapshot before any rule changes.
  await db.query("update submissions set updated_at=updated_at where user_id=$1", [user]);
  await assert.rejects(
    db.query(
      "select update_scoring_configuration($1,1,1,$2,$3)",
      [user, JSON.stringify(updatedRules), JSON.stringify(pointImpact)],
    ),
    /scoring data changed/i,
  );
  await assert.rejects(
    db.query(
      "select update_scoring_configuration($1,1,2,$2,$3)",
      [other, JSON.stringify(updatedRules), JSON.stringify(pointImpact)],
    ),
    /access denied/,
  );
  const configUpdate = await db.query<{ result: Record<string, any> }>(
    "select update_scoring_configuration($1,1,2,$2,$3) as result",
    [user, JSON.stringify(updatedRules), JSON.stringify(pointImpact)],
  );
  assert.equal(configUpdate.rows[0].result.changed, true);
  assert.equal(configUpdate.rows[0].result.revision, 2);
  assert.equal(configUpdate.rows[0].result.data_revision, 2);
  assert.equal(configUpdate.rows[0].result.rules.bases.T["1D"], 3);
  await assert.rejects(
    db.query(
      "select update_scoring_configuration($1,1,2,$2,$3)",
      [user, JSON.stringify(updatedRules), JSON.stringify(pointImpact)],
    ),
    /configuration changed/,
  );
  assert.deepEqual(
    (await db.query("select * from submissions order by id")).rows,
    beforePointConfigScores,
    "configuration edits must not rewrite score selections or their attribution",
  );
  const configAudit = await db.query<{
    action: string;
    prior: Record<string, any>;
    next: Record<string, any>;
  }>(
    "select action,prior,next from audit where action='scoring_configuration_update'",
  );
  assert.equal(configAudit.rows.length, 1);
  assert.equal(configAudit.rows[0].prior.revision, 1);
  assert.equal(configAudit.rows[0].prior.rules.bases.T["1D"], 0.1);
  assert.equal(configAudit.rows[0].next.revision, 2);
  assert.equal(configAudit.rows[0].next.rules.bases.T["1D"], 3);
  assert.deepEqual(configAudit.rows[0].next.affected_rules, ["base:T:1D"]);
  assert.equal(configAudit.rows[0].next.recalculation.performed, true);
  assert.equal(configAudit.rows[0].next.recalculation.mode, "derived_on_read");
  const avatarSchema = await db.query<{ avatar_path: string | null }>(
    "select avatar_path from profiles limit 1",
  );
  assert.equal(avatarSchema.rows[0].avatar_path, null);
  const avatarBucket = await db.query<{
    public: boolean;
    file_size_limit: number;
    allowed_mime_types: string[];
  }>("select public,file_size_limit,allowed_mime_types from storage.buckets where id='profile-avatars'");
  assert.equal(avatarBucket.rows[0].public, false);
  assert.equal(Number(avatarBucket.rows[0].file_size_limit), 2 * 1024 * 1024);
  assert.deepEqual(avatarBucket.rows[0].allowed_mime_types, ["image/jpeg", "image/png", "image/webp"]);
  const afterProfiles = (
    await db.query<{ is_admin: boolean; id: string; avatar_path: string | null; appearance_preferences: Record<string, string>; appearance_updated_at: string }>(
      "select * from profiles order by id",
    )
  ).rows;
  assert.deepEqual(
    afterProfiles.map(({ is_admin, avatar_path: _avatar, appearance_preferences: _appearance, appearance_updated_at: _appearanceAt, ...p }) => p),
    beforeProfiles,
  );
  assert.deepEqual(afterProfiles[0].appearance_preferences, {
    template: "control-room", scheme: "hidc-navy", font: "system-ui", mode: "light",
  });
  assert.ok(afterProfiles.every((p) => Number.isFinite(Date.parse(p.appearance_updated_at))));
  assert.equal(afterProfiles.find((p) => p.id === user)!.is_admin, true);
  assert.equal(afterProfiles.find((p) => p.id === admin)!.is_admin, true);
  assert.equal(afterProfiles.find((p) => p.id === other)!.is_admin, false);
  assert.deepEqual(
    (await db.query("select * from submissions order by id")).rows,
    beforeScores,
  );
  assert.deepEqual(
    (await db.query("select * from operations order by id")).rows,
    beforeOps,
  );
  assert.deepEqual(
    (await db.query("select * from audit where action <> 'scoring_configuration_update' order by id")).rows,
    beforeAudit,
  );
  await invoke(op, 0); // An acknowledged pre-upgrade operation still deduplicates.
  assert.deepEqual(
    (await db.query("select * from submissions order by id")).rows,
    beforeScores,
  );
  await invoke(crypto.randomUUID(), 2); // Pending Judge 1 work syncs after upgrade and lock.
  await db.query("select manage_competitor($1,'activate',$2,false)", [
    user,
    JSON.stringify({ id: comp }),
  ]);
  await db.query("select manage_competitor($1,'lock',$2,false)", [
    admin,
    JSON.stringify({ id: comp }),
  ]);
  for (let slot = 2; slot <= 5; slot++) {
    let judge = other;
    if (slot > 2) {
      judge = crypto.randomUUID();
      await db.query("insert into auth.users values($1)", [judge]);
      await db.query(
        "insert into profiles(id,name,username,role,slot) values($1,'Judge',$2,'judge',$3)",
        [judge, "judge" + slot, slot],
      );
    }
    await assert.rejects(
      db.query("select manage_competitor($1,'lock',$2,false)", [
        judge,
        JSON.stringify({ id: comp }),
      ]),
      /Organizer required/,
    );
  }
  await db.exec(
    migration("_variable_judge_groups.sql"),
  );
  await db.exec(
    migration("_allow_competitor_deletion.sql"),
  );
  await db.exec(
    migration("_restore_unrestricted_competitor_deletion.sql"),
  );
  const alternateJ1 = crypto.randomUUID();
  await db.query("insert into auth.users values($1)", [alternateJ1]);
  await db.query(
    "insert into profiles(id,name,username,role,slot) values($1,'Alternate Judge 1','alternate1','judge',1)",
    [alternateJ1],
  );
  const judgeIds = (
    await db.query<{ id: string; slot: number }>(
      "select id,slot from profiles where active and role='judge' order by slot,id",
    )
  ).rows;
  const judge3 = judgeIds.find((judge) => judge.slot === 3)!.id;
  const judge4 = judgeIds.find((judge) => judge.slot === 4)!.id;
  const judge5 = judgeIds.find((judge) => judge.slot === 5)!.id;
  const teamGroup = [
    { slot: 1, user_id: alternateJ1, scoring_type: "technical" },
    { slot: 2, user_id: other, scoring_type: "technical" },
    { slot: 3, user_id: judge3, scoring_type: "technical" },
    { slot: 4, user_id: judge4, scoring_type: "performance" },
    { slot: 5, user_id: judge5, scoring_type: "performance" },
  ];
  await db.query("select manage_judge_assignments($1,$2,$3)", [
    admin,
    "Team Division",
    JSON.stringify(teamGroup),
  ]);
  const teamCompetitor = crypto.randomUUID();
  await db.query(
    "insert into competitors(id,name,division,position) values($1,'Team test','Team Division',2)",
    [teamCompetitor],
  );
  await db.query("select manage_competitor($1,'activate',$2,false)", [
    admin,
    JSON.stringify({ id: teamCompetitor }),
  ]);
  const scorePayload = JSON.stringify({ finished: true });
  await assert.rejects(
    db.query("select apply_score($1,1,$2,$3,0,'finish',$4)", [
      user,
      crypto.randomUUID(),
      teamCompetitor,
      scorePayload,
    ]),
    /not assigned to this competitor division/,
  );
  await db.query("select apply_score($1,2,$2,$3,0,'finish',$4)", [
    other,
    crypto.randomUUID(),
    teamCompetitor,
    scorePayload,
  ]);
  const nextTeamCompetitor = crypto.randomUUID();
  await db.query(
    "insert into competitors(id,name,division,position) values($1,'Next team','Team Division',3)",
    [nextTeamCompetitor],
  );
  await assert.rejects(
    db.query("select apply_score($1,2,$2,$3,0,'finish',$4)", [
      other,
      crypto.randomUUID(),
      nextTeamCompetitor,
      scorePayload,
    ]),
    /Only the active competitor can be started/,
  );
  const extraTechnicalJudges: string[] = [];
  for (let index = 6; index <= 9; index++) {
    const id = crypto.randomUUID();
    extraTechnicalJudges.push(id);
    await db.query("insert into auth.users values($1)", [id]);
    await db.query(
      "insert into profiles(id,name,username,role,slot) values($1,$2,$3,'judge',1)",
      [id, `Extra Judge ${index}`, `extrajudge${index}`],
    );
  }
  const tenJudgeGroup = [
    ...[user, other, judge3, alternateJ1, ...extraTechnicalJudges].map((user_id, index) => ({ slot: index + 1, user_id, scoring_type: "technical" })),
    ...[judge4, judge5].map((user_id, index) => ({ slot: index + 9, user_id, scoring_type: "performance" })),
  ];
  await db.query("select manage_judge_assignments($1,$2,$3)", [
    admin,
    "Individual Juniors",
    JSON.stringify(tenJudgeGroup),
  ]);
  await assert.rejects(
    db.query("select manage_judge_assignments($1,$2,$3)", [
      admin,
      "Individual Newcomer",
      JSON.stringify([
        { slot: 1, user_id: user, scoring_type: "technical" },
        { slot: 2, user_id: other, scoring_type: "technical" },
      ]),
    ]),
    /at least one Technical judge and one Performance judge/,
  );
  await db.query("select manage_judge_assignments($1,$2,$3)", [
    admin,
    "Individual Newcomer",
    JSON.stringify([
      { slot: 1, user_id: user, scoring_type: "technical" },
      { slot: 2, user_id: judge4, scoring_type: "performance" },
    ]),
  ]);
  await db.query("update competitors set division='Individual Juniors' where id=$1", [nextTeamCompetitor]);
  await db.query("select manage_competitor($1,'lock',$2,false)", [
    admin,
    JSON.stringify({ id: teamCompetitor }),
  ]);
  await db.query("select manage_competitor($1,'activate',$2,false)", [
    admin,
    JSON.stringify({ id: nextTeamCompetitor }),
  ]);
  const variableReservations = await db.query<{ count: number; technical: number; performance: number }>(
    "select count(*)::int as count,count(*) filter (where scoring_type='technical')::int as technical,count(*) filter (where scoring_type='performance')::int as performance from submissions where competitor_id=$1",
    [nextTeamCompetitor],
  );
  assert.deepEqual(variableReservations.rows[0], { count: 10, technical: 8, performance: 2 });
  await assert.rejects(
    db.query("select apply_score($1,4,$2,$3,0,'put_event',$4)", [
      judge4,
      crypto.randomUUID(),
      nextTeamCompetitor,
      JSON.stringify({ id: crypto.randomUUID(), trick: "T 1D", level: 1, features: [], at: new Date().toISOString() }),
    ]),
    /Technical judge required/,
  );
  await db.query("select apply_score($1,4,$2,$3,0,'finish',$4)", [
    judge4,
    crypto.randomUUID(),
    nextTeamCompetitor,
    scorePayload,
  ]);
  const unscoredCompetitor = crypto.randomUUID();
  await db.query("insert into competitors(id,name,division,position,dq) values($1,'Delete me','Individual Juniors',4,true)", [unscoredCompetitor]);
  await assert.rejects(
    db.query("select delete_competitor($1,$2)", [other, unscoredCompetitor]),
    /Organizer required/,
  );
  assert.equal((await db.query("select id from competitors where id=$1", [unscoredCompetitor])).rows.length, 1);
  await db.query("select delete_competitor($1,$2)", [admin, unscoredCompetitor]);
  const deletedSubmissions = await db.query<{ count: number }>(
    "select count(*)::int as count from submissions where competitor_id=$1",
    [nextTeamCompetitor],
  );
  assert.equal(deletedSubmissions.rows[0].count, 10);
  await db.query("select delete_competitor($1,$2)", [admin, nextTeamCompetitor]);
  assert.equal((await db.query("select id from competitors where id=$1", [nextTeamCompetitor])).rows.length, 0);
  assert.equal((await db.query("select id from submissions where competitor_id=$1", [nextTeamCompetitor])).rows.length, 0);
  const deletionAudit = await db.query<{ prior: Record<string, unknown> }>(
    "select prior from audit where competitor_id=$1 and action='competitor_delete' order by id desc limit 1",
    [nextTeamCompetitor],
  );
  assert.equal(deletionAudit.rows[0].prior.deleted_submission_count, 10);
  assert.ok((await db.query("select id from audit where competitor_id=$1 and action='finish'", [nextTeamCompetitor])).rows.length > 0);
  assert.equal((await db.query("select id from competitors where id=$1", [unscoredCompetitor])).rows.length, 0);
  await db.exec("set role authenticated");
  await assert.rejects(
    db.query("select manage_competitor($1,'lock',$2,true)", [
      user,
      JSON.stringify({ id: comp }),
    ]),
    /permission denied/,
  );
  await assert.rejects(
    db.query("update profiles set is_admin=true where id=$1", [other]),
    /permission denied/,
  );
  await assert.rejects(
    db.query("select * from submissions"),
    /permission denied/,
  );
  await db.exec("reset role");
  await db.query("update profiles set active=false where id=$1", [user]);
  await assert.rejects(
    db.query("select manage_competitor($1,'lock',$2,false)", [
      user,
      JSON.stringify({ id: comp }),
    ]),
    /Organizer required/,
  );
  await assert.rejects(invoke(crypto.randomUUID(), 3), /no longer active/);

  // Migrate global account slots to roles; division assignments retain their own scoring group.
  await db.exec(migration("_role_model_and_account_lifecycle.sql"));
  await db.exec(migration("_execution_scoring_workflow.sql"));
  await db.exec(migration("_execution_e4_multiplier.sql"));
  await db.exec(migration("_lock_submitted_scores.sql"));
  const executionConfig = await db.query<{ revision: number; data_revision: number; rules: Record<string, any> }>(
    "select revision,data_revision,rules from scoring_configuration where config_id='global'",
  );
  assert.equal(executionConfig.rows[0].revision, 4);
  assert.deepEqual(executionConfig.rows[0].rules.executions, { E0: 1, "E-1": 0.9, "E-2": 0.8, "E-3": 0.7, "E-4": 0.6 });
  const executionRules = structuredClone(executionConfig.rows[0].rules);
  const missingExecution = structuredClone(executionRules);
  delete missingExecution.executions["E-4"];
  await assert.rejects(db.query(
    "select public.update_scoring_configuration($1,$2,$3,$4,$5) as result",
    [admin, executionConfig.rows[0].revision, executionConfig.rows[0].data_revision, JSON.stringify(missingExecution), JSON.stringify({ technicalEventValues: 0 })],
  ), /Invalid technical point configuration/);
  executionRules.executions["E-2"] = 0.5;
  const executionUpdate = await db.query<{ result: Record<string, any> }>(
    "select public.update_scoring_configuration($1,$2,$3,$4,$5) as result",
    [admin, executionConfig.rows[0].revision, executionConfig.rows[0].data_revision, JSON.stringify(executionRules), JSON.stringify({ technicalEventValues: 1 })],
  );
  assert.equal(executionUpdate.rows[0].result.revision, 5);
  assert.deepEqual(executionUpdate.rows[0].result.impact, { technicalEventValues: 1 });
  const executionAudit = await db.query<{ next: Record<string, any> }>(
    "select next from audit where action='scoring_configuration_update' and user_id=$1 order by id desc limit 1",
    [admin],
  );
  assert.deepEqual(executionAudit.rows[0].next.affected_rules, ["execution:E-2"]);
  assert.equal(executionAudit.rows[0].next.recalculation.performed, true);
  const e4Rules = structuredClone(executionUpdate.rows[0].result.rules);
  e4Rules.executions["E-4"] = 0.5;
  const e4Update = await db.query<{ result: Record<string, any> }>(
    "select public.update_scoring_configuration($1,$2,$3,$4,$5) as result",
    [admin, executionUpdate.rows[0].result.revision, executionConfig.rows[0].data_revision, JSON.stringify(e4Rules), JSON.stringify({ technicalEventValues: 1 })],
  );
  assert.equal(e4Update.rows[0].result.revision, 6);
  assert.equal(e4Update.rows[0].result.rules.executions["E-4"], 0.5);
  const e4Audit = await db.query<{ next: Record<string, any> }>(
    "select next from audit where action='scoring_configuration_update' and user_id=$1 order by id desc limit 1",
    [admin],
  );
  assert.deepEqual(e4Audit.rows[0].next.affected_rules, ["execution:E-4"]);
  const migratedRoles = await db.query<{ id: string; role: string }>(
    "select id,role from profiles where id=any($1::uuid[]) order by id",
    [[user, other, admin]],
  );
  assert.equal((await db.query("select column_name from information_schema.columns where table_name='profiles' and column_name='slot'")).rows.length, 0);
  assert.equal(migratedRoles.rows.find((row) => row.id === user)?.role, "organizer");
  assert.equal(migratedRoles.rows.find((row) => row.id === other)?.role, "technical_judge");
  assert.equal(migratedRoles.rows.find((row) => row.id === admin)?.role, "organizer");

  const addAccount = async (name: string, role: "technical_judge" | "performance_judge" | "organizer") => {
    const id = crypto.randomUUID();
    await db.query("insert into auth.users values($1)", [id]);
    await db.query("insert into profiles(id,name,username,role,is_admin) values($1,$2,$3,$4,$5)", [id, name, name.toLowerCase().replaceAll(" ", ""), role, role === "organizer"]);
    return id;
  };
  const technicalOne = await addAccount("Taylor Chen", "technical_judge");
  const technicalTwo = await addAccount("Morgan Lee", "technical_judge");
  const performanceOne = await addAccount("Riley Shah", "performance_judge");
  const scoringOrganizer = await addAccount("Event Organizer", "organizer");
  const unused = await addAccount("Unused Judge", "technical_judge");
  const assignments = [
    { slot: 1, user_id: technicalOne, scoring_type: "technical" },
    { slot: 2, user_id: technicalTwo, scoring_type: "technical" },
    { slot: 3, user_id: performanceOne, scoring_type: "performance" },
    { slot: 4, user_id: scoringOrganizer, scoring_type: "performance" },
  ];
  await assert.rejects(db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Individual Open", JSON.stringify([
    { slot: 1, user_id: technicalOne, scoring_type: "performance" },
    { slot: 2, user_id: performanceOne, scoring_type: "technical" },
  ])]), /role matches the scoring group/);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Individual Open", JSON.stringify(assignments)]);
  const teamAssignments = [
    { slot: 1, user_id: technicalTwo, scoring_type: "technical" },
    { slot: 2, user_id: performanceOne, scoring_type: "performance" },
  ];
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Team Division", JSON.stringify(teamAssignments)]);
  assert.deepEqual(
    (await db.query<{ user_id: string; scoring_type: string }>("select user_id,scoring_type from division_judges where division='Team Division' order by slot")).rows,
    teamAssignments.map(({ user_id, scoring_type }) => ({ user_id, scoring_type })),
  );
  const changedDivision = await db.query<{ next: Record<string, any> }>(
    "select next from audit where action='judge_assignments' and next->>'division'='Individual Open' order by id desc limit 1",
  );
  assert.ok(changedDivision.rows[0].next.saved_submissions_affected >= 0);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: comp })]);
  const savedEvent = JSON.stringify({ id: crypto.randomUUID(), trick: "T 1D", level: 1, features: [], execution: "E-2", at: new Date().toISOString() });
  await db.query("select apply_score($1,99,$2,$3,0,'put_event',$4)", [technicalOne, crypto.randomUUID(), comp, savedEvent]);
  const eventHistory = await db.query<{ events: Array<{ execution?: string }> }>(
    "select events from submissions where competitor_id=$1 and user_id=$2",
    [comp, technicalOne],
  );
  assert.equal(eventHistory.rows[0].events[0].execution, "E-2", "saved events retain their execution selection");
  await db.query("select apply_score($1,1,$2,$3,1,'finish',$4)", [technicalOne, crypto.randomUUID(), comp, scorePayload]);
  const submitted = await db.query<{ id: string; version: number; finished: boolean; submitted_at: string | null }>(
    "select id,version,finished,submitted_at from submissions where competitor_id=$1 and user_id=$2",
    [comp, technicalOne],
  );
  assert.deepEqual(
    { version: submitted.rows[0].version, finished: submitted.rows[0].finished, hasSubmittedAt: !!submitted.rows[0].submitted_at },
    { version: 2, finished: true, hasSubmittedAt: true },
  );
  await assert.rejects(
    db.query("select apply_score($1,1,$2,$3,$4,'put_event',$5)", [
      technicalOne, crypto.randomUUID(), comp, submitted.rows[0].version,
      JSON.stringify({ id: crypto.randomUUID(), trick: "T 2D", level: 1, features: [], at: new Date().toISOString() }),
    ]),
    /already submitted; ask the Organizer to reopen it/,
  );
  await assert.rejects(
    db.query("select apply_score($1,1,$2,$3,$4,'finish',$5)", [technicalOne, crypto.randomUUID(), comp, submitted.rows[0].version, JSON.stringify({ finished: false })]),
    /already submitted; ask the Organizer to reopen it/,
  );
  await db.query("select review_submission($1,$2,$3,false,false)", [admin, submitted.rows[0].id, submitted.rows[0].version]);
  const reopened = await db.query<{ finished: boolean; version: number }>("select finished,version from submissions where id=$1", [submitted.rows[0].id]);
  assert.deepEqual(reopened.rows[0], { finished: false, version: 3 }, "manager reopen restores editing and increments the version");
  await db.query("select apply_score($1,1,$2,$3,3,'put_event',$4)", [
    technicalOne, crypto.randomUUID(), comp,
    JSON.stringify({ id: crypto.randomUUID(), trick: "T 2D", level: 1, features: [], at: new Date().toISOString() }),
  ]);
  await assert.rejects(db.query("select apply_score($1,1,$2,$3,0,'put_event',$4)", [performanceOne, crypto.randomUUID(), comp, savedEvent]), /Technical Judge assignment required/);
  await assert.rejects(db.query("select apply_score($1,1,$2,$3,0,'performance',$4)", [technicalOne, crypto.randomUUID(), comp, JSON.stringify({ values: [4,4,4,4,4,4] })]), /Performance Judge assignment required/);
  await assert.rejects(db.query("select apply_score($1,1,$2,$3,0,'finish',$4)", [admin, crypto.randomUUID(), comp, scorePayload]), /not assigned to this competitor division/);
  await db.query("select apply_score($1,1,$2,$3,0,'finish',$4)", [scoringOrganizer, crypto.randomUUID(), comp, scorePayload]);

  // Role change removes only incompatible future assignments; the finished submission keeps its original type.
  await db.query("select apply_score($1,2,$2,$3,0,'finish',$4)", [technicalTwo, crypto.randomUUID(), comp, scorePayload]);
  await db.query("select change_judge_account_role($1,$2,'performance_judge')", [admin, technicalTwo]);
  const preserved = await db.query<{ scoring_type: string; finished: boolean }>("select scoring_type,finished from submissions where competitor_id=$1 and user_id=$2", [comp, technicalTwo]);
  assert.deepEqual(preserved.rows[0], { scoring_type: "technical", finished: true });
  assert.equal((await db.query("select 1 from division_judges where division='Individual Open' and user_id=$1", [technicalTwo])).rows.length, 0);

  const unusedResult = await db.query<{ remove_judge_account: Record<string, any> }>("select remove_judge_account($1,$2)", [admin, unused]);
  assert.equal(unusedResult.rows[0].remove_judge_account.hard_delete, true);
  await db.query("delete from auth.users where id=$1", [unused]);
  assert.equal((await db.query("select id from profiles where id=$1", [unused])).rows.length, 0);
  const archivedResult = await db.query<{ remove_judge_account: Record<string, any> }>("select remove_judge_account($1,$2)", [admin, scoringOrganizer]);
  assert.equal(archivedResult.rows[0].remove_judge_account.archived, true);
  assert.equal((await db.query("select id from submissions where competitor_id=$1 and user_id=$2", [comp, scoringOrganizer])).rows.length, 1);
  assert.equal((await db.query("select 1 from division_judges where user_id=$1", [scoringOrganizer])).rows.length, 0);
  await db.query("select reactivate_judge_account($1,$2)", [admin, scoringOrganizer]);
  assert.equal((await db.query<{ active: boolean; archived: boolean }>("select active,archived from profiles where id=$1", [scoringOrganizer])).rows[0].active, true);
  await db.query("select remove_judge_account($1,$2)", [admin, scoringOrganizer]);
  await assert.rejects(db.query("select remove_judge_account($1,$2)", [admin, admin]), /final active Organizer/);
  assert.ok((await db.query("select id from audit where action='account_role_change' and user_id=$1", [admin])).rows.length > 0);
  assert.ok((await db.query("select id from audit where action='account_archive' and user_id=$1", [admin])).rows.length > 0);
  assert.ok((await db.query("select id from audit where action='account_reactivate' and user_id=$1", [admin])).rows.length > 0);

  await db.exec(migration("_approved_audit_integrity_fixes.sql"));
  await db.exec(migration("_revoke_public_snapshot_trigger_exec.sql"));
  await db.exec(migration("point_visibility_and_roster_validation.sql"));
  await db.exec(migration("revoke_competitor_table_privileges.sql"));
  await db.exec(migration("restrict_public_api_grants.sql"));
  await db.exec(migration("active_live_signal_rls.sql"));
  // This is already live in production. Apply it in the test schema before the
  // forward migration so the test exercises the actual applied migration chain.
  await db.exec(migration("cascade_unlock_attempts_on_profile_delete.sql"));
  await db.exec(migration("track_competitor_score_operations_and_delete_division.sql"));
  await db.exec(migration("_patch_performance_scores_by_category.sql"));
  await db.exec(migration("20261001043822_division_centered_event_management.sql"));
  await db.exec(migration("_practice_mode.sql"));
  await db.exec(migration("_edit_division_rosters.sql"));
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from operations where competitor_id=$1", [comp])).rows[0].count > 0, true, "legacy score receipts are backfilled from unambiguous same-transaction audit records");
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('anon','public.delete_division(uuid,text,text)','execute') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('authenticated','public.delete_division(uuid,text,text)','execute') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('service_role','public.delete_division(uuid,text,text)','execute') as allowed")).rows[0].allowed, true);

  // The approved migration blocks direct roster enumeration and snapshots each
  // division's exact 2–10-judge roster before any competitor can be created.
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('authenticated','public.competitors','select') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('authenticated','public.competitor_judges','select') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('anon','public.snapshot_competitor_judges()','execute') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('authenticated','public.snapshot_competitor_judges()','execute') as allowed")).rows[0].allowed, false);
  for (const role of ["anon", "authenticated"]) {
    for (const privilege of ["select", "insert", "update", "delete", "truncate"]) {
      assert.equal(
        (await db.query<{ allowed: boolean }>(`select has_table_privilege('${role}','public.competitors','${privilege}') as allowed`)).rows[0].allowed,
        false,
        `${role} must not have ${privilege.toUpperCase()} privilege on competitors`,
      );
    }
  }
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('service_role','public.competitors','truncate') as allowed")).rows[0].allowed, true);
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('anon','public.divisions','truncate') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('authenticated','public.profiles','update') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('authenticated','public.live_signal','select') as allowed")).rows[0].allowed, true);
  assert.equal((await db.query<{ allowed: boolean }>("select has_table_privilege('anon','public.live_signal','select') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_schema_privilege('authenticated','private','usage') as allowed")).rows[0].allowed, true);
  assert.equal((await db.query<{ allowed: boolean }>("select has_schema_privilege('anon','private','usage') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('authenticated','private.hidc_active_user()','execute') as allowed")).rows[0].allowed, true);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('anon','private.hidc_active_user()','execute') as allowed")).rows[0].allowed, false);
  assert.match(
    (await db.query<{ qual: string }>("select qual from pg_policies where schemaname='public' and tablename='live_signal' and policyname='live_read'")).rows[0].qual,
    /private\.hidc_active_user/,
  );
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('anon','public.manage_competitor(uuid,text,jsonb,boolean)','execute') as allowed")).rows[0].allowed, false);
  assert.equal((await db.query<{ allowed: boolean }>("select has_function_privilege('service_role','public.manage_competitor(uuid,text,jsonb,boolean)','execute') as allowed")).rows[0].allowed, true);
  const expectedIndexes = [
    "competitors_division_position_idx",
    "division_judges_user_id_idx",
    "submissions_user_id_idx",
    "submissions_historical_user_id_idx",
    "operations_user_id_idx",
    "operations_historical_user_id_idx",
    "competitor_judges_user_id_idx",
    "scoring_configuration_updated_by_idx",
    "scoring_windows_competitor_id_idx",
    "scoring_window_tokens_competitor_id_idx",
    "scoring_window_tokens_user_id_idx",
  ];
  const actualIndexes = (await db.query<{ indexname: string }>(
    "select indexname from pg_indexes where schemaname='public'",
  )).rows.map(({ indexname }) => indexname);
  for (const index of expectedIndexes) assert.ok(actualIndexes.includes(index), `expected query/FK index ${index}`);
  await db.exec("update competitors set status='locked',archived=true where id='" + comp + "'; insert into divisions(name) values ('Audit Two'),('Audit Five'),('Audit Ten'),('Audit Invalid')");

  const technicalThree = await addAccount("Jordan Kim", "technical_judge");
  const technicalFour = await addAccount("Avery Park", "technical_judge");
  const technicalFive = await addAccount("Quinn Fox", "technical_judge");
  const technicalSix = await addAccount("Casey Yu", "technical_judge");
  const technicalSeven = await addAccount("Robin Wu", "technical_judge");
  const technicalEight = await addAccount("Jamie Li", "technical_judge");
  const technicalNine = await addAccount("Drew Bell", "technical_judge");
  const performanceTwo = await addAccount("Skyler Reed", "performance_judge");
  const technicalGroup = [technicalOne, technicalThree, technicalFour, technicalFive, technicalSix, technicalSeven, technicalEight, technicalNine];
  const makeAssignments = (techIds: string[], performanceIds: string[]) => [
    ...techIds.map((user_id, index) => ({ slot: index + 1, user_id, scoring_type: "technical" })),
    ...performanceIds.map((user_id, index) => ({ slot: techIds.length + index + 1, user_id, scoring_type: "performance" })),
  ];
  const assignmentsTwo = makeAssignments([technicalOne], [performanceOne]);
  const assignmentsFive = makeAssignments(technicalGroup.slice(0, 3), [technicalTwo, performanceOne]);
  const assignmentsTen = makeAssignments(technicalGroup, [performanceOne, performanceTwo]);
  const createDivision = (name: string, roster: unknown[]) =>
    db.query("select create_division_with_roster($1,$2,$3)", [admin, name, JSON.stringify(roster)]);
  await assert.rejects(createDivision("Audit Invalid Small", assignments.slice(0, 1)), /between two and ten judges/);
  await assert.rejects(createDivision("Audit Invalid Large", assignmentsTen.concat(assignmentsTwo)), /between two and ten judges/);
  await assert.rejects(createDivision("Audit Invalid Duplicate", [
    { slot: 1, user_id: technicalOne, scoring_type: "technical" },
    { slot: 1, user_id: performanceOne, scoring_type: "performance" },
  ]), /different judge and judge number/);
  await assert.rejects(createDivision("Audit Invalid Technical Only", [
    { slot: 1, user_id: technicalOne, scoring_type: "technical" },
    { slot: 2, user_id: technicalTwo, scoring_type: "technical" },
  ]), /at least one Technical Judge and one Performance Judge/);
  await assert.rejects(createDivision("Audit Invalid Performance Only", [
    { slot: 1, user_id: performanceOne, scoring_type: "performance" },
    { slot: 2, user_id: performanceTwo, scoring_type: "performance" },
  ]), /at least one Technical Judge and one Performance Judge/);
  await assert.rejects(createDivision("Audit Invalid Role", [
    { slot: 1, user_id: technicalOne, scoring_type: "performance" },
    { slot: 2, user_id: performanceOne, scoring_type: "technical" },
  ]), /role matches the scoring group/);
  await createDivision("Audit Atomic Division", assignmentsFive);
  await assert.rejects(createDivision("audit atomic division", assignmentsFive), /already exists/);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from division_judges where division='Audit Atomic Division'", [])).rows[0].count, 5);
  const atomicFirst = crypto.randomUUID();
  const atomicSecond = crypto.randomUUID();
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: atomicFirst, name: "Atomic First", division: "Audit Atomic Division", position: 1, status: "upcoming", dq: false, archived: false })]);
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: atomicSecond, name: "Atomic Second", division: "Audit Atomic Division", position: 2, status: "upcoming", dq: false, archived: false })]);
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: atomicSecond, name: "Atomic Second", division: "Audit Atomic Division", position: 1, status: "upcoming", dq: false, archived: false })]);
  assert.deepEqual((await db.query<{ id: string; position: number }>("select id,position from competitors where division='Audit Atomic Division' order by position", [])).rows, [
    { id: atomicSecond, position: 1 }, { id: atomicFirst, position: 2 },
  ], "manual ordering is independently scoped to the selected division");
  const replacementRoster = makeAssignments([technicalThree], [performanceTwo]);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Atomic Division", JSON.stringify(replacementRoster)]);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and expected", [atomicFirst])).rows[0].count, 2);
  assert.deepEqual((await db.query<{ user_id: string }>("select user_id from competitor_judges where competitor_id=$1 order by roster_order", [atomicFirst])).rows.map(row => row.user_id), [technicalThree, performanceTwo]);
  await assert.rejects(db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: atomicFirst })]), /division order/);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: atomicSecond })]);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: atomicFirst })]);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Atomic Division", JSON.stringify(assignmentsFive)]);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and expected", [atomicFirst])).rows[0].count, 2, "started competitor retains original roster");
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and expected", [atomicSecond])).rows[0].count, 2, "locked competitor retains original roster");
  assert.equal((await db.query<{ status: string }>("select status from competitors where id=$1", [atomicFirst])).rows[0].status, "active", "the next manually activated competitor is within its own division order");
  const selectedProfiles = await db.query<{ id: string; role: string; active: boolean; archived: boolean }>(
    "select id,role,active,archived from profiles where id=any($1::uuid[])",
    [[...technicalGroup, technicalTwo, performanceOne, performanceTwo]],
  );
  assert.equal(selectedProfiles.rows.length, 11);
  assert.ok(selectedProfiles.rows.every((profile) => profile.active && !profile.archived), JSON.stringify(selectedProfiles.rows));
  await assert.rejects(
    db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Invalid", JSON.stringify(makeAssignments([technicalOne, technicalTwo], []))]),
    /at least one Technical Judge and one Performance Judge/,
  );
  await assert.rejects(
    db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Invalid", JSON.stringify([
      { slot: 1, user_id: technicalOne, scoring_type: "technical" },
      { slot: 2, user_id: technicalOne, scoring_type: "technical" },
    ])]),
    /Choose a different judge/,
  );
  for (const [division, assignments] of [["Audit Two", assignmentsTwo], ["Audit Five", assignmentsFive], ["Audit Ten", assignmentsTen]] as const) {
    try {
      await db.query("select manage_judge_assignments($1,$2,$3)", [admin, division, JSON.stringify(assignments)]);
    } catch (error) {
      throw new Error(`${division} assignment setup failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await assert.rejects(
    db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ name: "Blocked Before Roster", division: "Audit Invalid", position: 1, status: "upcoming", dq: false, archived: false })]),
    /Finalize a valid 2–10 judge division roster/,
    "competitors cannot be added before their division roster is finalized",
  );

  const twoCompetitor = crypto.randomUUID();
  const fiveCompetitor = crypto.randomUUID();
  const tenCompetitor = crypto.randomUUID();
  for (const [id, name, division, position] of [
    [twoCompetitor, "Two Judge Test", "Audit Two", 1],
    [fiveCompetitor, "Five Judge Test", "Audit Five", 2],
    [tenCompetitor, "Ten Judge Test", "Audit Ten", 3],
  ]) {
    await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id, name, division, position, status: "upcoming", dq: false, archived: false })]);
  }
  for (const [id, expected] of [[twoCompetitor, 2], [fiveCompetitor, 5], [tenCompetitor, 10]] as const) {
    assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and expected", [id])).rows[0].count, expected);
  }
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Five", JSON.stringify(assignmentsTwo)]);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and expected", [fiveCompetitor])).rows[0].count, 2);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, "Audit Five", JSON.stringify(assignmentsFive)]);

  await db.query("update competitor_judges set expected=false where competitor_id=$1 and scoring_type='performance'", [twoCompetitor]);
  await assert.rejects(
    db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: twoCompetitor })]),
    /invalid finalized judge roster.*2–10.*Technical and Performance/i,
    "activation rejects a frozen roster missing a scoring group",
  );
  await db.query("update competitor_judges set expected=true where competitor_id=$1 and scoring_type='performance'", [twoCompetitor]);

  const issueWindow = async (competitorId: string, judgeId: string) => {
    const result = await db.query<{ window: { competitor_id: string; revision: string; token: string; opened_at: string } }>(
      "select issue_scoring_window($1,$2) as window", [judgeId, competitorId],
    );
    return result.rows[0].window;
  };
  const applyWindowed = async (judgeId: string, competitorId: string, scoringWindow: { revision: string; token: string; opened_at: string }, version: number, kind: string, payload: Record<string, unknown>, operationId = crypto.randomUUID()) => {
    try {
      return await db.query("select apply_score($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        judgeId, 1, operationId, competitorId, version, kind, JSON.stringify(payload),
        scoringWindow.revision, scoringWindow.token,
      ]);
    } catch (error) {
      throw new Error(`${kind} for ${competitorId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  assert.equal(await issueWindow(twoCompetitor, technicalOne), null, "future competitors do not receive a scoring window");
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: twoCompetitor })]);
  const twoTechnicalWindow = await issueWindow(twoCompetitor, technicalOne);
  const twoPerformanceWindow = await issueWindow(twoCompetitor, performanceOne);
  assert.ok(twoTechnicalWindow?.token && twoPerformanceWindow?.token);
  const tokenIssuedAt = (await db.query<{ issued_at: Date }>(
    "select issued_at from scoring_window_tokens where revision=$1 and user_id=$2",
    [twoTechnicalWindow.revision, technicalOne],
  )).rows[0].issued_at.toISOString();
  assert.deepEqual(await issueWindow(twoCompetitor, technicalOne), twoTechnicalWindow, "polling reuses one stable judge/window token");
  assert.equal((await db.query<{ issued_at: Date }>(
    "select issued_at from scoring_window_tokens where revision=$1 and user_id=$2",
    [twoTechnicalWindow.revision, technicalOne],
  )).rows[0].issued_at.toISOString(), tokenIssuedAt, "state polling does not rewrite existing authorization rows");
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from scoring_window_tokens where revision=$1 and user_id=$2", [twoTechnicalWindow.revision, technicalOne])).rows[0].count, 1);
  await assert.rejects(
    applyWindowed(performanceOne, twoCompetitor, twoTechnicalWindow, 0, "finish", { finished: true }),
    /authorization is missing or invalid/,
  );
  const trickEvent = { id: crypto.randomUUID(), trick: "T 1D", level: 1, features: [], execution: "E-2", at: "2000-01-01T00:00:00.000Z" };
  await applyWindowed(technicalOne, twoCompetitor, twoTechnicalWindow, 0, "put_event", trickEvent);
  const serverStampedEvent = (await db.query<{ events: { at: string }[] }>(
    "select events from submissions where competitor_id=$1 and historical_user_id=$2", [twoCompetitor, technicalOne],
  )).rows[0].events[0];
  assert.notEqual(serverStampedEvent.at, trickEvent.at, "client event timestamps do not control official sequence time");
  // Simulate an existing score whose numeric vector is hidden from the judge.
  await db.query("update submissions set performance='[5,4,3,2,1,0]'::jsonb where competitor_id=$1 and historical_user_id=$2", [twoCompetitor, performanceOne]);
  const duplicateSafePatchId = crypto.randomUUID();
  await applyWindowed(performanceOne, twoCompetitor, twoPerformanceWindow, 0, "performance", { patches: [{ index: 2, value: 4.5 }] }, duplicateSafePatchId);
  const duplicatePatchResult = await applyWindowed(performanceOne, twoCompetitor, twoPerformanceWindow, 0, "performance", { patches: [{ index: 2, value: 4.5 }] }, duplicateSafePatchId);
  const duplicateResponse = (duplicatePatchResult.rows[0] as Record<string, unknown>).apply_score as { duplicate: boolean };
  assert.equal(duplicateResponse.duplicate, true, "retries with the same operation ID are deduplicated");
  assert.equal((await db.query<{ version: number; performance: number[] }>("select version,performance from submissions where competitor_id=$1 and historical_user_id=$2", [twoCompetitor, performanceOne])).rows[0].version, 1);
  assert.deepEqual((await db.query<{ performance: number[] }>("select performance from submissions where competitor_id=$1 and historical_user_id=$2", [twoCompetitor, performanceOne])).rows[0].performance, [5, 4, 4.5, 2, 1, 0], "a hidden category patch retains all untouched persisted categories");
  const remainingPatches = [
    { index: 2, value: 4 },
    { index: 0, value: 4 },
    { index: 1, value: 4 },
    { index: 3, value: 4 },
    { index: 4, value: 4 },
    { index: 5, value: 4 },
  ];
  for (const [offset, patch] of remainingPatches.entries()) {
    await applyWindowed(performanceOne, twoCompetitor, twoPerformanceWindow, offset + 1, "performance", { patches: [patch] });
  }
  const sixCategoryResult = await db.query<{ version: number; performance: number[] }>("select version,performance from submissions where competitor_id=$1 and historical_user_id=$2", [twoCompetitor, performanceOne]);
  assert.deepEqual(sixCategoryResult.rows[0], { version: 7, performance: [4, 4, 4, 4, 4, 4] }, "six individual edits preserve the six-category vector");
  await assert.rejects(
    applyWindowed(performanceOne, twoCompetitor, twoPerformanceWindow, 7, "performance", { patches: [{ index: 6, value: 2 }] }),
    /indexes 0–5/,
    "malformed patches are rejected without a score write",
  );
  await applyWindowed(technicalOne, twoCompetitor, twoTechnicalWindow, 1, "finish", { finished: true });
  await applyWindowed(performanceOne, twoCompetitor, twoPerformanceWindow, 7, "finish", { finished: true });

  const activeSignalBefore = (await db.query<{ changed_at: string }>("select changed_at from live_signal where id=true")).rows[0].changed_at;
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: fiveCompetitor })]);
  assert.equal(await issueWindow(fiveCompetitor, unused), null, "activation issues scoring windows only to judges in that competitor's division roster");
  const fiveTechnicalWindow = await issueWindow(fiveCompetitor, technicalThree);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from submissions where competitor_id=$1", [fiveCompetitor])).rows[0].count, 5);
  const delayedEvent = { id: crypto.randomUUID(), trick: "R 1D", level: 1, features: [], execution: "E0", at: fiveTechnicalWindow.opened_at };
  await applyWindowed(technicalThree, fiveCompetitor, fiveTechnicalWindow, 0, "put_event", delayedEvent);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: tenCompetitor })]);
  await assert.rejects(
    applyWindowed(technicalThree, fiveCompetitor, fiveTechnicalWindow, 1, "put_event", { ...delayedEvent, id: crypto.randomUUID(), at: fiveTechnicalWindow.opened_at }),
    /Scoring window closed.*remains saved on this device/i,
    "a forged timestamp from inside the old window cannot authorize an operation after lock",
  );
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from submissions where competitor_id=$1", [tenCompetitor])).rows[0].count, 10);
  const tenTechnicalWindow = await issueWindow(tenCompetitor, technicalEight);
  const tenPerformanceWindow = await issueWindow(tenCompetitor, performanceTwo);
  await applyWindowed(technicalEight, tenCompetitor, tenTechnicalWindow, 0, "put_event", { ...delayedEvent, id: crypto.randomUUID(), at: tenTechnicalWindow.opened_at });
  await applyWindowed(performanceTwo, tenCompetitor, tenPerformanceWindow, 0, "performance", { patches: Array.from({ length: 6 }, (_, index) => ({ index, value: 3 })) });
  await applyWindowed(technicalEight, tenCompetitor, tenTechnicalWindow, 1, "finish", { finished: true });
  await applyWindowed(performanceTwo, tenCompetitor, tenPerformanceWindow, 1, "finish", { finished: true });
  const activeSignalAfter = (await db.query<{ changed_at: string }>("select changed_at from live_signal where id=true")).rows[0].changed_at;
  assert.notEqual(activeSignalAfter, activeSignalBefore, "floor movement emits a content-free refresh signal");

  const getAuditRanking = async (competitorId: string) => {
    const competitorRows = (await db.query("select * from competitors where id=$1", [competitorId])).rows;
    const submissionRows = (await db.query("select * from submissions where competitor_id=$1", [competitorId])).rows;
    const rosterRows = (await db.query("select * from competitor_judges where competitor_id=$1", [competitorId])).rows;
    const config = (await db.query<{ rules: ScoringRules }>("select rules from scoring_configuration where config_id='global'")).rows[0].rules;
    return rankGlobal(
      competitorRows as unknown as Competitor[],
      submissionRows as unknown as Submission[],
      config,
      undefined,
      rosterRows as unknown as NonNullable<Snapshot["judgeRoster"]>,
    )[0];
  };
  const beforeDeletionRank = await getAuditRanking(twoCompetitor);
  assert.equal(beforeDeletionRank.complete, true);
  assert.equal(beforeDeletionRank.raw, 1.5, "historical trick score uses the edited base value and execution multiplier");
  assert.equal(beforeDeletionRank.average, 24);
  assert.equal(beforeDeletionRank.final, 94);

  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: twoCompetitor })]);
  assert.equal((await db.query<{ status: string }>("select status from competitors where id=$1", [twoCompetitor])).rows[0].status, "active", "organizer can globally reopen an earlier competitor");
  assert.equal((await db.query("select id from competitors where status='active' and not archived")).rows.length, 1, "reopen changes the single active floor target");
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from submissions where competitor_id=$1 and not finished and user_id is not null", [twoCompetitor])).rows[0].count, 2, "reopening unlocks both active assigned judges");
  const reopenedTechWindow = await issueWindow(twoCompetitor, technicalOne);
  const reopenedPerfWindow = await issueWindow(twoCompetitor, performanceOne);
  await assert.rejects(
    applyWindowed(technicalOne, twoCompetitor, twoTechnicalWindow, 2, "put_event", trickEvent),
    /Scoring window closed.*remains saved on this device/i,
    "a previously issued window token stays invalid after an Organizer reopens the competitor",
  );
  await applyWindowed(technicalOne, twoCompetitor, reopenedTechWindow, 3, "put_event", trickEvent);
  await applyWindowed(technicalOne, twoCompetitor, reopenedTechWindow, 4, "finish", { finished: true });
  await applyWindowed(performanceOne, twoCompetitor, reopenedPerfWindow, 9, "finish", { finished: true });
  const beforeAccountDeletion = await getAuditRanking(twoCompetitor);
  assert.deepEqual(
    { complete: beforeAccountDeletion.complete, raw: beforeAccountDeletion.raw, average: beforeAccountDeletion.average, final: beforeAccountDeletion.final, rank: beforeAccountDeletion.rank },
    { complete: beforeDeletionRank.complete, raw: beforeDeletionRank.raw, average: beforeDeletionRank.average, final: beforeDeletionRank.final, rank: beforeDeletionRank.rank },
    "reopen/re-submit preserves the values when no score content changed",
  );

  for (const deletedJudge of [technicalOne, performanceOne]) {
    await db.query("select prepare_judge_deletion($1,$2)", [admin, deletedJudge]);
    await db.query("delete from auth.users where id=$1", [deletedJudge]);
    assert.equal((await db.query("select id from profiles where id=$1", [deletedJudge])).rows.length, 0);
    assert.equal((await db.query("select id from auth.users where id=$1", [deletedJudge])).rows.length, 0);
    assert.equal((await db.query("select 1 from division_judges where user_id=$1", [deletedJudge])).rows.length, 0);
  }
  const deletedJudgeSubmissions = await db.query<{ user_id: string | null; historical_user_id: string; judge_name_snapshot: string; finished: boolean; events: unknown[]; performance: number[] }>(
    "select user_id,historical_user_id,judge_name_snapshot,finished,events,performance from submissions where competitor_id=$1 order by slot", [twoCompetitor],
  );
  assert.deepEqual(deletedJudgeSubmissions.rows.map((row) => ({ user_id: row.user_id, id: row.historical_user_id, name: row.judge_name_snapshot, finished: row.finished })), [
    { user_id: null, id: technicalOne, name: "Taylor Chen", finished: true },
    { user_id: null, id: performanceOne, name: "Riley Shah", finished: true },
  ]);
  assert.equal(deletedJudgeSubmissions.rows[0].events.length, 1, "technical event history survives permanent account deletion");
  assert.deepEqual(deletedJudgeSubmissions.rows[1].performance, [4, 4, 4, 4, 4, 4], "performance history survives permanent account deletion");
  const afterDeletionRank = await getAuditRanking(twoCompetitor);
  assert.deepEqual(
    { complete: afterDeletionRank.complete, raw: afterDeletionRank.raw, average: afterDeletionRank.average, final: afterDeletionRank.final, rank: afterDeletionRank.rank },
    { complete: beforeAccountDeletion.complete, raw: beforeAccountDeletion.raw, average: beforeAccountDeletion.average, final: beforeAccountDeletion.final, rank: beforeAccountDeletion.rank },
    "deleting accounts preserves completed ranking results",
  );
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from competitor_judges where competitor_id=$1 and user_id=any($2::uuid[]) and not expected", [fiveCompetitor, [technicalOne, performanceOne]])).rows[0].count, 2, "unsubmitted deleted judges no longer count toward future completion");
  assert.ok((await db.query<{ count: number }>("select count(*)::int as count from audit where action='account_permanently_deleted' and prior is null and next='{}'::jsonb")).rows[0].count >= 2, "account deletion writes only non-identifying audit entries");

  // Reproduce the live judge2 deletion failure: the temporary Admin-unlock
  // counter must cascade away, while auth/profile cleanup stays transactional.
  const judge2Fixture = await addAccount("judge2", "technical_judge");
  await db.query("insert into unlock_attempts(user_id,attempts,expires) values($1,3,now()+interval '15 minutes')", [judge2Fixture]);
  await db.query("select prepare_judge_deletion($1,$2)", [admin, judge2Fixture]);
  await db.query("delete from auth.users where id=$1", [judge2Fixture]);
  assert.equal((await db.query("select id from profiles where id=$1", [judge2Fixture])).rows.length, 0);
  assert.equal((await db.query("select id from auth.users where id=$1", [judge2Fixture])).rows.length, 0);
  assert.equal((await db.query("select user_id from unlock_attempts where user_id=$1", [judge2Fixture])).rows.length, 0, "unlock attempt is removed with the deleted profile");

  const deletionDivision = "Disposable Division";
  const preservedDivision = "Preserved Division";
  await db.exec(`insert into divisions(name) values ('${deletionDivision}'),('${preservedDivision}')`);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, deletionDivision, JSON.stringify(makeAssignments([technicalThree], [performanceTwo]))]);
  await db.query("select manage_judge_assignments($1,$2,$3)", [admin, preservedDivision, JSON.stringify(makeAssignments([technicalFour], [performanceTwo]))]);
  const disposableCompetitor = crypto.randomUUID();
  const preservedCompetitor = crypto.randomUUID();
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: disposableCompetitor, name: "Disposable Competitor", division: deletionDivision, position: 100, status: "upcoming", dq: false, archived: false })]);
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: preservedCompetitor, name: "Preserved Competitor", division: preservedDivision, position: 101, status: "upcoming", dq: false, archived: false })]);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: disposableCompetitor })]);
  const disposableTechWindow = await issueWindow(disposableCompetitor, technicalThree);
  const disposablePerfWindow = await issueWindow(disposableCompetitor, performanceTwo);
  assert.ok(disposableTechWindow?.token && disposablePerfWindow?.token);
  await applyWindowed(technicalThree, disposableCompetitor, disposableTechWindow, 0, "put_event", {
    id: crypto.randomUUID(), trick: "T 1D", level: 1, features: [], execution: "E0", at: disposableTechWindow.opened_at,
  });
  await applyWindowed(technicalThree, disposableCompetitor, disposableTechWindow, 1, "finish", { finished: true });
  const linkedOperation = (await db.query<{ competitor_id: string }>(
    "select competitor_id from operations where historical_user_id=$1 and competitor_id=$2 order by created_at desc limit 1",
    [technicalThree, disposableCompetitor],
  )).rows[0];
  assert.equal(linkedOperation.competitor_id, disposableCompetitor, "new score-operation receipts are attributable to the competitor");

  await db.query("insert into operations(id,user_id,historical_user_id,competitor_id) values($1,$2,$2,$3)", [crypto.randomUUID(), technicalThree, tenCompetitor]);
  const beforePreservedData = {
    competitor: (await db.query("select * from competitors where id=$1", [tenCompetitor])).rows,
    submissions: (await db.query("select * from submissions where competitor_id=$1 order by slot", [tenCompetitor])).rows,
    roster: (await db.query("select * from competitor_judges where competitor_id=$1 order by roster_order", [tenCompetitor])).rows,
    operations: (await db.query("select * from operations where competitor_id=$1", [tenCompetitor])).rows,
  };
  await assert.rejects(
    db.query("select delete_division($1,$2,$3)", [admin, deletionDivision, "wrong confirmation"]),
    /Type the exact division name or DELETE DIVISION/,
    "invalid confirmation makes no changes",
  );
  assert.equal((await db.query("select name from divisions where name=$1", [deletionDivision])).rows.length, 1);
  const deletedDivision = await db.query<{ result: Record<string, any> }>(
    "select delete_division($1,$2,$3) as result", [admin, deletionDivision, deletionDivision],
  );
  assert.deepEqual(deletedDivision.rows[0].result, {
    division: deletionDivision,
    competitors: 1,
    submissions: 2,
    submitted_scores: 1,
    activeCompetitorCleared: true,
  });
  for (const table of ["competitors", "submissions", "competitor_judges", "scoring_windows", "scoring_window_tokens", "operations"]) {
    const row = await db.query(`select 1 from ${table} where ${table === "competitors" ? "id" : "competitor_id"}=$1 limit 1`, [disposableCompetitor]);
    assert.equal(row.rows.length, 0, `${table} for the deleted division is removed`);
  }
  assert.equal((await db.query("select 1 from divisions where name=$1", [deletionDivision])).rows.length, 0);
  assert.equal((await db.query("select 1 from profiles where id=any($1::uuid[])", [[technicalThree, performanceTwo]])).rows.length, 2, "judge accounts are not removed with a division");
  assert.equal((await db.query("select 1 from competitors where id=$1 and division=$2", [preservedCompetitor, preservedDivision])).rows.length, 1, "another division's competitor remains intact");
  assert.equal((await db.query("select 1 from division_judges where division=$1", [preservedDivision])).rows.length, 2, "another division's judge assignments remain intact");
  assert.deepEqual({
    competitor: (await db.query("select * from competitors where id=$1", [tenCompetitor])).rows,
    submissions: (await db.query("select * from submissions where competitor_id=$1 order by slot", [tenCompetitor])).rows,
    roster: (await db.query("select * from competitor_judges where competitor_id=$1 order by roster_order", [tenCompetitor])).rows,
    operations: (await db.query("select * from operations where competitor_id=$1", [tenCompetitor])).rows,
  }, beforePreservedData, "unrelated division data and score operations remain unchanged");
  assert.equal((await db.query("select 1 from audit where action='division_permanently_deleted' and user_id=$1 and prior->>'division'=$2 and prior->>'competitors'='1' and next->>'deleted'='true'", [admin, deletionDivision])).rows.length, 1, "division deletion has a concise audit record without score details");
  await assert.rejects(db.query("select delete_division($1,$2,$3)", [technicalThree, preservedDivision, "DELETE DIVISION"]), /Organizer access required/);

  const emptyDivision = "Empty Disposable Division";
  await db.query("insert into divisions(name) values ($1)", [emptyDivision]);
  const signalBeforeEmptyDelete = (await db.query<{ changed_at: string }>("select changed_at from live_signal where id")).rows[0].changed_at;
  const emptyDelete = await db.query<{ result: Record<string, any> }>(
    "select delete_division($1,$2,$3) as result", [admin, emptyDivision, "DELETE DIVISION"],
  );
  assert.deepEqual(emptyDelete.rows[0].result, {
    division: emptyDivision,
    competitors: 0,
    submissions: 0,
    submitted_scores: 0,
    activeCompetitorCleared: false,
  });
  const signalAfterEmptyDelete = (await db.query<{ changed_at: string }>("select changed_at from live_signal where id")).rows[0].changed_at;
  assert.notEqual(signalAfterEmptyDelete, signalBeforeEmptyDelete, "empty-division deletion still signals connected clients to refresh");
  assert.equal((await db.query("select 1 from divisions where name=$1", [emptyDivision])).rows.length, 0);
  assert.equal((await db.query("select 1 from divisions where name=$1", [preservedDivision])).rows.length, 1);

  // Practice uses an independent receipt and submission table, even when the
  // official competitor has never been activated.
  const officialBeforePractice = (await db.query("select * from submissions where competitor_id=$1 order by slot", [preservedCompetitor])).rows;
  const practiceRevision = crypto.randomUUID();
  await db.query("update competition_mode set practice=true,revision=$1", [practiceRevision]);
  const practiceOp = (user: string, id: string, version: number, kind: string, payload: object) =>
    db.query("select apply_practice_score($1,$2,$3,$4,$5,$6,$7)", [user,id,preservedCompetitor,version,kind,JSON.stringify(payload),practiceRevision]);
  const event = { id: crypto.randomUUID(), trick: "T 1D", level: 1.5, features: [], execution: "E0", at: new Date().toISOString() };
  const practiceReceipt = crypto.randomUUID();
  await practiceOp(technicalFour, practiceReceipt, 0, "put_event", event);
  await practiceOp(technicalFour, practiceReceipt, 0, "put_event", event);
  await practiceOp(technicalFour, crypto.randomUUID(), 1, "finish", { finished: true });
  await practiceOp(technicalFour, crypto.randomUUID(), 2, "put_event", { ...event, level: 2 });
  await practiceOp(technicalFour, crypto.randomUUID(), 3, "finish", { finished: true });
  await practiceOp(performanceTwo, crypto.randomUUID(), 0, "performance", { patches: [{ index: 2, value: 4.5 }] });
  await practiceOp(performanceTwo, crypto.randomUUID(), 1, "finish", { finished: true });
  await assert.rejects(practiceOp(technicalThree, crypto.randomUUID(), 0, "put_event", event), /Practice assignment required/);
  await assert.rejects(practiceOp(performanceTwo, crypto.randomUUID(), 2, "put_event", event), /Practice scoring role mismatch/);
  const practiceRows = (await db.query<any>("select * from practice_submissions where competitor_id=$1 order by slot", [preservedCompetitor])).rows;
  assert.equal(practiceRows.length, 2);
  assert.equal(practiceRows[0].events.length, 1);
  assert.equal(practiceRows[0].events[0].level, 2);
  assert.equal(practiceRows[1].performance[2], 4.5);
  assert.ok(practiceRows.every(row => row.finished));
  await assert.rejects(db.query("select apply_score($1,1,$2,$3,0,'finish',$4,$5,$6)", [technicalFour,crypto.randomUUID(),preservedCompetitor,JSON.stringify({finished:true}),practiceRevision,practiceRevision]), /Official scoring is paused/);
  await db.query("update competition_mode set practice=false,revision=$1", [crypto.randomUUID()]);
  await assert.rejects(practiceOp(technicalFour, crypto.randomUUID(), 4, "finish", { finished: true }), /Practice session changed/);
  assert.deepEqual((await db.query("select * from practice_submissions where competitor_id=$1 order by slot", [preservedCompetitor])).rows, practiceRows);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [preservedCompetitor])).rows, officialBeforePractice);
  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from practice_submissions"), /permission denied/);
  await assert.rejects(db.query("select * from practice_feedback"), /permission denied/);
  await db.exec("reset role");
  await db.query("delete from practice_submissions where id=$1", [practiceRows[0].id]);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [preservedCompetitor])).rows, officialBeforePractice);

  await db.exec("set role authenticated");
  await assert.rejects(db.query("select * from competitors"), /permission denied/);
  await assert.rejects(db.query("select * from competitor_judges"), /permission denied/);
  await assert.rejects(db.query("select delete_division($1,$2,$3)", [admin, "Preserved Division", "DELETE DIVISION"]), /permission denied/);
  await db.exec("reset role");
  // Apply the forward migration to the fully populated legacy schema.
  await db.exec(migration("_judge_score_normalization.sql"));
  const normalizedDivision = "Explicit Team Test";
  const normalizedCompetitor = crypto.randomUUID();
  const normalizedRoster = makeAssignments([technicalFour], [performanceTwo]);
  await db.query("select create_division_with_roster($1,$2,$3,$4)", [admin, normalizedDivision, JSON.stringify(normalizedRoster), "team"]);
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: normalizedCompetitor, name: "Team Test", division: normalizedDivision, position: 1, status: "upcoming", dq: false, archived: false })]);
  assert.equal((await db.query<{ scoring_format: string }>("select scoring_format from competitors where id=$1", [normalizedCompetitor])).rows[0].scoring_format, "team");
  await assert.rejects(db.query("update divisions set scoring_format='solo' where name=$1", [normalizedDivision]), /frozen/);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: normalizedCompetitor })]);
  const teamWindow = await issueWindow(normalizedCompetitor, technicalFour);
  const performanceWindow = await issueWindow(normalizedCompetitor, performanceTwo);
  const teamScore = { difficulty: 80, maximum: 100, execution: "E-4", deductions: ["Tangle"], notes: "Team test" };
  await assert.rejects(applyWindowed(technicalFour, normalizedCompetitor, teamWindow, 0, "finish", { finished: true }), /Save a Team Technical score/);
  await assert.rejects(applyWindowed(technicalFour, normalizedCompetitor, teamWindow, 0, "team_score", { ...teamScore, maximum: 0 }), /Invalid Team Technical score or maximum/);
  await applyWindowed(technicalFour, normalizedCompetitor, teamWindow, 0, "team_score", teamScore);
  await applyWindowed(technicalFour, normalizedCompetitor, teamWindow, 1, "finish", { finished: true });
  await applyWindowed(performanceTwo, normalizedCompetitor, performanceWindow, 0, "performance", { patches: [{ index: 0, value: 4.5 }] });
  await applyWindowed(performanceTwo, normalizedCompetitor, performanceWindow, 1, "finish", { finished: true });
  const officialTeam = (await db.query<Submission>("select * from submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows;
  assert.deepEqual(officialTeam[0].team_score, teamScore);
  assert.equal(Number(officialTeam[0].score_maximum), 100);
  assert.equal(Number(officialTeam[1].score_maximum), 30);
  const teamPracticeRevision = crypto.randomUUID();
  await db.query("update competition_mode set practice=true,revision=$1", [teamPracticeRevision]);
  const teamPractice = (user: string, version: number, kind: string, payload: object) =>
    db.query("select apply_practice_score($1,$2,$3,$4,$5,$6,$7)", [user, crypto.randomUUID(), normalizedCompetitor, version, kind, JSON.stringify(payload), teamPracticeRevision]);
  await teamPractice(technicalFour, 0, "team_score", { ...teamScore, difficulty: 40, maximum: 50 });
  await teamPractice(technicalFour, 1, "finish", { finished: true });
  await teamPractice(performanceTwo, 0, "performance", { patches: [{ index: 1, value: 5 }] });
  await teamPractice(performanceTwo, 1, "finish", { finished: true });
  const practiceTeam = (await db.query<Submission>("select * from practice_submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows;
  assert.equal(Number(practiceTeam[0].score_maximum), 50);
  assert.equal(Number(practiceTeam[1].score_maximum), 30);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows, officialTeam);
  await db.exec(migration("_private_judge_notes.sql"));
  const saveNote = (user: string, practice: boolean, revision: string, note: string, expected: number) =>
    db.query<{ result: { note: string; revision: number; roster_order: number } }>("select save_judge_note($1,$2,$3,$4,$5,$6) as result", [user, normalizedCompetitor, practice, revision, note, expected]);
  const practiceNote = await saveNote(technicalFour, true, teamPracticeRevision, "Practice note", 0);
  assert.equal(practiceNote.rows[0].result.roster_order, 1);
  const officialRevision = crypto.randomUUID();
  await db.query("update competition_mode set practice=false,revision=$1", [officialRevision]);
  await db.query("select manage_competitor($1,'lock',$2,false)", [admin, JSON.stringify({ id: normalizedCompetitor })]);
  const noteText = 'Nice, clean routine. "Good control"\nFollow up.';
  const firstNote = await saveNote(technicalFour, false, officialRevision, noteText, 0);
  assert.equal(firstNote.rows[0].result.note, noteText);
  assert.equal(firstNote.rows[0].result.revision, 1);
  assert.equal((await saveNote(technicalFour, false, officialRevision, noteText, 0)).rows[0].result.revision, 1, "retry the same note without creating another revision");
  assert.equal((await saveNote(technicalFour, false, officialRevision, "Updated note", 1)).rows[0].result.revision, 2);
  await saveNote(performanceTwo, false, officialRevision, "Performance note", 0);
  assert.equal((await db.query<{ count: number }>("select count(*)::int as count from judge_notes where competitor_id=$1", [normalizedCompetitor])).rows[0].count, 3);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows, officialTeam);
  assert.deepEqual((await db.query("select * from practice_submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows, practiceTeam);
  await db.exec(migration("_fixed_team_rubric_and_assigned_organizer_notes.sql"));
  // The forward migration leaves existing official and practice scores unmodified.
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows, officialTeam);
  assert.deepEqual((await db.query("select * from practice_submissions where competitor_id=$1 order by slot", [normalizedCompetitor])).rows, practiceTeam);
  const fixedDivision = "Fixed Team Rubric";
  const fixedCompetitor = crypto.randomUUID();
  const fixedRoster = makeAssignments([admin], [performanceTwo]);
  await db.query("select create_division_with_roster($1,$2,$3,$4)", [admin, fixedDivision, JSON.stringify(fixedRoster), "team"]);
  await db.query("select manage_competitor($1,'save',$2,false)", [admin, JSON.stringify({ id: fixedCompetitor, name: "Fixed Team Test", division: fixedDivision, position: 1, status: "upcoming", dq: false, archived: false })]);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: fixedCompetitor })]);
  const fixedWindow = await issueWindow(fixedCompetitor, admin);
  const fixedScore = { difficulty: 40, execution: 45, maximum: 50 };
  await assert.rejects(applyWindowed(admin, fixedCompetitor, fixedWindow, 0, "team_score", { ...fixedScore, execution: 51 }), /Difficulty and Execution/);
  await applyWindowed(admin, fixedCompetitor, fixedWindow, 0, "team_score", fixedScore);
  await applyWindowed(admin, fixedCompetitor, fixedWindow, 1, "finish", { finished: true });
  const officialFixed = (await db.query<Submission>("select * from submissions where competitor_id=$1 and user_id=$2", [fixedCompetitor, admin])).rows[0];
  assert.deepEqual(officialFixed.team_score, fixedScore);
  const saveAssignedOrganizer = (practice: boolean, revision: string, text: string, expected: number) => db.query<{ result: { note: string; revision: number } }>("select save_judge_note($1,$2,$3,$4,$5,$6) as result", [admin, fixedCompetitor, practice, revision, text, expected]);
  assert.equal((await saveAssignedOrganizer(false, officialRevision, "My personal judging note", 0)).rows[0].result.note, "My personal judging note");
  const fixedPracticeRevision = crypto.randomUUID();
  await db.query("update competition_mode set practice=true,revision=$1", [fixedPracticeRevision]);
  const fixedPractice = (kind: string, version: number, payload: object) => db.query("select apply_practice_score($1,$2,$3,$4,$5,$6,$7)", [admin, crypto.randomUUID(), fixedCompetitor, version, kind, JSON.stringify(payload), fixedPracticeRevision]);
  await fixedPractice("team_score", 0, { difficulty: 50, execution: 40, maximum: 50 });
  await fixedPractice("finish", 1, { finished: true });
  assert.equal((await saveAssignedOrganizer(true, fixedPracticeRevision, "My private practice note", 0)).rows[0].result.note, "My private practice note");
  await saveAssignedOrganizer(true, fixedPracticeRevision, "Edited practice note", 1);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 and user_id=$2", [fixedCompetitor, admin])).rows[0], officialFixed);
  const noteModes = (await db.query<{ practice: boolean; note: string }>("select practice,note from judge_notes where competitor_id=$1 and user_id=$2 order by practice", [fixedCompetitor, admin])).rows;
  assert.deepEqual(noteModes, [{ practice: false, note: "My personal judging note" }, { practice: true, note: "Edited practice note" }]);
  await db.exec(migration("_preserve_submissions_on_reopen.sql"));
  await db.query("update competition_mode set practice=false,revision=$1", [crypto.randomUUID()]);
  const perfWindow = await issueWindow(fixedCompetitor, performanceTwo);
  await applyWindowed(performanceTwo, fixedCompetitor, perfWindow, 0, "performance", { patches: [{ index: 0, value: 4.5 }] });
  await applyWindowed(performanceTwo, fixedCompetitor, perfWindow, 1, "finish", { finished: true });
  const beforeReopen = (await db.query<Submission>("select * from submissions where competitor_id=$1 order by slot", [fixedCompetitor])).rows;
  await db.query("select manage_competitor($1,'lock',$2,false)", [admin, JSON.stringify({ id: fixedCompetitor })]);
  await assert.rejects(applyWindowed(admin, fixedCompetitor, fixedWindow, 2, "unsubmit", {}), /Scoring window closed/);
  await db.query("select manage_competitor($1,'activate',$2,false)", [admin, JSON.stringify({ id: fixedCompetitor })]);
  assert.deepEqual((await db.query("select * from submissions where competitor_id=$1 order by slot", [fixedCompetitor])).rows, beforeReopen);
  const newWindow = await issueWindow(fixedCompetitor, admin);
  await assert.rejects(applyWindowed(admin, fixedCompetitor, fixedWindow, 2, "unsubmit", {}), /Scoring window closed/);
  await assert.rejects(applyWindowed(admin, fixedCompetitor, newWindow, 2, "team_score", fixedScore), /already submitted/);
  await applyWindowed(admin, fixedCompetitor, newWindow, 2, "unsubmit", {});
  const afterUnsubmit = (await db.query<Submission>("select * from submissions where competitor_id=$1 order by slot", [fixedCompetitor])).rows;
  assert.equal(afterUnsubmit[0].finished, false);
  assert.equal(afterUnsubmit[0].submitted_at, null);
  assert.deepEqual(afterUnsubmit[0].team_score, fixedScore);
  assert.deepEqual(afterUnsubmit[1], beforeReopen[1]);
  await assert.rejects(applyWindowed(admin, fixedCompetitor, newWindow, 3, "unsubmit", {}), /existing submitted score/);
  await applyWindowed(admin, fixedCompetitor, newWindow, 3, "team_score", { ...fixedScore, difficulty: 42 });
  await applyWindowed(admin, fixedCompetitor, newWindow, 4, "finish", { finished: true });
  assert.equal((await db.query<Submission>("select * from submissions where competitor_id=$1 and user_id=$2", [fixedCompetitor, admin])).rows[0].finished, true);
  const newPerfWindow = await issueWindow(fixedCompetitor, performanceTwo);
  await applyWindowed(performanceTwo, fixedCompetitor, newPerfWindow, 2, "unsubmit", {});
  await applyWindowed(performanceTwo, fixedCompetitor, newPerfWindow, 3, "performance", { patches: [{ index: 1, value: 3.5 }] });
  await applyWindowed(performanceTwo, fixedCompetitor, newPerfWindow, 4, "finish", { finished: true });
  assert.deepEqual((await db.query<Submission>("select * from submissions where competitor_id=$1 and user_id=$2", [fixedCompetitor, performanceTwo])).rows[0].performance, [4.5,3.5,0,0,0,0]);
  await db.close();
});
