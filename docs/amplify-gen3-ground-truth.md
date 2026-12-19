# Amplify Gen 3 Ground Truth

이 문서는 실제로 실행해 출력을 확인한 명령만 기록한다. 확인 날짜는 모두 `2026-12-18`이다. 실행하지 않았거나 추정한 내용은 verified로 적지 않는다.

## 1. 배포 시도, Quota, Support API

### Verified commands

| 날짜 | 명령 | 실제 확인 결과 |
|---|---|---|
| 2026-12-18 | `aws amplifygen3 deploy` (preview) | 앱 생성 실패: `You've reached the maximum number of apps for your account.` 앱/배포/URL 생성 없음. Request ID `487e0f3a-bf18-495c-8334-5504ab7e081c`. production 배포는 실행하지 않음. |
| 2026-12-18 | `aws amplifygen3 app list` | `No apps found in this account and region.` |
| 2026-12-18 | `aws amplifygen3 app get --app fogdrill` / `aws amplifygen3 app get` | 둘 다 `App 'fogdrill' not found.` |
| 2026-12-18 | `aws budgets create-budget ...` (`fogdrill-monthly-5`, `fogdrill-monthly-20`) 및 `describe-budgets` / `describe-notifications-for-budget` / `describe-subscribers-for-notification` | 두 예산 생성 확인: `5.0 USD`/월, `20.0 USD`/월, `MONTHLY`, `COST`, `HEALTHY`, `ActualSpend: 0.0`, `ACTUAL > 100%` 이메일 알림 `minkyuthebuilder@gmail.com`. |
| 2026-12-18 | `aws service-quotas list-service-quotas --service-code amplifygen3 --region <region>` | `us-east-2`, `us-east-1`, `us-west-2`, `eu-west-1`에서 `L-437F4782` Max apps `0.0` (default `25.0`). `ap-northeast-2`는 `NoSuchResourceException`. `us-east-2`의 `L-738850BC` Max backends `0.0` (default `2.0`), `L-20CC3CA3` Max branches `0.0` (default `10.0`), `L-57ECCF23` Max concurrent deployments `0.0` (default `5.0`). |
| 2026-12-18 | `aws service-quotas get-aws-default-service-quota --service-code amplifygen3 --quota-code <code> --region us-east-2` | AWS defaults: apps `25.0`, backends `2.0`, branches `10.0`, concurrent deployments `5.0`. |
| 2026-12-18 | `aws service-quotas request-service-quota-increase --region us-east-2 --service-code amplifygen3 --quota-code <code> --desired-value <value>` | Apps desired `5`: default보다 작아 요청 생성 전 거부. Backends desired `5`: request `c2fbf9b9a0da4b5999aad6fbaed0ff2cCj3zlS5j` 생성 후 `NOT_APPROVED`. Branches desired `10`: request `4b01dae5b2f04e83a3eb54ff1248da4eYSxFeRtn` 생성 후 `NOT_APPROVED`. Concurrent deployments desired `2`: default보다 작아 요청 생성 전 거부. 재조회 후 모든 quota는 `0.0` 유지. |
| 2026-12-18 | `aws support describe-services --region us-east-1 --output json` | `SubscriptionRequiredException`: `Amazon Web Services Premium Support Subscription is required to use this service.` Support case 미생성, case ID 없음. |

## 2. RLS Spike 로컬 검증

### 스택과 마이그레이션

| 날짜 | 명령 | 실제 확인 결과 |
|---|---|---|
| 2026-12-18 | `nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &` | local backend image `1.2.1` (`sha256:760a68b281f797d8b518916d68cfd2ca5e664f8bb1f0aa50ecfbd3a037a15f72`) 실행, endpoint `http://localhost:3001`, publishable key `hpk_v1.local`, DB healthy, auth healthy, Next.js dev server ready. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "create fogdrill rls spike schema and rpcs"` | 생성 파일: `migrations/20261218181143_create_fogdrill_rls_spike_schema_and_rpcs.sql`. |
| 2026-12-18 | `aws amplifygen3 local migration apply` (첫 migration) | `applied: 1`, `skipped: 0`, `total: 1`, `not_in_folder: []`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "add command idempotency payload guard clue events and solo room seed"` | 생성 파일: `migrations/20261218184834_add_command_idempotency_payload_guard_clue_events_and_solo_room_seed.sql`. 기존 migration 파일은 수정하지 않음. |
| 2026-12-18 | `aws amplifygen3 local migration apply` (새 migration 추가 후) | `applied: 1`, `skipped: 1`, `total: 2`, `not_in_folder: []`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "add solo bot share rpc"` | 생성 파일: `migrations/20261218191820_add_solo_bot_share_rpc.sql`. 기존 migration 파일은 수정하지 않음. |
| 2026-12-18 | `nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &` (새 migration 추가 후) | `Applied 1 pending migration`, `migrations_applied: 1`; backend/gateway/db/auth healthy, Next.js dev server ready at `http://localhost:3000`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "add team room create and join rpcs"` | 생성 파일: `migrations/20261218200441_add_team_room_create_and_join_rpcs.sql`. 기존 migration 파일은 수정하지 않음. |
| 2026-12-18 | `nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &` (team migration 추가 후) | `Applied 1 pending migration`, `migrations_applied: 1`; backend/gateway/db/auth healthy, Next.js dev server ready at `http://localhost:3000`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "implement scenario v3 seeds bot script and debrief"` | 생성 파일: `migrations/20261218233458_implement_scenario_v3_seeds_bot_script_and_debrief.sql`. 기존 migration 파일은 수정하지 않음. |
| 2026-12-18 | `nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &` (scenario v3 migration 추가 후) | `Applied 1 pending migration`, `migrations_applied: 1`; backend/gateway/db/auth healthy, Next.js dev server ready at `http://localhost:3000`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "merge clue select policies for debrief"` | 생성 파일: `migrations/20261218233927_merge_clue_select_policies_for_debrief.sql`. |
| 2026-12-18 | `aws amplifygen3 local migration apply` (정책 병합 migration) | `applied: 1`, `skipped: 5`, `total: 6`, `not_in_folder: []`. |
| 2026-12-18 | `aws amplifygen3 local migration create --description "fix review defects in v3 server logic"` | 생성 파일: `migrations/20261219015034_fix_review_defects_in_v3_server_logic.sql`. |
| 2026-12-18 | `nohup aws amplifygen3 local run > /tmp/fogdrill-local-run.log 2>&1 &` (리뷰 수정 migration 추가 후) | `Applied 1 pending migration`, `migrations_applied: 1`; backend/gateway/db/auth healthy, Next.js dev server ready. |
| 2026-12-18 | `aws amplifygen3 local db lint --level warning --schema public,private --output json` | `[]` (finding 없음). |
| 2026-12-18 | `aws amplifygen3 local db lint --level performance --schema public,private --output json` | `[]` (finding 없음; 단서 SELECT 정책은 단일 정책으로 병합). |

새 migration에 반영한 내용:

- `events.idempotency_key` 추가, `(room_id, idempotency_key)` unique 제약, 빈 키 금지 check.
- `submit_command(p_room_id, p_type, p_idempotency_key, p_payload)`: `rooms.status = 'running'` 검사, 같은 방·같은 key 재전송 시 기존 event 반환, command별 payload key whitelist (`scale`: `replicas`만, `rollback`/`restart`: 빈 payload만).
- `share_clue`: 최초 공유 성공 시 방 잠금/seq 규칙으로 `type='clue_shared'`, `payload={"clue_id": <id>}` event 추가. 단서 제목/본문은 payload에 넣지 않음.
- `create_solo_room(p_user_id)`: authenticated 사용자 본인만 호출 가능, 방(`status='running'`, `time_scale=8`), 사람 1명(`infra`) + 봇 2명(`user_id NULL`, `app`/`support`), 단서 6개와 `revealed_at = started_at + (reveal_offset_seconds / 8)` 계산. 봇 저장을 위해 `players.user_id` nullable로 변경.
- `run_solo_bot_shares(p_room_id)`: authenticated 방 멤버만 호출 가능하고 solo 방에만 허용. 방 행을 잠근 뒤 `started_at` 기준 app 15초/support 30초가 지난 공개 봇 단서를 실제로 `shared_at`/`shared_by='bot:<role>'`로 갱신하고 `clue_shared` event를 기록함. 재호출 시 이미 공유된 단서는 건너뛰어 idempotent함.
- `players (room_id, role)` unique 제약 추가: 한 방에서 같은 역할을 두 명이 차지할 수 없음.
- `create_room(p_user_id, p_role)`: authenticated 본인만 호출 가능, 6자리 대문자/숫자 코드 생성, `scenario_id='team'`, `status='waiting'`, `time_scale=1`, `started_at=NULL`로 방 생성. 생성자를 선택 역할로 등록하고 솔로와 같은 플레이스홀더 단서 6개를 오프셋 `0/480/800/1600`초(8분 기준), `revealed_at=NULL`로 시드함.
- `join_room(p_code, p_user_id, p_role)`: 코드로 team 방을 찾고 잘못된 코드·이미 참가한 사용자·중복 역할·waiting이 아닌 방을 거부함. 세 번째 참가자가 들어오면 `status='running'`, `started_at=now()`로 전환하고 모든 단서의 `revealed_at = started_at + reveal_offset_seconds / time_scale`을 계산함. waiting 상태에서는 기존 clues RLS(`revealed_at IS NOT NULL AND revealed_at <= now()`)로 단서가 0행 보임.
- 시나리오 v3 단서 시드: 기존 플레이스홀더를 제거하고 `I1/I2/I3/A1/A2/A3/S1/S2` 8개로 교체. 오프셋은 `0/80/176/0/112/144/48/112`초(8분 기준)이며 솔로는 `÷8`, 3인은 `time_scale=1`. S1에는 카드 데이터(`Clicked Download Statement: 9 of 12 callers`, `Repeat clicks per caller: 3–5×`)를 `card` jsonb로 저장.
- `create_solo_room`: 사람 역할을 `support`, 봇을 `infra`/`app`으로 변경.
- `run_solo_bot_script`: solo 방에서 3초 A1 공유, 4초 I1 공유, 8초 SCALE 예고(25초 실행), 12초 격리 증명, 14초 S2 공개, S1 공유 시 A2/A3/rollback 분기, S2만 공유 시 18초 Wait/23초 auto rollback, 미공유 시 25초 scale·26초 I3·30초 A2·35초 restart·43초 재발·60초 TIMEOUT을 서버에서 기록.
- `solo_isolation_proof`는 SECURITY INVOKER로 실제 Support 세션 RLS에서 I2 조회 행 수를 반환하고, `record_solo_isolation_proof`가 그 결과를 events에 기록. `submit_drill_command`는 명령 결과(RESOLVED/SCALED_WORSE/RESTART_DIP)와 manual command 취소를 반영. 종료된 방은 단일 RLS 정책으로 멤버에게만 debrief 단서 표를 허용.
- 리뷰 수정 migration: 레거시 `run_solo_bot_shares`/`submit_command` DROP, `share_clue` running 상태 검사, `finish_drill` solo 60초/team 480초 경과 검사 및 timeout event 기록, `record_solo_isolation_proof(p_room_id)` SECURITY INVOKER가 I2(0행)와 공개 S1 양성 대조(1행)를 서버에서 직접 세어 기록, manual_command에서도 봇 공유/반응/격리 증명 유지, S2 경로 `v_now+5s` rollback/scale 취소, auto rollback actor `app`, restart 재발 이벤트 키 고유화, `run_team_drill_timers` 추가.

### Data API RLS / RPC 테스트

| 날짜 | 명령 | 실제 확인 결과 |
|---|---|---|
| 2026-12-18 | `node --check scripts/rls-spike-test.mjs` | syntax 오류 없음. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (초기 RLS spike) | case manifest: 11 positive + 14 negative. Data API 실행 결과 **25/25 passed**. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (idempotency/payload/clue_shared/solo 확장 후) | case manifest: 14 positive + 17 negative. Data API 실행 결과 **31/31 passed**. 상태 검사, idempotency 재전송, command별 payload whitelist, `clue_shared` event, `create_solo_room` 권한/시드/공개 시간 계산을 실제 로컬 Data API로 확인. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (solo bot share RPC 추가 후) | case manifest: 15 positive + 19 negative. Data API 실행 결과 **34/34 passed**. `run_solo_bot_shares`가 15초/30초 기준으로 봇 단서를 실제 공유하고 event를 한 번만 기록하며 outsider/anon/non-solo 방 호출을 거부하는 것을 확인. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (3인 room RPC 추가 후) | case manifest: 17 positive + 22 negative. Data API 실행 결과 **39/39 passed**. `create_room`/`join_room`의 코드·역할·대기 상태·3명 시작·단서 공개 시간·본인 역할 단서 가시성 및 중복 역할/잘못된 코드/대기 중 0행/가득 찬 방 거부를 확인. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (시나리오 v3 반영 후) | case manifest: 19 positive + 22 negative. Data API 실행 결과 **41/41 passed**. v3 8단서 시드, Support 격리 증명 0행, 종료 방 debrief RLS(멤버만 전체 단서/outsider 0행), `submit_drill_command` rollback 종료를 확인. |
| 2026-12-18 | `node scripts/rls-spike-test.mjs` (리뷰 수정 반영 후) | case manifest: 22 positive + 25 negative. Data API 실행 결과 **47/47 passed**. finish_drill 시간 제한/timeout event, 레거시 RPC DROP, share_clue running 검사, 서버 측 I2=0/S1=1 격리 증명, S2 늦은 공유/rollback actor app, manual_command 분기/restart 키 고유화, team restart recurrence를 확인. |
| 2026-12-18 | `aws amplifygen3 local db query "select (select count(*) from public.rooms) as rooms, (select count(*) from public.players) as players, (select count(*) from public.clues) as clues, (select count(*) from public.events) as events, (select count(*) from auth.\"user\") as auth_users" --output json` | 테스트 정리 후 `rooms=0, players=0, clues=0, events=0, auth_users=0`. |
| 2026-12-18 | `aws amplifygen3 local db query "select relname, relrowsecurity from pg_class where relnamespace = 'public'::regnamespace and relname in ('rooms','players','clues','events') order by relname" --output json` | `rooms`, `players`, `clues`, `events` 모두 `relrowsecurity: true`. |
| 2026-12-18 | `npm run lint` | eslint finding 없음, exit 0. |
| 2026-12-18 | `aws amplifygen3 local stop` | `Stopped the frontend dev server` 확인, backend container `amplify_fogdrill-2ef36a` 중지 응답. |
| 2026-12-18 | `aws amplifygen3 local status` | `local: exited`, `services: not running`, `mail: not running`. |

- `scripts/rls-spike-test.mjs`의 fixture 생성/정리만 `service_role` SigV4 admin 클라이언트(스크립트 전용)로 수행했다. RLS/RPC 검증은 각 테스트 사용자와 `anon` Data API 클라이언트로 수행했다.

### 검증한 테스트 케이스 목록

**Positive (22)**

1. rooms: 방 멤버는 자기 방을 SELECT할 수 있다.
2. players: 같은 방 멤버는 서로의 players 행을 SELECT할 수 있다.
3. players: 멤버는 자기 `display_name`만 UPDATE할 수 있다.
4. clues: 멤버는 자신의 역할이면서 `revealed_at <= now()`인 단서만 SELECT할 수 있다.
5. clues: `share_clue`는 공개 시간이 지난 자기 역할 단서를 공유할 수 있다.
6. clues: `share_clue`는 이미 공유된 단서에 대해 idempotent하다 (`shared_at`/`shared_by` 유지).
7. clues: 최초 `share_clue` 성공 시 `clue_shared` event가 `payload={"clue_id":...}`로 추가되고 제목/본문은 포함되지 않는다.
8. clues: 공유된 단서는 다른 역할의 같은 방 멤버에게도 SELECT된다.
9. events: 멤버는 `submit_drill_command`로 이벤트를 추가할 수 있고 `actor_role`은 요청 payload가 아니라 players.role에서 파생된다.
10. events: 서로 다른 actor_role의 명령은 `seq`가 순차 증가하고 `scale`의 `replicas` payload가 허용된다.
11. events: 같은 `p_idempotency_key` 재전송은 새 event 없이 기존 event를 반환한다.
12. events: 동시 명령 6개가 방 행 잠금으로 직렬화되어 seq가 중복 없이 연속되고 `state_version`이 정확히 증가한다.
13. events: 방 멤버는 해당 방의 event 로그를 SELECT할 수 있다.
14. solo room: `create_solo_room`은 `time_scale=8`, Support 사람 1명 + infra/app 봇 2명, v3 8단서와 `revealed_at`을 시드한다.
15. solo room: `run_solo_bot_script`는 5초 시점에 A1/I1을 공유하고 재호출해도 event를 중복 기록하지 않는다.
16. team room: `create_room`은 6자리 코드, `waiting`, `time_scale=1`, 생성자 역할, v3 8개 숨김 단서를 시드한다.
17. team room: 세 번째 `join_room`이 방을 `running`으로 전환하고 `revealed_at`을 시작 시점 기준으로 계산하며 각자 본인 역할의 공개 단서만 본다.
18. scenario v3: 서버 격리 증명이 I2=0/S1=1 양성 대조를 기록하고, solo 60초 미만 finish를 거부하며, 종료 시 timeout event 기록 후 멤버만 debrief를 본다(outsider 0행).
19. scenario v3: `submit_drill_command` rollback은 이벤트를 기록하고 방을 `ended`/`RESOLVED`로 전환한다.
20. scenario v3: 23초 이후 S2 공유는 scale을 취소하고 `v_now+5s` rollback을 예약하며 auto rollback actor는 `app`이다.
21. scenario v3: manual_command에서도 봇 공유/반응/격리 증명이 동작하고 수동 restart 재발 키가 고유하다.
22. scenario v3: 3인 방 restart 재발이 `run_team_drill_timers`로 두 번 고유 키로 처리된다.

**Negative (25)**

1. rooms: 다른 방의 outsider는 해당 방을 SELECT할 수 없다 (`[]`).
2. players: outsider는 다른 방 players를 SELECT할 수 없다 (`[]`).
3. players: 멤버는 자신의 `role`을 변경할 수 없다.
4. players: outsider는 다른 방 players 행을 INSERT할 수 없다.
5. clues: outsider는 다른 방 clues를 SELECT할 수 없다 (`[]`).
6. clues: `share_clue`는 다른 역할의 미공유 단서를 거부한다.
7. clues: `share_clue`는 아직 공개되지 않은 자기 역할 단서를 거부한다.
8. clues: 직접 UPDATE로 `shared_at`/`shared_by`를 위조할 수 없다.
9. events: `rooms.status`가 `running`이 아니면 `submit_drill_command`를 거부한다.
10. events: 허용되지 않은 command type은 거부된다.
11. events: 비멤버 및 anon은 `submit_drill_command`를 호출할 수 없다.
12. events: JSON object가 아닌 payload는 거부된다.
13. events: command별 payload 허용 키를 위반하거나 `actor_role`을 payload로 위조하려는 요청은 거부된다.
14. events: outsider는 다른 방 events를 SELECT할 수 없다 (`[]`).
15. events: 클라이언트의 직접 events INSERT/UPDATE/DELETE는 거부된다.
16. defense in depth: admin/service_role 경로에서도 trigger가 players.role 변경, clues 공유 필드 위조, events UPDATE를 차단한다.
17. solo room: `create_solo_room`은 다른 사용자 id 또는 signed-out 호출을 거부한다.
18. solo room: `run_solo_bot_script`는 outsider 및 anon 호출을 거부한다.
19. solo room: `run_solo_bot_script`는 solo가 아닌 방 호출을 거부한다.
20. team room: `join_room`은 중복 역할과 잘못된 방 코드를 거부한다.
21. team room: waiting 상태의 방 단서는 멤버에게도 0행으로 보인다.
22. team room: `join_room`은 이미 가득 차 `running`인 방 참가를 거부한다.
23. clues: `share_clue`는 `rooms.status`가 `running`이 아니면 거부한다.
24. scenario v3: `finish_drill`은 team 480초 미만 종료를 거부한다.
25. scenario v3: 레거시 `run_solo_bot_shares`와 `submit_command` RPC 호출이 거부된다.

### 솔로/3인 모드 UI 로컬 E2E

| 날짜 | 명령 | 실제 확인 결과 |
|---|---|---|
| 2026-12-18 | `npm run lint` | eslint finding 없음, exit 0. |
| 2026-12-18 | `npm run build` | Next.js production build 성공, TypeScript 통과, `/` static prerender 확인. |
| 2026-12-18 | Playwright headless Chromium으로 `http://localhost:3000` 솔로 1판 실행 (일회성 `/tmp/opencode/solo-ui-check.mjs`) | 회원가입/로그인 후 `60초 솔로 드릴 시작`, 내 단서 `팀에 공유`, rollback/restart/scale 명령 제출(idempotency key 생성), app 봇 15초/support 봇 30초 서버 공유 표시, 60초 후 결과 화면에서 공유 지연 및 `Not shared` 표시, RLS 증명 패널 `0 rows` 확인. 390px 모바일 viewport에서 가로 overflow 없음, console/page error 없음. |
| 2026-12-18 | Playwright headless Chromium 3개 격리 browser context(브라우저 프로필)로 `http://localhost:3000` 3인 1판 전체 실행 (일회성 `/tmp/opencode/team-ui-check.mjs`) | infra가 `3인 드릴 만들기`로 6자리 코드 방 생성, app/support가 코드로 참가, waiting 화면 참가자 폴링 후 3명째에 3개 화면 모두 자동으로 8분 드릴 전환. 각자 본인 역할 즉시 단서 1개만 보고 타 역할 미공유 단서는 보지 못함. app이 `팀에 공유` 후 infra/support 화면에 `Solo App 1` 표시, infra rollback 이벤트 전파, 8분 후 세 화면 모두 `8분 드릴 결과`, infra 지연 단서 `Not shared`, RLS 증명 `0 rows` 확인. 390px 모바일에서 가로 overflow 없음, 3개 페이지 console/page error 없음. |
| 2026-12-18 | Playwright headless Chromium으로 3인 모드 변경 후 솔로 1판 회귀 실행 | 솔로 60초 드릴 전체 흐름과 결과/RLS 증명 `0 rows` 재확인, console/page error 없음. |
| 2026-12-18 | Playwright headless Chromium으로 시나리오 v3 솔로 3경로 실행 (일회성 `/tmp/opencode/v3-solo-check.mjs`) | ① S1 빠른 공유 후 사용자 Rollback → 결과 제목 `The PDF That Broke Checkout`, 지연 메인 `Shared within 2 seconds`, 뱃지 없음, scale 비유 없음. ② S2만 공유 → App Noted/Wait 후 자동 Rollback, `Not shared before the drill ended.`, S1 미공유 rollback 뱃지 표시. ③ 미공유 → 25초 scale/26초 I3/30초 A2/35초 restart/43초 재발/60초 TIMEOUT, scale 비유 추가, 뱃지 없음. 세 경로 모두 접힌 단서 표·CPU 문구·격리 증명 표·`0 rows` 확인, S1 경로 390px 가로 overflow 없음, console/page error 없음. |
| 2026-12-18 | Playwright headless Chromium 3개 격리 browser context로 시나리오 v3 3인 시드 smoke 실행 (일회성 `/tmp/opencode/v3-team-check.mjs`) | 3인 방 생성/참가 후 infra 화면에 `I1`, app 화면에 `A1`, support 화면에는 시작 시 공개 단서 없음(추후 S1/S2) 확인. app이 A1을 공유하자 infra/support 화면에 `A1` 표시, console/page error 없음. |
| 2026-12-18 | Playwright headless Chromium으로 리뷰 수정 후 솔로 5경로 완주 실행 (일회성 `/tmp/opencode/review-fixes-check.mjs`) | ① S1 빠른 공유/Rollback, ② S2만 공유/자동 Rollback, ③ 미공유/TIMEOUT, ④ 수동 Restart 후 재발 메시지/60초 TIMEOUT, ⑤ 23초 이후 S2 늦은 공유→scale 취소/`Rollback in Xs`/자동 Rollback까지 완주. 결과 화면에서 구버전 RLS 증명 패널 제거, Database isolation test 표에 I2(0)와 S1 양성 대조(1) 행 표시 확인. S1 경로 390px 가로 overflow 없음, console/page error 없음. |
| 2026-12-18 | Playwright 3개 격리 browser context로 3인 역할 문구 smoke 실행 | infra/app/support 화면에서 각각 `As infra/app/support, you approve the team's action.` 문구 확인. |
| 2026-12-18 | `aws amplifygen3 local backend user delete --email <ui-test-email> --yes` 및 테스트 방 삭제 후 DB count 재확인 | 리뷰 수정 UI E2E 테스트 사용자/방 정리 후 `rooms=0, players=0, clues=0, events=0, auth_users=0`. |
| 2026-12-18 | `aws amplifygen3 local stop` / `aws amplifygen3 local status` | frontend dev server 중지, `local: exited`, `services: not running`, `mail: not running`. |

## 3. 실행하지 않았거나 검증하지 않은 것

- `aws amplifygen3 deploy` 재시도 및 production 배포: 실행하지 않음.
- AWS Support case 생성: Support API가 `SubscriptionRequiredException`으로 차단되어 실행/검증하지 않음. 사용자가 언급한 Support case `179761689900151`의 생성/상태는 이 문서에서 검증하지 않음.
- 배포된 backend에 대한 `scripts/rls-spike-test.mjs` 실행: 실행하지 않음.
- 배포된 환경에서의 솔로/3인 모드 UI E2E: 실행하지 않음. 로컬 스택에서만 확인함.
