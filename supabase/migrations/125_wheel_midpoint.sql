begin;
set local lock_timeout = '3s';

create or replace function app_private.player_wheel_weekly_progress(p_at timestamptz)
returns jsonb
language sql stable set search_path = '' as $$
  select case when auth.role() = 'authenticated' and auth.uid() is not null and not public.is_panel_user(auth.uid())
    then jsonb_build_object('approved', coalesce(sum(r.amount), 0), 'goal', 150000,
      'activated', coalesce(sum(r.amount), 0) >= 150000) end
  from public.requests r
  where r.user_id = auth.uid() and r.kind = 'deposit' and r.status = 'approved'
    and r.approved_at between app_private.wheel_week_start(p_at) and p_at;
$$;

create or replace function public.player_wheel_eligible()
returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((app_private.player_wheel_weekly_progress(statement_timestamp())->>'activated')::boolean, false);
$$;

create or replace function app_private.player_wheel_spin_gate(p_at timestamptz)
returns table (message text, error_code text, next_spin_at timestamptz)
language plpgsql stable set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_last timestamptz;
  v_progress jsonb;
begin
  if public.is_panel_user(v_user) then
    message := 'La ruleta es solo para jugadores.';
    error_code := '42501';
  elsif not coalesce((select s.wheel_enabled from public.app_settings s where s.id), false) then
    message := 'La ruleta está apagada.';
    error_code := '22023';
  else
    v_progress := app_private.player_wheel_weekly_progress(p_at);
    if coalesce((v_progress->>'approved')::numeric, 0) < 150000 then
      message := 'La ruleta se habilita al cargar 150.000 fichas en la semana, sin contar bonos. El acumulado se reinicia cada domingo.';
      error_code := '42501';
    else
      select s.created_at into v_last
      from public.wheel_spins s
      where s.user_id = v_user
        and s.created_at >= app_private.wheel_week_start(p_at)
        and s.created_at <= p_at
      order by s.created_at desc limit 1;

      if v_last + interval '24 hours' > p_at then
        next_spin_at := v_last + interval '24 hours';
      elsif v_last is not null and not exists (
        select 1 from public.requests r
        where r.user_id = v_user
          and r.kind = 'deposit'
          and r.status = 'approved'
          and r.approved_at >= v_last + interval '12 hours'
          and r.approved_at <= p_at
          and r.created_at >= v_last + interval '12 hours'
          and r.created_at <= r.approved_at
      ) then
        message := 'Completá una carga para girar. Si ya la hiciste, esperá su aprobación.';
        error_code := '22023';
      end if;
    end if;
  end if;
  return next;
end;
$$;
revoke all on function app_private.player_wheel_spin_gate(timestamptz) from public, anon, authenticated;

create or replace function public.admin_wheel_overview(p_page integer default 0, p_status text default 'all', p_search text default '')
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_now timestamptz := statement_timestamp();
  v_start timestamptz := app_private.wheel_week_start(v_now);
  v_enabled boolean := coalesce((select s.wheel_enabled from public.app_settings s where s.id), false)
    and coalesce(jsonb_array_length(public.wheel_layout()), 0) > 0;
begin
  if auth.uid() is null or auth.role() is distinct from 'authenticated'
     or not public.has_admin_permission('home') or not public.has_admin_permission('wheel') then
    raise exception using errcode = '42501', message = 'No tenés permiso para ver el resumen de la ruleta.';
  end if;
  if p_page is null or p_page < 0 or p_page > 100000 or p_status is null
     or p_status not in ('all','progress','waiting_load','ready','cooldown','off') then
    raise exception using errcode = '22023', message = 'Filtro de ruleta no válido.';
  end if;

  return (
    with deposits as materialized (
      select r.user_id, r.amount, r.created_at, r.approved_at,
        sum(r.amount) over (partition by r.user_id order by r.approved_at) as accumulated
      from public.requests r
      where r.kind = 'deposit' and r.status = 'approved'
        and r.approved_at between v_start and v_now
    ), totals as (
      select user_id, sum(amount) as approved,
        min(approved_at) filter (where accumulated >= 150000) as goal_at,
        max(created_at) filter (where created_at <= approved_at) as last_valid_load
      from deposits group by user_id
    ), spins as (
      select user_id, max(created_at) as last_spin_at, count(*) as spin_count,
        sum(amount) as prizes_won,
        count(*) filter (where status = 'credited') as credited_count,
        coalesce(sum(amount) filter (where status = 'credited'), 0) as credited_amount
      from public.wheel_spins where created_at between v_start and v_now group by user_id
    ), players as (
      select coalesce(t.user_id, s.user_id) as user_id,
        coalesce(t.approved, 0) as approved, t.goal_at, t.last_valid_load,
        s.last_spin_at, coalesce(s.spin_count, 0) as spin_count,
        coalesce(s.prizes_won, 0) as prizes_won,
        coalesce(s.credited_count, 0) as credited_count,
        coalesce(s.credited_amount, 0) as credited_amount,
        coalesce(t.approved >= 150000, false) as activated
      from totals t full join spins s using (user_id)
    ), classified as materialized (
      select p.*, case
        when p.approved < 150000 then 'progress'
        when not v_enabled then 'off'
        when p.last_spin_at + interval '24 hours' > v_now then 'cooldown'
        when p.last_spin_at is not null and (p.last_valid_load is null or p.last_valid_load < p.last_spin_at + interval '12 hours') then 'waiting_load'
        else 'ready'
      end as status,
      case when p.last_spin_at + interval '24 hours' > v_now then p.last_spin_at + interval '24 hours' end as next_spin_at,
      coalesce(nullif(btrim(u.username), ''), nullif(btrim(u.display_name), ''), 'Jugador') as user_name
      from players p left join public.user_profiles u on u.user_id = p.user_id
      where not public.is_panel_user(p.user_id)
    ), filtered as materialized (
      select * from classified c
      where (p_status = 'all' or c.status = p_status)
        and (coalesce(p_search, '') = '' or strpos(lower(c.user_name), lower(left(p_search, 80))) > 0)
    ), page as (
      select * from filtered order by approved desc, user_id limit 20 offset p_page * 20
    ), details as (
      select p.*, case when p.goal_at is not null and p.last_valid_load >= p.last_spin_at + interval '12 hours'
        then p.last_valid_load end as qualifying_load_at,
        p.last_spin_at + interval '12 hours' as load_from,
        last_load.created_at as last_load_at, last_load.approved_at as last_load_approved_at,
        last_load.status as last_load_status
      from page p left join lateral (
        select r.created_at, r.approved_at, r.status from public.requests r
        where r.user_id = p.user_id and r.kind = 'deposit' and r.created_at <= v_now
        order by r.created_at desc, r.id desc limit 1
      ) last_load on true
    )
    select jsonb_build_object(
      'week_start', v_start, 'as_of', v_now, 'enabled', v_enabled,
      'summary', (select jsonb_build_object(
        'activated', count(*) filter (where activated),
        'ready', count(*) filter (where status = 'ready'),
        'cooldown', count(*) filter (where status = 'cooldown'),
        'waiting_load', count(*) filter (where status = 'waiting_load'),
        'progress', count(*) filter (where status = 'progress'),
        'off', count(*) filter (where status = 'off'),
        'played', count(*) filter (where spin_count > 0),
        'spins', coalesce(sum(spin_count), 0),
        'credited_players', count(*) filter (where credited_count > 0),
        'credited_count', coalesce(sum(credited_count), 0),
        'credited_amount', coalesce(sum(credited_amount), 0)
      ) from classified),
      'total', (select count(*) from filtered),
      'players', coalesce((select jsonb_agg(to_jsonb(d) order by d.approved desc, d.user_id) from details d), '[]'::jsonb)
    )
  );
end;
$$;
revoke all on function public.admin_wheel_overview(integer, text, text) from public, anon, authenticated;
grant execute on function public.admin_wheel_overview(integer, text, text) to authenticated;
create or replace function public.telegram_wheel_review(p_spin uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  with spin as (
    select s.*, app_private.wheel_week_start(s.created_at) as week_start
    from public.wheel_spins s where id=p_spin and in_deposit_queue
  ), deposits as (
    select r.created_at,r.approved_at,sum(r.amount) over(order by r.approved_at) as total
    from spin s join public.requests r on r.user_id=s.user_id
    where r.kind='deposit' and r.status='approved' and r.approved_at between s.week_start and s.created_at
  ), bounds as (
    select s.*, (select min(approved_at) from deposits where total>=150000) as goal,
      (select max(w.created_at) from public.wheel_spins w where w.user_id=s.user_id
        and w.created_at>=s.week_start and w.created_at<s.created_at) as previous
    from spin s
  )
  select jsonb_build_object('status',b.status,'amount',b.amount,'spin_at',b.created_at,'first_spin',b.previous is null,'goal_at',b.goal,'load_at',
    (select max(d.created_at) from deposits d where b.goal is not null
      and (b.previous is null or b.previous + interval '24 hours' <= b.created_at)
      and (b.previous is null or d.created_at >= b.previous + interval '12 hours')
      and d.created_at <= d.approved_at))
  from bounds b
$$;
revoke all on function public.telegram_wheel_review(uuid) from public,anon,authenticated;
grant execute on function public.telegram_wheel_review(uuid) to service_role;
commit;
