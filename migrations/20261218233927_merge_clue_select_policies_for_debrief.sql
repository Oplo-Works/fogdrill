-- Merge clue SELECT policies into one scoped policy so debrief access does not
-- create multiple permissive policies on the same table.

drop policy clues_select_debrief_ended_room on public.clues;
drop policy clues_select_revealed_role_or_shared on public.clues;

create policy clues_select_revealed_role_shared_or_debrief on public.clues
for select to authenticated
using (
  private.is_room_member(room_id)
  and (
    exists (
      select 1
      from public.rooms r
      where r.id = room_id
        and r.status = 'ended'
    )
    or (
      revealed_at is not null
      and revealed_at <= now()
      and (
        role = private.current_player_role(room_id)
        or shared_at is not null
      )
    )
  )
);
