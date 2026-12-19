# FogDrill

Facilitator-free incident drill with role-isolated clues (Postgres RLS) and measured information-sharing delay. Built on AWS Amplify Gen 3.

## Scenario v3

**Friday Checkout Crisis → The PDF That Broke Checkout**

- **Subtitle:** One in three checkouts is failing. Your team has 60 seconds to find out why.
- **Goal:** You're Support. Share what matters and guide your team's response. Your clues are visible only to you.
- **Start:** Checkout failure rate 34%, first report 2:06 PM.
- **Cause:** The v2.14 Download Statement (PDF) release holds one database connection per request while waiting on an external PDF provider. The provider slowed to 30–40 seconds; PDF and checkout share the same 4 × 20 = 80 app connection pool inside a 100-connection database.
- **Clues:** `I1–I3`, `A1–A3`, `S1–S2` seeded with 8-minute-base offsets `0/80/176/0/112/144/48/112` seconds; solo divides by 8, 3-player uses `time_scale=1`.
- **Solo:** Support role, with server-side Infra/App bot shares, commands, branch reactions, isolation proof, rollback countdown, and timeout.
- **3-player:** Create a room with a 6-character code or join with a code and role; the drill starts when all three roles are filled.

## RLS and Data API structure

- Browser data access goes through `@aws-amplifygen3/backend-client-js` against the Amplify Gen 3 Data API and Auth.
- `rooms`, `players`, `clues`, and `events` have RLS enabled in `migrations/`.
- Room members can read their own room and players. Clues are visible only to the matching role after `revealed_at`, or once shared; ended rooms expose a member-only debrief.
- Writes go through scoped RPCs: `create_solo_room`, `create_room`, `join_room`, `share_clue`, `submit_drill_command`, `run_solo_bot_script`, `run_team_drill_timers`, `record_solo_isolation_proof`, and `finish_drill`.
- `record_solo_isolation_proof` is SECURITY INVOKER: it counts I2 (expected 0) and the revealed S1 positive control (expected 1) under the caller's RLS before the server records the result.
- Legacy `run_solo_bot_shares` and `submit_command` RPCs are removed.

## Local development

```bash
nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &
aws amplifygen3 local status
node scripts/rls-spike-test.mjs
npm run lint
npm run build
```

Open `http://localhost:3000` (the local stack applies pending migrations and starts the Next.js dev server).

Stop without deleting local data:

```bash
aws amplifygen3 local stop
```

Never commit `.secrets/` or `amplify.local.json`. Production deployment requires explicit approval.
