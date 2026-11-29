# Engineering records and task recovery

**Effective: 2026-11-28T19:26:13-05:00 (America/Toronto).** Documentation location changes only. The complete development workflow, safety, ownership, review, integration and release requirements remain in [AGENTS.md](../AGENTS.md).

| Record | Authoritative destination |
|---|---|
| Public-safe durable specs, research, architecture, decisions, operating instructions | Existing repository docs |
| Restricted Forge records and retained private source imports | [Private Forge index](https://github.com/KennyG1990/Dev/blob/main/docs/projects/x4-forge/README.md) |
| Active task objective, acceptance, status, owner, next actor, checkpoint | Its owning [Forge issue](https://github.com/KennyG1990/X4_Forge/issues) or mapped private issue |
| Implementation/review/verification evidence | Relevant commits, reviews, CI and test records linked from the owning issue |
| Human progress view | [Notion hub](https://app.notion.com/p/3ad4618ed15b81408777e434a7f4a888), maintained by the documentation agent |

## Start or resume

A Git checkout does not fetch Issues or Project data. Retrieve the issue with GitHub tools, its browser URL, or:

```sh
gh issue list --repo KennyG1990/X4_Forge --state open
gh issue view <number> --repo KennyG1990/X4_Forge --comments
gh issue list --repo KennyG1990/Dev --state open --search "Forge"
gh issue view 2 --repo KennyG1990/Dev --comments
```

Read the short recovery summary, subsequent comments and linked governing spec. It must expose objective, current status, owner/next actor, branch/commit, completed work, verification, blockers/unresolved choices, next concrete action and evidence links. Preserve existing active claims. Never use a stale file or older timestamp alone to take ownership or claim completion.

The initial private active-task mapping is [UI-P8 → Dev #2](https://github.com/KennyG1990/Dev/issues/2). Other existing public issue owners retain their identity. [Dev #1](https://github.com/KennyG1990/Dev/issues/1) records exact migration coverage and pending sources; source-specific pending records stay accessible under the recorded transition rules.

## Record work once

The plan, baseline, reconciliation, implementation, validation, review, close, handoff and AAR obligations still apply. Put current task state in its one issue; put durable knowledge in docs; link evidence instead of copying it into multiple ledgers. Keep status distinctions (proposed/approved/implemented/tested/deployed/verified) and each project's evidence limits.

`HANDOFF.md`, `SESSION-HANDOFF.md`, `BACKLOG.md`, `ROADMAP.md` and older onboarding/workflow files retain historical material. Their banners remove current-state authority; do not resume work from an archived claim.

## Notion maintenance

Development agents maintain GitHub engineering records. The documentation-maintenance role updates only clearly designated Notion managed sections, with source links and last synchronization time. Human edits/new ideas are input to reconcile, never blanket authorization or a reason to overwrite a newer GitHub checkpoint. Pending legacy descendants remain source-specific until reconciled.

Recurring synchronization and agent adoption are verified separately; consult [the migration checkpoint](https://github.com/KennyG1990/Dev/issues/1). A published instruction alone proves neither.
