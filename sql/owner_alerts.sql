-- Text alerts to Star's OWN phone when a member posts on the Skool main feed.
-- Star, Dec 18 2026. Separate from member reminders on purpose: it can only ever
-- text the one number stored here, it has its own daily limit, and it never
-- uses up or blocks Star's own daily reminder. It does share the same budget.
-- Additive and repeatable.
begin;
create table if not exists public.owner_alert_config (
  id boolean primary key default true check (id),
  phone text not null check (phone ~ '^\+1[2-9][0-9]{9}$'),
  enabled boolean not null default true,
  daily_limit int not null default 15 check (daily_limit between 1 and 40)
);
alter table public.owner_alert_config enable row level security;
revoke all on public.owner_alert_config from anon, authenticated;
grant all on public.owner_alert_config to service_role;

create or replace function public.reserve_owner_alert(p_key text, p_sender text, p_micro bigint)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  policy public.sms_budget_policy%rowtype;
  cfg public.owner_alert_config%rowtype;
  day_start timestamptz := date_trunc('day', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  month_start timestamptz := date_trunc('month', now() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  day_used bigint;
  month_used bigint;
begin
  if p_key is null or p_key !~ '^owner:[A-Za-z0-9_.:-]{3,120}$' or p_sender is null
    or p_micro is null or p_micro<=0 or p_micro>200000 then
    return jsonb_build_object('allow',false,'reason','invalid_reservation');
  end if;
  select * into policy from public.sms_budget_policy where id=true for update;
  if not found or not policy.enabled then
    return jsonb_build_object('allow',false,'reason','budget_disabled');
  end if;
  select * into cfg from public.owner_alert_config where id=true;
  if not found or not cfg.enabled then
    return jsonb_build_object('allow',false,'reason','alerts_off');
  end if;
  if exists(select 1 from public.sms_dispatch_reservations where dispatch_key=p_key) then
    return jsonb_build_object('allow',false,'reason','duplicate');
  end if;
  if (select count(*) from public.sms_dispatch_reservations
    where phone='owner_alert' and created_at>=now()-interval '24 hours')>=cfg.daily_limit then
    return jsonb_build_object('allow',false,'reason','daily_limit');
  end if;
  select coalesce(sum(reserved_micro) filter(where created_at>=day_start),0),
    coalesce(sum(reserved_micro),0) into day_used,month_used
    from public.sms_dispatch_reservations where created_at>=month_start;
  if day_used+p_micro>policy.daily_micro or month_used+p_micro>policy.monthly_micro then
    return jsonb_build_object('allow',false,'reason','budget_limit');
  end if;
  -- phone is the word owner_alert, not Star's number, so the per phone limits
  -- on member reminders never see these rows.
  insert into public.sms_dispatch_reservations(dispatch_key,phone,sender,channel,kind,reserved_micro)
    values(p_key,'owner_alert',p_sender,'sms','owner_alert',p_micro);
  return jsonb_build_object('allow',true,'phone',cfg.phone);
end;
$$;
revoke all on function public.reserve_owner_alert(text,text,bigint) from public,anon,authenticated;
grant execute on function public.reserve_owner_alert(text,text,bigint) to service_role;
commit;
