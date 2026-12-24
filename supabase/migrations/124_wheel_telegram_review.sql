begin;
alter table public.telegram_alerts drop constraint telegram_alerts_event_type_check;
alter table public.telegram_alerts add constraint telegram_alerts_event_type_check check
(event_type in ('deposit','withdrawal','shift_start','shift_end','wheel_prize','wheel_check','wheel_result'));

create table app_private.wheel_review_due (
  alert_id uuid primary key references public.telegram_alerts on delete cascade,
  due_at timestamptz not null
);
create function app_private.wheel_review_followup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.event_type = 'wheel_prize' then
    insert into public.telegram_alerts(event_key,route,event_type,payload)
    values(new.event_key || ':check',new.route,'wheel_check',
      new.payload || jsonb_build_object('reply_id',new.telegram_message_id))
    on conflict(event_key) do nothing;
  else
    insert into app_private.wheel_review_due values(new.id,clock_timestamp() + interval '45 seconds')
    on conflict do nothing;
  end if;
  return new;
end $$;
create trigger wheel_review_followup after update of status on public.telegram_alerts
for each row when (old.status <> 'sent' and new.status = 'sent' and new.event_type in ('wheel_prize','wheel_check'))
execute function app_private.wheel_review_followup();

select cron.schedule('wheel-review-due','10 seconds',$job$
  do $$ begin
    if exists(select 1 from app_private.wheel_review_due where due_at <= now()) then
      with due as (delete from app_private.wheel_review_due where due_at <= now() returning alert_id)
      insert into public.telegram_alerts(event_key,route,event_type,payload)
      select a.event_key || ':result',a.route,'wheel_result',a.payload
      from due join public.telegram_alerts a on a.id = due.alert_id on conflict(event_key) do nothing;
    end if;
  end $$;
$job$);

create function public.telegram_wheel_review(p_spin uuid) returns jsonb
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
  select jsonb_build_object('status',b.status,'amount',b.amount,'spin_at',b.created_at,'load_at',
    (select max(d.created_at) from deposits d where b.goal is not null
      and (b.previous is null or b.previous + interval '24 hours' <= b.created_at)
      and d.created_at >= greatest(b.goal,b.previous) + interval '12 hours'
      and d.created_at <= d.approved_at and d.created_at <= b.created_at - interval '12 hours'))
  from bounds b
$$;
revoke all on function public.telegram_wheel_review(uuid) from public,anon,authenticated;
grant execute on function public.telegram_wheel_review(uuid) to service_role;
commit;
