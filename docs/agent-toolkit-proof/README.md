# Agent Toolkit proof

## Skill install

- Date: 2026-12-18
- Command: `npx skills add aws/agent-toolkit-for-aws/skills --skill aws-amplify`
- Installed to: `.agents/skills/aws-amplify` (`SKILL.md` + `references/`)

## Build environment

- Build agent: OpenCode on WSL2 Ubuntu
- AWS CLI: `2.44.3`
- AWS region: `us-east-2`

## Skill usage in this build

- Used `.agents/skills/aws-amplify/references/getting-started.md` and `backend-auth-grants-rls.md` as the basis for the Next.js + Amplify Gen 3 scaffold, the RLS schema, and RPC design.
- Scaffold build record: `docs/agent-toolkit-proof/2026-12-18-scaffold-log.md`.

## Major commits

| Milestone | Commit |
|---|---|
| Install aws-amplify skill | `7d45645` |
| Scaffold Next.js app with Amplify Gen 3 config | `c4efe88` |
| Local RLS spike migration and Data API tests | `e430022` |
| Solo drill UI and server-side bot sharing | `2a8f0a4` |
| Three-player drill rooms and UI | `cc30709` |
| Scenario v3 checkout crisis | `4598db6` |
| Scenario v3 review fixes | `d788e60` |

## Deployment status

- Amplify Gen 3 deployment is blocked because the account's Amplify Gen 3 quota is `0`.
- An AWS Support case is in progress for the quota/deployment block.
- Deployment has not succeeded. When deployment succeeds, add the deployment URL and build/deploy logs to this file.
