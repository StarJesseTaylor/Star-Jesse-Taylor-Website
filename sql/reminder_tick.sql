-- Install before deploying the ten-minute cron. All selection uses one UTC tick.
begin;

-- A malformed signup timezone must not prevent other members from being rolled.
create or replace function public.reminder_local_clock(p_tick timestamptz, p_zone text)
returns timestamp language plpgsql stable strict security invoker set search_path=pg_catalog as $$
begin
  return p_tick at time zone p_zone;
exception when invalid_parameter_value then
  return null;
end;
$$;

create or replace function public.reminder_missing_rolls(p_tick timestamptz, p_after uuid, p_limit int)
returns table(id uuid, timezone text, local_date date, frequency int, mode text,
              window_start int, window_end int, fixed_hours int[])
language sql stable security invoker set search_path=public,pg_temp as $$
  select m.id,m.timezone,d.today,p.frequency,p.mode,p.window_start,p.window_end,p.fixed_hours
  from member_channel m join message_prefs p on p.member_id=m.id
  cross join lateral (select reminder_local_clock(p_tick,m.timezone)::date as today) d
  where m.status='active' and m.consent_at is not null and p.type='reminder' and p.enabled
    and d.today is not null and (p_after is null or m.id>p_after)
    and not exists(select 1 from message_schedule s where s.member_id=m.id
                   and s.type='reminder' and s.local_date=d.today)
  order by m.id limit least(greatest(p_limit,1),400);
$$;

create or replace function public.reminder_due_slots(p_tick timestamptz, p_stale_minutes int, p_limit int)
returns table(member_id uuid, local_date date, send_at_utc timestamptz, slot text, timezone text,
              phone text, country_code text, channel text, first_name text, valued_action text)
language sql stable security invoker set search_path=public,pg_temp as $$
  select s.member_id,s.local_date,s.send_at_utc,s.slot,m.timezone,m.phone,m.country_code,
         m.channel,m.first_name,p.valued_action
  from message_schedule s join member_channel m on m.id=s.member_id
  join message_prefs p on p.member_id=m.id and p.type=s.type
  where s.type='reminder' and s.sent_at is null and p.enabled and m.status='active'
    and m.consent_at is not null and reminder_local_clock(p_tick,m.timezone) is not null
    and s.send_at_utc between p_tick-make_interval(mins=>p_stale_minutes) and p_tick
  order by s.send_at_utc,s.member_id,s.local_date limit least(greatest(p_limit,1),401);
$$;

-- Close genuinely expired slots without transferring members or payloads to the cron.
-- Original cron expired only today's rows; also cover the preceding midnight boundary.
create or replace function public.reminder_expire_slots(p_tick timestamptz, p_stale_minutes int)
returns int language sql volatile security invoker set search_path=public,pg_temp as $$
  with expired as (
    select s.member_id,s.type,s.local_date,s.send_at_utc
    from message_schedule s join member_channel m on m.id=s.member_id
    join message_prefs p on p.member_id=m.id and p.type=s.type
    where s.type='reminder' and s.sent_at is null and p.enabled
      and m.status='active' and m.consent_at is not null
      and s.send_at_utc >= p_tick-interval '26 hours'
      and s.send_at_utc < p_tick-make_interval(mins=>p_stale_minutes)
    order by s.send_at_utc,s.member_id limit 400 for update of s skip locked
  ), closed as (
    update message_schedule s set sent_at=p_tick,line_id=-1 from expired e
    where (s.member_id,s.type,s.local_date,s.send_at_utc)=(e.member_id,e.type,e.local_date,e.send_at_utc)
      and s.sent_at is null returning s.member_id,s.type,s.send_at_utc
  ), audited as (
    insert into message_log(member_id,type,direction,status,meta)
    select member_id,type,'outbound','dropped_stale',jsonb_build_object('was_due',send_at_utc)
    from closed returning 1
  ) select count(*)::int from audited;
$$;

-- The sender-dependent welcome exceptions remain in greetOnce. Omit members who
-- have already had an actual send, plus final or in-flight welcome attempts.
create or replace function public.reminder_welcome_candidates(p_tick timestamptz, p_after uuid, p_limit int)
returns table(id uuid,first_name text,phone text,country_code text,channel text,timezone text)
language sql stable security invoker set search_path=public,pg_temp as $$
  select m.id,m.first_name,m.phone,m.country_code,m.channel,m.timezone
  from member_channel m
  where m.status='active' and m.consent_at is not null and m.channel is distinct from 'whatsapp'
    and (p_after is null or m.id>p_after)
    and extract(hour from reminder_local_clock(p_tick,coalesce(m.timezone,'UTC'))) between 8 and 20
    and not exists(select 1 from message_log l where l.member_id=m.id and l.direction='outbound'
                   and l.provider_sid is not null)
    and not exists(select 1 from (
      select l.status from message_log l where l.member_id=m.id and l.direction='outbound'
        and l.meta->>'kind'='welcome' order by l.created_at desc limit 5
    ) w where w.status not in ('blocked','error'))
  order by m.id limit least(greatest(p_limit,1),50);
$$;

revoke all on function public.reminder_local_clock(timestamptz,text),
  public.reminder_missing_rolls(timestamptz,uuid,int),public.reminder_due_slots(timestamptz,int,int),
  public.reminder_expire_slots(timestamptz,int),public.reminder_welcome_candidates(timestamptz,uuid,int)
  from public,anon,authenticated;
grant execute on function public.reminder_local_clock(timestamptz,text),
  public.reminder_missing_rolls(timestamptz,uuid,int),public.reminder_due_slots(timestamptz,int,int),
  public.reminder_expire_slots(timestamptz,int),public.reminder_welcome_candidates(timestamptz,uuid,int)
  to service_role;
commit;
