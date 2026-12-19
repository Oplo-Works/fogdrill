-- Review fixes: server-side isolation proof, elapsed-time finish guard,
-- legacy RPC removal, status guard on share_clue, and bot branch corrections.

drop function if exists public.run_solo_bot_shares(bigint);
drop function if exists public.submit_command(bigint, text, jsonb);
drop function if exists public.submit_command(bigint, text, text, jsonb);
drop function if exists public.solo_isolation_proof(bigint);
drop function if exists public.record_solo_isolation_proof(bigint, integer);

create or replace function public.share_clue(p_clue_id bigint)
returns setof public.clues
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room_id bigint;
  v_room_status text;
  v_role text;
  v_seq bigint;
  v_clue public.clues%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select c.room_id into v_room_id
  from public.clues c
  where c.id = p_clue_id;

  if v_room_id is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  select r.status into v_room_status
  from public.rooms r
  where r.id = v_room_id
  for update;

  if not found then
    raise exception 'room not found' using errcode = 'P0002';
  end if;

  if v_room_status <> 'running' then
    raise exception 'room is not running (status=%)', v_room_status using errcode = '55000';
  end if;

  select p.role into v_role
  from public.players p
  where p.room_id = v_room_id
    and p.user_id = v_uid;

  if v_role is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  select * into v_clue
  from public.clues c
  where c.id = p_clue_id
  for update;

  if not found then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  if v_clue.revealed_at is null or v_clue.revealed_at > now() then
    raise exception 'clue is not revealed yet' using errcode = 'P0001';
  end if;

  if v_clue.role <> v_role and v_clue.shared_at is null then
    raise exception 'clue not found or not accessible' using errcode = '42501';
  end if;

  if v_clue.shared_at is null then
    perform set_config('app.share_clue', 'on', true);
    update public.clues c
    set shared_at = now(), shared_by = v_uid
    where c.id = p_clue_id
    returning * into v_clue;
    perform set_config('app.share_clue', 'off', true);

    select e.seq into v_seq
    from public.events e
    where e.room_id = v_room_id
    order by e.seq desc
    limit 1;

    v_seq := coalesce(v_seq, 0) + 1;

    insert into public.events (room_id, seq, type, actor_role, payload)
    values (
      v_room_id,
      v_seq,
      'clue_shared',
      v_role,
      jsonb_build_object('clue_id', p_clue_id)
    );
  end if;

  return next v_clue;
  return;
end;
$$;

revoke all on function public.share_clue(bigint) from public, anon, authenticated;
grant execute on function public.share_clue(bigint) to authenticated;

create or replace function private.apply_drill_command(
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

  if v_room.scenario_id in ('solo', 'team') then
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
          restart_due_at = null,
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
  else
    update public.rooms r
    set state_version = r.state_version + 1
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

revoke all on function private.apply_drill_command(bigint, text, text, boolean, text, jsonb)
  from public, anon, authenticated;

create or replace function public.submit_drill_command(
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

revoke all on function public.submit_drill_command(bigint, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.submit_drill_command(bigint, text, text, jsonb)
  to authenticated;

create or replace function public.run_solo_bot_script(p_room_id bigint)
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
  v_restart_count integer;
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

  if v_elapsed >= 3 then
    perform private.share_bot_clue(p_room_id, 'A1', 'app', 'script:share:A1');
  end if;
  if v_elapsed >= 4 then
    perform private.share_bot_clue(p_room_id, 'I1', 'infra', 'script:share:I1');
  end if;

  if v_elapsed >= 8 and v_s1_shared_at is null and not v_room.manual_command then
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
      if not v_room.manual_command then
        update public.rooms r
        set rollback_due_at = coalesce(r.rollback_due_at, v_now + interval '5 seconds')
        where r.id = p_room_id
          and r.rollback_due_at is null;
        select * into v_room from public.rooms r where r.id = p_room_id;
      end if;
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

      update public.rooms r
      set scale_due_at = null
      where r.id = p_room_id;
      select * into v_room from public.rooms r where r.id = p_room_id;

      if not v_room.manual_command then
        update public.rooms r
        set rollback_due_at = coalesce(r.rollback_due_at, v_now + interval '5 seconds')
        where r.id = p_room_id
          and r.rollback_due_at is null;
        select * into v_room from public.rooms r where r.id = p_room_id;
      end if;
    end if;
  end if;

  if not v_room.manual_command
     and v_room.rollback_due_at is not null
     and v_now >= v_room.rollback_due_at
     and v_room.status = 'running' then
    perform private.apply_drill_command(
      p_room_id,
      'rollback',
      'app',
      true,
      'script:auto_rollback',
      '{}'::jsonb
    );
    return;
  end if;

  if v_s1_shared_at is null and v_s2_shared_at is null then
    if not v_room.manual_command
       and v_elapsed >= 25
       and v_room.scale_due_at is not null
       and v_now >= v_room.scale_due_at then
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

    if v_elapsed >= 26 then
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

    if not v_room.manual_command
       and v_elapsed >= 35
       and v_room.scenario_state = 'SCALED_WORSE' then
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
    select count(*)::integer into v_restart_count
    from public.events e
    where e.room_id = p_room_id
      and e.type = 'restart';

    perform private.add_script_event(
      p_room_id,
      'recurrence',
      'app',
      jsonb_build_object('state', coalesce(v_room.restart_prev_state, 'SCALED_WORSE')),
      'script:restart_recurrence:' || v_restart_count
    );
    perform private.add_script_event(
      p_room_id,
      'bot_message',
      'app',
      jsonb_build_object('text', 'Errors back. Restart bought you a few seconds, then database connections filled up again. Restart didn''t fix the cause. What changed today?'),
      'script:restart_message:' || v_restart_count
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

create function public.run_team_drill_timers(p_room_id bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_now timestamptz := now();
  v_restart_count integer;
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

  if v_room.scenario_id <> 'team' then
    raise exception 'team timers are only available for team rooms' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.players p
    where p.room_id = p_room_id and p.user_id = v_uid
  ) then
    raise exception 'not a member of this room' using errcode = '42501';
  end if;

  if v_room.status <> 'running'
     or v_room.scenario_state in ('RESOLVED', 'TIMEOUT')
     or v_room.started_at is null then
    return;
  end if;

  if v_room.scenario_state = 'RESTART_DIP'
     and v_room.restart_due_at is not null
     and v_now >= v_room.restart_due_at then
    select count(*)::integer into v_restart_count
    from public.events e
    where e.room_id = p_room_id
      and e.type = 'restart';

    perform private.add_script_event(
      p_room_id,
      'recurrence',
      'app',
      jsonb_build_object('state', coalesce(v_room.restart_prev_state, 'SCALED_WORSE')),
      'script:restart_recurrence:' || v_restart_count
    );
    perform private.add_script_event(
      p_room_id,
      'bot_message',
      'app',
      jsonb_build_object('text', 'Errors back. Restart bought you a few seconds, then database connections filled up again. Restart didn''t fix the cause. What changed today?'),
      'script:restart_message:' || v_restart_count
    );
    update public.rooms r
    set scenario_state = coalesce(r.restart_prev_state, 'SCALED_WORSE'),
        restart_due_at = null,
        state_version = r.state_version + 1
    where r.id = p_room_id;
  end if;
end;
$$;

revoke all on function public.run_team_drill_timers(bigint) from public, anon, authenticated;
grant execute on function public.run_team_drill_timers(bigint) to authenticated;

create function private.record_solo_isolation_proof(
  p_room_id bigint,
  p_i2_rows integer,
  p_s1_rows integer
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
    jsonb_build_object(
      'clue_key', 'I2',
      'rows', p_i2_rows,
      'positive_control_clue_key', 'S1',
      'positive_control_rows', p_s1_rows,
      'query', 'Support session isolation lookup'
    ),
    'script:isolation_proof'
  );
  return next v_event;
  return;
end;
$$;

revoke all on function private.record_solo_isolation_proof(bigint, integer, integer)
  from public, anon;
grant execute on function private.record_solo_isolation_proof(bigint, integer, integer)
  to authenticated;

create function public.record_solo_isolation_proof(p_room_id bigint)
returns setof public.events
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_i2_rows integer;
  v_s1_rows integer;
begin
  select count(*)::integer into v_i2_rows
  from public.clues c
  where c.room_id = p_room_id
    and c.title = 'I2';

  select count(*)::integer into v_s1_rows
  from public.clues c
  where c.room_id = p_room_id
    and c.title = 'S1';

  return query
  select *
  from private.record_solo_isolation_proof(p_room_id, v_i2_rows, v_s1_rows);
end;
$$;

revoke all on function public.record_solo_isolation_proof(bigint) from public, anon, authenticated;
grant execute on function public.record_solo_isolation_proof(bigint) to authenticated;

create or replace function public.finish_drill(p_room_id bigint)
returns setof public.rooms
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid text := (select auth.uid());
  v_room public.rooms%rowtype;
  v_elapsed numeric;
  v_required integer;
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
    if v_room.started_at is null then
      raise exception 'room has not started' using errcode = '55000';
    end if;

    v_elapsed := extract(epoch from (now() - v_room.started_at));
    v_required := case when v_room.scenario_id = 'solo' then 60 else 480 end;

    if v_elapsed < v_required then
      raise exception 'drill has not reached its time limit' using errcode = '55000';
    end if;

    perform private.add_script_event(
      p_room_id,
      'timeout',
      'support',
      '{}'::jsonb,
      'script:timeout'
    );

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
