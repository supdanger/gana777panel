import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { PGlite } = await import(process.env.PGLITE_MODULE || '@electric-sql/pglite');
const db = new PGlite();
const user = '10000000-0000-4000-8000-000000000001';
const cycle = '20000000-0000-4000-8000-000000000001';
const migrate = async name => db.exec(await readFile(new URL('../supabase/migrations/' + name, import.meta.url), 'utf8'));
const row = async (sql, params = []) => (await db.query(sql, params)).rows[0];
const gate = at => row('select * from app_private.player_wheel_spin_gate($1)', [at]);
const deposit = (amount, created, approved, status = 'approved') =>
  db.query("insert into public.requests values ($1, 'deposit', $2, $3, $4, $5)", [user, status, amount, created, approved]);
const firstSpin = '2026-12-08T10:00:00Z';
const nextDay = '2026-12-09T10:00:00Z';
const nextSunday = '2026-12-13T03:00:00Z';

try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create schema auth;
    create schema app_private;
    create function auth.uid() returns uuid language sql stable as $$select '${user}'::uuid$$;
    create function auth.role() returns text language sql stable as $$select 'authenticated'::text$$;
    create function public.is_panel_user(uuid) returns boolean language sql stable as $$select false$$;
    create function public.has_admin_permission(text) returns boolean language sql stable as $$select true$$;
    create table public.user_profiles (user_id uuid, username text, display_name text);
    insert into public.user_profiles values ('${user}', 'jugador', 'Jugador de prueba');
    create table public.app_settings (id boolean, wheel_enabled boolean);
    insert into public.app_settings values (true, true);
    create table public.requests (
      user_id uuid, kind text, status text, amount numeric, created_at timestamptz, approved_at timestamptz, id uuid default gen_random_uuid()
    );
    create table public.wheel_cycles (
      id uuid default gen_random_uuid(), user_id uuid, sequence numeric[], layout jsonb, cursor int,
      created_at timestamptz default now()
    );
    create unique index wheel_cycles_one_open on public.wheel_cycles(user_id) where cursor < cardinality(sequence);
    create table public.wheel_spins (
      id uuid default gen_random_uuid(), user_id uuid, cycle_id uuid, amount numeric, position int,
      created_at timestamptz default now(), status text default 'pending', credited_at timestamptz
    );
    create function public.wheel_layout() returns jsonb language sql stable as $$
      select '[{"amount": 500, "slots": 1}]'::jsonb
    $$;
    create function public.wheel_sequence(jsonb) returns numeric[] language sql as $$select array[500]::numeric[]$$;
  `);
  await migrate('111_weekly_wheel_eligibility.sql');
  await migrate('112_wheel_home_progress.sql');
  await migrate('116_live_wheel_prizes.sql');
  await migrate('118_weekly_wheel_reactivation.sql');
  await migrate('121_wheel_first_activation.sql');
  await migrate('122_admin_wheel_overview.sql');

  await deposit(100_000, '2026-12-07T08:00:00Z', '2026-12-07T09:00:00Z');
  assert.match((await gate(firstSpin)).message, /150\.000/);
  await deposit(50_000, '2026-12-07T21:00:00Z', '2026-12-07T22:00:00Z');
  assert.match((await gate(firstSpin)).message, /12 horas/);
  await deposit(1_000, '2026-12-08T09:59:59Z', firstSpin);
  assert.match((await gate(firstSpin)).message, /12 horas/);
  await deposit(1_000, firstSpin, null, 'pending');
  assert.match((await gate(firstSpin)).message, /12 horas/);
  await db.exec("update public.requests set status = 'approved', approved_at = '2026-12-08T10:00:00Z' where status = 'pending'");
  assert.deepEqual(await gate(firstSpin), { message: null, error_code: null, next_spin_at: null });
  await db.query(
    'insert into public.wheel_spins(user_id, cycle_id, amount, position, created_at) values ($1, $2, 500, 1, $3)',
    [user, cycle, firstSpin],
  );
  assert.equal((await gate('2026-12-09T09:59:59Z')).next_spin_at.toISOString(), new Date(nextDay).toISOString());
  await deposit(1_000, '2026-12-08T21:59:59Z', '2026-12-08T22:30:00Z');
  await deposit(1_000, '2026-12-08T22:00:00Z', null, 'pending');
  assert.match((await gate(nextDay)).message, /12 horas/);
  await db.exec("update public.requests set status = 'approved', approved_at = '2026-12-09T10:00:00Z' where status = 'pending'");
  assert.equal((await gate(nextDay)).message, null);
  await db.query(
    'insert into public.wheel_spins(user_id, cycle_id, amount, position, created_at) values ($1, $2, 500, 2, $3)',
    [user, cycle, nextDay],
  );
  assert.match((await gate('2026-12-10T10:00:00Z')).message, /12 horas/);
  await db.query('update public.wheel_spins set created_at = $1 where position = 2', ['2026-12-13T02:00:00Z']);
  assert.ok((await gate('2026-12-13T02:59:59Z')).next_spin_at);
  assert.match((await gate(nextSunday)).message, /150\.000/);
  await deposit(150_000, nextSunday, nextSunday);
  assert.match((await gate(nextSunday)).message, /12 horas/);
  await deposit(1000, '2026-12-13T15:00:00Z', '2026-12-13T15:00:00Z');
  assert.deepEqual(await gate('2026-12-13T15:00:00Z'), { message: null, error_code: null, next_spin_at: null });

  await db.exec(`
    truncate public.wheel_spins, public.requests;
    insert into public.requests values ('${user}', 'deposit', 'approved', 100000, now(), now());
    set role authenticated;
  `);
  assert.deepEqual((await row('select public.player_wheel_progress() as result')).result, { approved: 100_000, goal: 150_000, activated: false });
  assert.equal((await row('select public.wheel_state() as result')).result.can_spin, false);
  await assert.rejects(row('select public.spin_wheel()'), /150\.000/);
  await db.exec(`reset role; update public.requests set amount = 150000; set role authenticated;`);
  assert.equal((await row('select public.wheel_state() as result')).result.can_spin, false);
  await assert.rejects(row('select public.spin_wheel()'), /12 horas/);
  await db.exec(`reset role; update public.requests set created_at = now() - interval '12 hours', approved_at = now() - interval '12 hours'; insert into public.requests values ('${user}', 'deposit', 'approved', 1000, now(), now()); set role authenticated;`);
  assert.deepEqual((await row('select public.player_wheel_progress() as result')).result, { approved: 151_000, goal: 150_000, activated: true });
  assert.equal((await row('select public.wheel_state() as result')).result.can_spin, true);
  assert.equal((await row('select public.spin_wheel() as result')).result.amount, 500);
  assert.equal((await row('select public.wheel_state() as result')).result.can_spin, false);
  await assert.rejects(row('select public.spin_wheel()'), /24 horas/);
  const overview = (await row("select public.admin_wheel_overview(0, 'cooldown', 'jugador') as result")).result;
  assert.equal(overview.summary.activated, 1);
  assert.equal(overview.summary.cooldown, 1);
  assert.equal(overview.summary.ready, 0);
  assert.equal(overview.summary.played, 1);
  assert.equal(overview.total, 1);
  assert.equal(overview.players[0].approved, 151000);
  assert.equal(overview.players[0].last_load_status, 'approved');
  assert.ok(overview.players[0].last_load_at);
  assert.ok(overview.players[0].goal_at);
  assert.ok(overview.players[0].next_spin_at);
  assert.equal((await row("select public.admin_wheel_overview(0, 'ready', '') as result")).result.total, 0);
  await db.exec('reset role');
  await migrate('123_wheel_load_age.sql');
  await db.exec('delete from public.requests; delete from public.wheel_spins');
  await deposit(150000, '2026-12-07T08:00:00Z', '2026-12-07T08:00:00Z');
  await deposit(1000, '2026-12-07T20:00:00Z', '2026-12-07T20:01:00Z');
  assert.match((await gate('2026-12-08T07:59:59Z')).message, /12 horas/);
  assert.equal((await gate('2026-12-08T08:00:00Z')).message, null);
  assert.ok((await row("select public.admin_wheel_overview() as result")).result);
  await db.exec('create role service_role; alter table public.wheel_spins add column in_deposit_queue boolean default true; delete from public.requests');
  await migrate('125_wheel_midpoint.sql');
  await deposit(150000, firstSpin, firstSpin);
  assert.deepEqual(await gate(firstSpin), { message: null, error_code: null, next_spin_at: null });
  const addSpin = at => row('insert into public.wheel_spins(user_id,created_at,amount) values ($1,$2,500) returning id', [user, at]);
  const review = async id => (await row('select public.telegram_wheel_review($1) as result', [id])).result;
  const first = await addSpin(firstSpin);
  assert.ok((await review(first.id)).goal_at);
  await deposit(1, '2026-12-08T21:59:59Z', '2026-12-08T22:01:00Z');
  assert.match((await gate(nextDay)).message, /Completá una carga/);
  await deposit(1, '2026-12-08T22:00:00Z', '2026-12-09T10:01:00Z');
  assert.ok((await gate('2026-12-09T09:59:59Z')).next_spin_at);
  assert.match((await gate(nextDay)).message, /Completá una carga/);
  assert.equal((await gate('2026-12-09T10:01:00Z')).message, null);
  const second = await addSpin('2026-12-09T15:00:00Z');
  assert.ok((await review(second.id)).load_at);
  await deposit(1, '2026-12-10T17:00:00Z', '2026-12-10T17:02:00Z');
  assert.equal((await gate('2026-12-10T17:02:00Z')).message, null);
  assert.match((await gate(nextSunday)).message, /150.000/);
  await migrate('126_wheel_recent_deposit.sql');
  assert.ok((await review(first.id)).goal_at);
  assert.equal((await review(second.id)).load_at, null);
  assert.match((await gate('2026-12-10T14:59:59Z')).next_spin_at.toISOString(), /15:00:00/);
  assert.match((await gate('2026-12-10T17:01:59Z')).message, /últimas 12 horas/);
  assert.equal((await gate('2026-12-11T05:00:00Z')).message, null);
  assert.match((await gate('2026-12-11T05:00:01Z')).message, /últimas 12 horas/);
  assert.ok((await review((await addSpin('2026-12-11T05:00:00Z')).id)).load_at);
  assert.match((await gate(nextSunday)).message, /150.000/);
  console.log('Reglas semanales, límites de 12 y 24 horas, y RPC de la ruleta verificados.');
} finally {
  await db.close();
}
