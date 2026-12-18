-- FogDrill scenario v3: Friday Checkout Crisis -> The PDF That Broke Checkout.

alter table public.clues add column if not exists card jsonb;

alter table public.rooms add column if not exists scenario_state text not null default 'ACTIVE';
alter table public.rooms add column if not exists manual_command boolean not null default false;
alter table public.rooms add column if not exists scale_due_at timestamptz;
alter table public.rooms add column if not exists rollback_due_at timestamptz;
alter table public.rooms add column if not exists restart_due_at timestamptz;
alter table public.rooms add column if not exists restart_prev_state text;
alter table public.rooms add column if not exists ended_reason text;

create policy clues_select_debrief_ended_room on public.clues
for select to authenticated
using (
  private.is_room_member(room_id)
  and exists (
    select 1
    from public.rooms r
    where r.id = room_id
      and r.status = 'ended'
  )
);

create function private.seed_scenario_clues(p_room_id bigint)
returns void
language sql
set search_path = ''
as $$
  insert into public.clues (
    room_id,
    role,
    title,
    body,
    reveal_offset_seconds,
    revealed_at,
    card
  )
  values
    (p_room_id, 'infra', 'I1', 'Traffic is up 15%. App server CPU is at 41%.', 0, null, null),
    (p_room_id, 'infra', 'I2', '80 of 100 database connections are taken. Most are just holding on, doing no work. Database CPU is only 8%.', 80, null, null),
    (p_room_id, 'infra', 'I3', 'Four app servers, 20 database connections each (4 × 20 = 80). The database accepts 100 in total.', 176, null, null),
    (p_room_id, 'app', 'A1', 'No database connections left. Our usual first step is a restart.', 0, null, null),
    (p_room_id, 'app', 'A2', 'Today''s 2:02 PM release added a Download Statement button. Checkout code didn''t change. Under 2% of customers use it.', 112, null, null),
    (p_room_id, 'app', 'A3', 'Each PDF download holds one database connection open while waiting for the outside service, normally about 2 seconds. Checkout uses the exact same connections.', 144, null, null),
    (p_room_id, 'support', 'S1', '9 of 12 callers clicked Download Statement before checkout froze. Several clicked it again and again.', 48, null, '{"lines":[{"label":"Clicked Download Statement","value":"9 of 12 callers"},{"label":"Repeat clicks per caller","value":"3–5×"}]}'::jsonb),
    (p_room_id, 'support', 'S2', 'Our PDF provider reports 30–40 second delays since 1:55 PM. Their status page says only PDF downloads are affected.', 112, null, null);
$$;

revoke all on function private.seed_scenario_clues(bigint) from public, anon, authenticated;

create function private.add_script_event(
  p_room_id bigint,
  p_type text,
  p_actor_role text,
  p_payload jsonb,
  p_idempotency_key text
)
returns public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
  v_event public.events%rowtype;
begin
  select * into v_event
  from public.events e
  where e.room_id = p_room_id
    and e.idempotency_key = p_idempotency_key;

  if found then
    return v_event;
  end if;

  select coalesce(max(e.seq), 0) + 1 into v_seq
  from public.events e
  where e.room_id = p_room_id;

  insert into public.events (room_id, seq, type, actor_role, payload, idempotency_key)
  values (p_room_id, v_seq, p_type, p_actor_role, coalesce(p_payload, '{}'::jsonb), p_idempotency_key)
  returning * into v_event;

  return v_event;
end;
$$;

revoke all on function private.add_script_event(bigint, text, text, jsonb, text) from public, anon, authenticated;

create function private.share_bot_clue(
  p_room_id bigint,
  p_clue_key text,
  p_actor_role text,
  p_idempotency_key text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_clue public.clues%rowtype;
begin
  if exists (
    select 1
    from public.events e
    where e.room_id = p_room_id
      and e.idempotency_key = p_idempotency_key
  ) then
    return;
  end if;

  select * into v_clue
  from public.clues c
  where c.room_id = p_room_id
    and c.title = p_clue_key
  for update;

  if not found then
    return;
  end if;

  if v_clue.shared_at is null then
    perform set_config('app.share_clue', 'on', true);
    update public.clues c
    set shared_at = now(), shared_by = 'bot:' || p_actor_role
    where c.id = v_clue.id
    returning * into v_clue;
    perform set_config('app.share_clue', 'off', true);
  end if;

  perform private.add_script_event(
    p_room_id,
    'clue_shared',
    p_actor_role,
    jsonb_build_object('clue_id', v_clue.id),
    p_idempotency_key
  );
end;
$$;

revoke all on function private.share_bot_clue(bigint, text, text, text) from public, anon, authenticated;

create function private.apply_drill_command(
  p_room_id bigint,
  p_type text,
  p_actor_role text,
  p_automatic boolean,
  p_idempotency_key text,
  p_payload jsonb
)
returns public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room public.rooms%rowtype;
  v_event public.events%rowtype;
  v_prev text;
begin
  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  select * into v_event
  from public.events e
  where e.room_id = p_room_id
    and e.idempotency_key = p_idempotency_key;

  if found then
    return v_event;
  end if;

  if p_type = 'rollback' then
    update public.rooms r
    set scenario_state = 'RESOLVED',
        status = 'ended',
        ended_at = now(),
        ended_reason = 'RESOLVED',
        manual_command = r.manual_command or not p_automatic,
        scale_due_at = null,
        rollback_due_at = null,
        restart_due_at = null,
        state_version = r.state_version + 1
    where r.id = p_room_id;
  elsif p_type = 'scale' then
    update public.rooms r
    set scenario_state = 'SCALED_WORSE',
        manual_command = r.manual_command or not p_automatic,
        scale_due_at = null,
        rollback_due_at = null,
        state_version = r.state_version + 1
    where r.id = p_room_id;
  elsif p_type = 'restart' then
    v_prev := case
      when v_room.scenario_state = 'RESTART_DIP' then v_room.restart_prev_state
      else v_room.scenario_state
    end;

    update public.rooms r
    set scenario_state = 'RESTART_DIP',
        restart_prev_state = coalesce(v_prev, 'SCALED_WORSE'),
        restart_due_at = now() + interval '8 seconds',
        manual_command = r.manual_command or not p_automatic,
        scale_due_at = null,
        rollback_due_at = null,
        state_version = r.state_version + 1
    where r.id = p_room_id;
  end if;

  v_event := private.add_script_event(
    p_room_id,
    p_type,
    p_actor_role,
    p_payload,
    p_idempotency_key
  );

  return v_event;
end;
$$;

revoke all on function private.apply_drill_command(bigint, text, text, boolean, text, jsonb) from public, anon, authenticated;

create or replace function public.create_solo_room(p_user_id text)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_started_at timestamptz := now();
  v_time_scale numeric := 8;
  v_code text;
  v_display_name text;
  v_room public.rooms%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_user_id is null or p_user_id <> v_uid then
    raise exception 'p_user_id must match the authenticated user' using errcode = '42501';
  end if;

  if not exists (select 1 from auth."user" u where u.id = v_uid) then
    raise exception 'authenticated user not found' using errcode = '42501';
  end if;

  v_display_name := coalesce(nullif((select auth.jwt() ->> 'name'), ''), 'Solo Player');

  loop
    v_code := 'SOLO-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
    begin
      insert into public.rooms (
        code,
        scenario_id,
        status,
        time_scale,
        started_at,
        ended_at,
        state_version
      )
      values (
        v_code,
        'solo',
        'running',
        v_time_scale,
        v_started_at,
        null,
        0
      )
      returning * into v_room;
      exit;
    exception when unique_violation then
      null;
    end;
  end loop;

  insert into public.players (room_id, user_id, role, display_name)
  values (v_room.id, p_user_id, 'support', v_display_name);

  insert into public.players (room_id, user_id, role, display_name)
  values
    (v_room.id, null, 'infra', 'Bot Infra'),
    (v_room.id, null, 'app', 'Bot App');

  perform private.seed_scenario_clues(v_room.id);

  update public.clues c
  set revealed_at = v_started_at + make_interval(
    secs => c.reveal_offset_seconds::double precision / v_time_scale::double precision
  )
  where c.room_id = v_room.id;

  return next v_room;
  return;
end;
$$;

revoke all on function public.create_solo_room(text) from public, anon, authenticated;
grant execute on function public.create_solo_room(text) to authenticated;

create or replace function public.create_room(
  p_user_id text,
  p_role text
)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_code text;
  v_display_name text;
  v_room public.rooms%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_user_id is null or p_user_id <> v_uid then
    raise exception 'p_user_id must match the authenticated user' using errcode = '42501';
  end if;

  if p_role is null or p_role not in ('infra', 'app', 'support') then
    raise exception 'invalid role: %', coalesce(p_role, '<null>') using errcode = '22023';
  end if;

  if not exists (select 1 from auth."user" u where u.id = v_uid) then
    raise exception 'authenticated user not found' using errcode = '42501';
  end if;

  v_display_name := coalesce(nullif((select auth.jwt() ->> 'name'), ''), 'Player');

  loop
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    begin
      insert into public.rooms (
        code,
        scenario_id,
        status,
        time_scale,
        started_at,
        ended_at,
        state_version
      )
      values (
        v_code,
        'team',
        'waiting',
        1,
        null,
        null,
        0
      )
      returning * into v_room;
      exit;
    exception when unique_violation then
      null;
    end;
  end loop;

  insert into public.players (room_id, user_id, role, display_name)
  values (v_room.id, p_user_id, p_role, v_display_name);

  perform private.seed_scenario_clues(v_room.id);

  return next v_room;
  return;
end;
$$;

revoke all on function public.create_room(text, text) from public, anon, authenticated;
grant execute on function public.create_room(text, text) to authenticated;

create function public.run_solo_bot_script(p_room_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_now timestamptz := now();
  v_elapsed numeric;
  v_s1_shared_at timestamptz;
  v_s2_shared_at timestamptz;
  v_s1_elapsed numeric;
  v_has_scale_preview boolean;
  v_has_scale_execute boolean;
  v_has_restart_execute boolean;
  v_text text;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.scenario_id <> 'solo' then
    raise exception 'bot script is only available for solo rooms' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.players p
    where p.room_id = p_room_id
      and p.user_id = v_uid
  ) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  if v_room.status <> 'running'
     or v_room.scenario_state in ('RESOLVED', 'TIMEOUT')
     or v_room.started_at is null then
    return;
  end if;

  v_elapsed := extract(epoch from (v_now - v_room.started_at));

  select c.shared_at into v_s1_shared_at
  from public.clues c
  where c.room_id = p_room_id and c.title = 'S1';

  select c.shared_at into v_s2_shared_at
  from public.clues c
  where c.room_id = p_room_id and c.title = 'S2';

  if v_s1_shared_at is not null then
    v_s1_elapsed := extract(epoch from (v_s1_shared_at - v_room.started_at));
  end if;

  if v_room.manual_command then
    if v_room.restart_due_at is not null
       and v_now >= v_room.restart_due_at
       and v_room.scenario_state = 'RESTART_DIP' then
      perform private.add_script_event(
        p_room_id,
        'recurrence',
        'app',
        jsonb_build_object('state', coalesce(v_room.restart_prev_state, 'SCALED_WORSE')),
        'script:restart_recurrence'
      );
      perform private.add_script_event(
        p_room_id,
        'bot_message',
        'app',
        jsonb_build_object('text', 'Errors back. Restart bought you a few seconds, then database connections filled up again. Restart didn''t fix the cause. What changed today?'),
        'script:restart_message'
      );
      update public.rooms r
      set scenario_state = coalesce(r.restart_prev_state, 'SCALED_WORSE'),
          restart_due_at = null,
          state_version = r.state_version + 1
      where r.id = p_room_id;
      select * into v_room from public.rooms r where r.id = p_room_id;
    end if;

    if v_elapsed >= 60
       and v_room.status = 'running'
       and v_room.scenario_state not in ('RESOLVED', 'TIMEOUT') then
      perform private.add_script_event(p_room_id, 'timeout', 'support', '{}'::jsonb, 'script:timeout');
      update public.rooms r
      set scenario_state = 'TIMEOUT',
          status = 'ended',
          ended_at = v_now,
          ended_reason = 'TIMEOUT',
          scale_due_at = null,
          rollback_due_at = null,
          restart_due_at = null
      where r.id = p_room_id;
    end if;
    return;
  end if;

  if v_elapsed >= 3 then
    perform private.share_bot_clue(p_room_id, 'A1', 'app', 'script:share:A1');
  end if;
  if v_elapsed >= 4 then
    perform private.share_bot_clue(p_room_id, 'I1', 'infra', 'script:share:I1');
  end if;

  if v_elapsed >= 8 and v_s1_shared_at is null then
    perform private.add_script_event(
      p_room_id,
      'scale_preview',
      'infra',
      jsonb_build_object('execute_at_seconds', 25),
      'script:scale_preview'
    );
    update public.rooms r
    set scale_due_at = coalesce(r.scale_due_at, r.started_at + interval '25 seconds')
    where r.id = p_room_id
      and r.scale_due_at is null;
    select * into v_room from public.rooms r where r.id = p_room_id;
  end if;

  if v_s1_shared_at is not null then
    if v_s1_elapsed >= 6 and v_s1_elapsed < 8 then
      v_text := 'Infra: I was about to scale up. Pausing. Checking the PDF connection.';
    else
      v_text := 'Infra: That connects the checkout failures to PDF downloads. Investigating.';
    end if;

    perform private.add_script_event(
      p_room_id,
      'bot_message',
      'infra',
      jsonb_build_object('text', v_text),
      'script:s1:message'
    );

    select exists (
      select 1 from public.events e
      where e.room_id = p_room_id and e.idempotency_key = 'script:scale_preview'
    ) into v_has_scale_preview;

    select exists (
      select 1 from public.events e
      where e.room_id = p_room_id and e.idempotency_key = 'script:scale_execute'
    ) into v_has_scale_execute;

    if v_has_scale_preview and not v_has_scale_execute then
      perform private.add_script_event(p_room_id, 'scale_canceled', 'infra', '{}'::jsonb, 'script:scale_cancel');
    end if;

    update public.rooms r set scale_due_at = null where r.id = p_room_id;
    select * into v_room from public.rooms r where r.id = p_room_id;

    if v_elapsed >= greatest(14, v_s1_elapsed) then
      perform private.share_bot_clue(p_room_id, 'A2', 'app', 'script:share:A2');
    end if;

    if v_elapsed >= greatest(18, v_s1_elapsed + 1) then
      perform private.share_bot_clue(p_room_id, 'A3', 'app', 'script:share:A3');
      perform private.add_script_event(
        p_room_id,
        'bot_message',
        'app',
        jsonb_build_object('text', 'App: Our PDF requests are stuck far longer than 2 seconds. They''re holding checkout''s connections. Rollback recommended — run Rollback below.'),
        'script:a3:message'
      );
      update public.rooms r
      set rollback_due_at = coalesce(r.rollback_due_at, v_now + interval '5 seconds')
      where r.id = p_room_id
        and r.rollback_due_at is null;
      select * into v_room from public.rooms r where r.id = p_room_id;
    end if;
  end if;

  if v_s1_shared_at is null and v_s2_shared_at is not null then
    perform private.add_script_event(
      p_room_id,
      'bot_message',
      'app',
      jsonb_build_object('text', 'App: Noted. Checkout doesn''t call the PDF provider.'),
      'script:s2:noted'
    );

    if v_elapsed >= 18 then
      perform private.add_script_event(
        p_room_id,
        'bot_message',
        'app',
        jsonb_build_object('text', 'App: Wait. If PDFs take 30–40s, they''re holding checkout''s connections. Rollback recommended — run Rollback below.'),
        'script:s2:wait'
      );
      update public.rooms r
      set rollback_due_at = coalesce(r.rollback_due_at, r.started_at + interval '23 seconds')
      where r.id = p_room_id
        and r.rollback_due_at is null;
      select * into v_room from public.rooms r where r.id = p_room_id;
    end if;
  end if;

  if v_room.rollback_due_at is not null
     and v_now >= v_room.rollback_due_at
     and v_room.status = 'running' then
    perform private.apply_drill_command(
      p_room_id,
      'rollback',
      'support',
      true,
      'script:auto_rollback',
      '{}'::jsonb
    );
    return;
  end if;

  if v_s1_shared_at is null and v_s2_shared_at is null then
    if v_elapsed >= 25 and v_room.scale_due_at is not null and v_now >= v_room.scale_due_at then
      select exists (
        select 1 from public.events e
        where e.room_id = p_room_id and e.idempotency_key = 'script:scale_execute'
      ) into v_has_scale_execute;

      if not v_has_scale_execute then
        perform private.apply_drill_command(
          p_room_id,
          'scale',
          'infra',
          true,
          'script:scale_execute',
          jsonb_build_object('replicas', 2)
        );
        select * into v_room from public.rooms r where r.id = p_room_id;
      end if;
    end if;

    select exists (
      select 1 from public.events e
      where e.room_id = p_room_id and e.idempotency_key = 'script:scale_execute'
    ) into v_has_scale_execute;

    if v_elapsed >= 26 and v_has_scale_execute then
      perform private.share_bot_clue(p_room_id, 'I3', 'infra', 'script:share:I3');
      perform private.add_script_event(
        p_room_id,
        'bot_message',
        'infra',
        jsonb_build_object('text', 'Infra: Scaling made it worse. Is anyone seeing something we''re not?'),
        'script:i3:message'
      );
    end if;

    if v_elapsed >= 30 then
      perform private.share_bot_clue(p_room_id, 'A2', 'app', 'script:share:A2');
      perform private.add_script_event(
        p_room_id,
        'bot_message',
        'app',
        jsonb_build_object('text', 'App: We did ship a PDF button today, but checkout didn''t change.'),
        'script:a2:message'
      );
    end if;

    if v_elapsed >= 35 and v_room.scenario_state = 'SCALED_WORSE' then
      select exists (
        select 1 from public.events e
        where e.room_id = p_room_id and e.idempotency_key = 'script:restart_execute'
      ) into v_has_restart_execute;

      if not v_has_restart_execute then
        perform private.apply_drill_command(
          p_room_id,
          'restart',
          'app',
          true,
          'script:restart_execute',
          '{}'::jsonb
        );
        update public.rooms r
        set restart_due_at = r.started_at + interval '43 seconds'
        where r.id = p_room_id;
        select * into v_room from public.rooms r where r.id = p_room_id;
      end if;
    end if;
  end if;

  if v_room.status = 'running'
     and v_room.scenario_state = 'RESTART_DIP'
     and v_room.restart_due_at is not null
     and v_now >= v_room.restart_due_at then
    perform private.add_script_event(
      p_room_id,
      'recurrence',
      'app',
      jsonb_build_object('state', coalesce(v_room.restart_prev_state, 'SCALED_WORSE')),
      'script:restart_recurrence'
    );
    perform private.add_script_event(
      p_room_id,
      'bot_message',
      'app',
      jsonb_build_object('text', 'Errors back. Restart bought you a few seconds, then database connections filled up again. Restart didn''t fix the cause. What changed today?'),
      'script:restart_message'
    );
    update public.rooms r
    set scenario_state = coalesce(r.restart_prev_state, 'SCALED_WORSE'),
        restart_due_at = null,
        state_version = r.state_version + 1
    where r.id = p_room_id;
    select * into v_room from public.rooms r where r.id = p_room_id;
  end if;

  if v_elapsed >= 60
     and v_room.status = 'running'
     and v_room.scenario_state not in ('RESOLVED', 'TIMEOUT') then
    perform private.add_script_event(p_room_id, 'timeout', 'support', '{}'::jsonb, 'script:timeout');
    update public.rooms r
    set scenario_state = 'TIMEOUT',
        status = 'ended',
        ended_at = v_now,
        ended_reason = 'TIMEOUT',
        scale_due_at = null,
        rollback_due_at = null,
        restart_due_at = null
    where r.id = p_room_id;
  end if;
end;
$$;

revoke all on function public.run_solo_bot_script(bigint) from public, anon, authenticated;
grant execute on function public.run_solo_bot_script(bigint) to authenticated;

create function public.solo_isolation_proof(p_room_id bigint)
returns integer
language sql
stable
set search_path = ''
as $$
  select count(*)::integer
  from public.clues c
  where c.room_id = p_room_id
    and c.title = 'I2';
$$;

revoke all on function public.solo_isolation_proof(bigint) from public, anon, authenticated;
grant execute on function public.solo_isolation_proof(bigint) to authenticated;

create function public.record_solo_isolation_proof(
  p_room_id bigint,
  p_rows integer
)
returns setof public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_event public.events%rowtype;
  v_now timestamptz := now();
  v_elapsed numeric;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.scenario_id <> 'solo' then
    raise exception 'isolation proof is only available for solo rooms' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.players p
    where p.room_id = p_room_id and p.user_id = v_uid
  ) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  select * into v_event
  from public.events e
  where e.room_id = p_room_id
    and e.idempotency_key = 'script:isolation_proof';

  if found then
    return next v_event;
    return;
  end if;

  if v_room.status <> 'running'
     or v_room.manual_command
     or v_room.scenario_state in ('RESOLVED', 'TIMEOUT')
     or v_room.started_at is null then
    return;
  end if;

  v_elapsed := extract(epoch from (v_now - v_room.started_at));
  if v_elapsed < 12 then
    return;
  end if;

  v_event := private.add_script_event(
    p_room_id,
    'isolation_proof',
    'support',
    jsonb_build_object('clue_key', 'I2', 'rows', p_rows, 'query', 'Support session I2 lookup'),
    'script:isolation_proof'
  );
  return next v_event;
  return;
end;
$$;

revoke all on function public.record_solo_isolation_proof(bigint, integer) from public, anon, authenticated;
grant execute on function public.record_solo_isolation_proof(bigint, integer) to authenticated;

create function public.submit_drill_command(
  p_room_id bigint,
  p_type text,
  p_idempotency_key text,
  p_payload jsonb default '{}'::jsonb
)
returns setof public.events
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_role text;
  v_allowed_keys text[];
  v_event public.events%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  if p_idempotency_key is null or length(btrim(p_idempotency_key)) = 0 then
    raise exception 'idempotency key is required' using errcode = '22023';
  end if;

  if p_type is null or p_type not in ('rollback', 'restart', 'scale') then
    raise exception 'unsupported command type: %', coalesce(p_type, '<null>') using errcode = '22023';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'payload must be a JSON object' using errcode = '22023';
  end if;

  if p_type = 'scale' then
    v_allowed_keys := array['replicas']::text[];
  else
    v_allowed_keys := array[]::text[];
  end if;

  if exists (
    select 1
    from jsonb_object_keys(p_payload) as k(key)
    where not (k.key = any (v_allowed_keys))
  ) then
    raise exception 'payload contains keys not allowed for %', p_type using errcode = '22023';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  select p.role into v_role
  from public.players p
  where p.room_id = p_room_id
    and p.user_id = v_uid;

  if v_role is null then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  select * into v_event
  from public.events e
  where e.room_id = p_room_id
    and e.idempotency_key = p_idempotency_key;

  if found then
    return next v_event;
    return;
  end if;

  if v_room.status <> 'running' then
    raise exception 'room is not running (status=%)', v_room.status using errcode = '55000';
  end if;

  if v_room.scenario_id not in ('solo', 'team') then
    raise exception 'room is not a scenario drill' using errcode = '42501';
  end if;

  v_event := private.apply_drill_command(
    p_room_id,
    p_type,
    v_role,
    false,
    p_idempotency_key,
    p_payload
  );

  return next v_event;
  return;
end;
$$;

revoke all on function public.submit_drill_command(bigint, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.submit_drill_command(bigint, text, text, jsonb) to authenticated;

create function public.finish_drill(p_room_id bigint)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_room
  from public.rooms r
  where r.id = p_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room.scenario_id not in ('solo', 'team') then
    raise exception 'room is not a scenario drill' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.players p
    where p.room_id = p_room_id and p.user_id = v_uid
  ) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  if v_room.status = 'running' then
    update public.rooms r
    set scenario_state = case when r.scenario_state = 'ACTIVE' then 'TIMEOUT' else r.scenario_state end,
        ended_reason = coalesce(nullif(r.scenario_state, 'ACTIVE'), 'TIMEOUT'),
        status = 'ended',
        ended_at = now(),
        scale_due_at = null,
        rollback_due_at = null,
        restart_due_at = null
    where r.id = p_room_id
    returning * into v_room;
  end if;

  return next v_room;
  return;
end;
$$;

revoke all on function public.finish_drill(bigint) from public, anon, authenticated;
grant execute on function public.finish_drill(bigint) to authenticated;
