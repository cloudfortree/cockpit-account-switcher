# cockpit-account-switcher

[简体中文](README.md) | **English**

An Agent Skill and zero-dependency Node.js CLI built on the local loopback WebSocket automation protocol of `Cockpit-Tools`. When automatic rotation is authorized by the user and included periodic plan quota reaches 0%, it performs active-session drain checks, single-step account switching, in-place restart of running desktop clients, credential reload guidance, and unfinished-task recovery—while strictly isolating non-plan `Credits` (paid, AI, overage balances, and reset cards).

> [!IMPORTANT]
> **Verification Scope**
>
> Based on the maintainer's live testing records, **only `codex` has completed end-to-end live verification** (covering local `Cockpit-Tools` WebSocket switching, desktop client restart, and service reconnection + task recovery in hosts with compatible bridge support).
>
> The CLI includes 25 built-in platform identifiers (aligned with `Cockpit-Tools v1.6.9`, including `t3code` and macOS-only `gemini_desktop`) and supports dynamic platforms conforming to the automation protocol. [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) provides isolated quota and safety-gate simulation coverage across all 25 built-in platforms and dynamic platforms, but **live client switching has not yet been verified on non-Codex platforms**.
>
> Before first use on a platform without live verification, inspect client identity, quota, and active session state, then run `status --refresh`, `instances`, and `switch --dry-run` to confirm expected behavior (note: `--refresh` and `--dry-run` still request live quota refreshes from local `Cockpit-Tools`, though they do not issue a `switch` command; dry-run previews do not guarantee that live credential writes and desktop restarts are verified).

## Directory Structure

| Path | Description |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent Skill entry point and tiered auto-switch workflow |
| [references/protocol-and-quotas.md](references/protocol-and-quotas.md) | Local Cockpit WebSocket protocol, multi-platform quota schemas, Credit isolation rules, and CLI exit code contract |
| [references/drain-and-recovery.md](references/drain-and-recovery.md) | Active-session drain gate, pre-switch dual verification, candidate selection strategies, desktop restart, and optional bridge adapters |
| [scripts/cockpit_switch.mjs](scripts/cockpit_switch.mjs) | Zero-dependency Node.js CLI (`platforms` / `status` / `instances` / `drain-check` / `switch`) |
| [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) | Isolated regression test suite (25-platform matrix, redaction, multi-workspace identity, cross-platform mocks, and safety gates) |
| [LICENSE](LICENSE) | Full text of GNU General Public License v3.0 |

> Note: `SKILL.md` and `references/*.md` are currently authored in Simplified Chinese; the skill frontmatter description, CLI `--help`, and JSON outputs are in English.

## Prerequisites & Notes

- **Node.js Version**: **Node.js 22.13.0+** (the script imports built-in `node:sqlite` at top level, which requires no experimental flag starting in `22.13.0`; Node.js 22.13+ LTS or 24+ is recommended). Zero third-party npm dependencies.
- **Cockpit-Tools Service**: Live status queries and account switching require a locally running `Cockpit-Tools` instance (`~/.cockpit_tools/server.json`, `automation_version === 1`).
- **No Mandatory MCP Dependency**: The core CLI works standalone without any private MCP bridge. If your host provides a persistent session bridge, see [Optional Persistent Bridge Adapters](references/drain-and-recovery.md#可选持久化桥接适配).
- **Desktop Instances & Privacy**: Running `switch --allow-switch` may terminate and relaunch the default desktop client of the target platform. Default output redacts common credentials and auth headers while keeping local diagnostic account identifiers. **Pass `--public-safe` whenever sharing logs externally or filing public issues** to mask emails, personal IDs, and absolute paths, including paths outside the home directory in quota errors and standard error output.

## Clone & Run Tests

Tests use temporary home directories and a loopback mock server. They require a writable temporary directory, local port binding, and read-only process enumeration. They work without a running `Cockpit-Tools` instance and leave real accounts unchanged. When run inside a Codex host, the full suite first verifies that the native host guard blocks switching before sending any requests. It then supplies an isolated desktop inventory for mock Codex switches. The dynamic platform ancestor check still uses native OS processes.

```bash
git clone https://github.com/cloudfortree/cockpit-account-switcher.git
cd cockpit-account-switcher

node --check scripts/cockpit_switch.mjs
node tests/test_credit_guards.mjs
```

Use `node tests/test_credit_guards.mjs --transport-only` to check directory links, connection handling, quota writebacks, token renewal, switch history, session checks, and cross-process locking. This targeted suite uses isolated Codex data and simulated account pools. It also covers invalid receipts, strict retry checks, and public output redaction.

## Install as an Agent Skill

The repository root is a standard Agent Skill package. Clone it into your host's skill directory (or any custom skill directory—agents resolve `scripts/cockpit_switch.mjs` relative to the loaded `SKILL.md` directory):

```bash
# Codex / generic Agent Skills directory (on Windows outside Git Bash, use $HOME or %USERPROFILE% instead of ~)
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.agents/skills/cockpit-account-switcher

# Claude Code user-level skills directory
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.claude/skills/cockpit-account-switcher

# Antigravity user-level skills directory
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.gemini/config/skills/cockpit-account-switcher
```

## Quick Command Examples (Run from Repo/Skill Root)

| Command | Scope |
| :--- | :--- |
| `node scripts/cockpit_switch.mjs platforms` | List the 25 built-in platform identifiers (offline) |
| `node scripts/cockpit_switch.mjs platforms --live` | Query live supported platforms from local Cockpit-Tools |
| `node scripts/cockpit_switch.mjs status --platform codex --refresh` | Refresh live quotas for the entire pool and display candidate rankings (no switch) |
| `node scripts/cockpit_switch.mjs instances --platform codex` | Probe default desktop client instances and isolated multi-instances |
| `node scripts/cockpit_switch.mjs drain-check --platform codex` | Probe active sessions on the same platform and report `drainState` |
| `node scripts/cockpit_switch.mjs switch --platform codex --dry-run` | Refresh quotas and preview switch decision and restart plan (no switch) |

When included quota reaches zero, check identity, limits, and billing risk in one read-only client call, then run `switch --allow-switch`. It checks for active sessions and external switches, reads the cached pool, and verifies the source and candidates live as needed (up to six concurrent requests). Run `drain-check` or `status --refresh` separately only for manual checks, troubleshooting, or diagnosis after a nonzero exit. See [automatic switching](SKILL.md#常规自动切号).

Candidate selection supports `--strategy most-remaining` (highest long-window remaining quota), `earliest-reset` (earliest primary-window reset), `nearest-deadline` (nearest window reset or expiring reset card; current CLI default), or `--to <accountId>` for an explicit target (follow the user's preferred strategy; see [candidate ranking](references/drain-and-recovery.md#候选账号排序公式)):

```bash
# Single-line commands work in both POSIX shells and Windows PowerShell; set OBSERVED_AT to the start of the previous read and include --from-account-id if known.
node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --strategy most-remaining --allow-switch

# Or switch to an explicit target account
node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --to "$TARGET_ACCOUNT_ID" --allow-switch

# Generate a privacy-redacted status snapshot suitable for public issue reports
node scripts/cockpit_switch.mjs status --platform codex --public-safe
```

`--observed-at` accepts Unix seconds, milliseconds, or an ISO timestamp. Reuse a quota-limit event timestamp or an existing `observedAtIso`. If omitted, the CLI uses its start time and the source identity. Pass `--from-workspace-id` when a UUID such as `rateLimits.accountId` is available, even for unnamed personal workspaces. Use `--from-plan <plan>` to distinguish plans sharing an email.

Before the first write, the CLI checks for [intervening switches](references/protocol-and-quotas.md#切号观察与互斥) under a per-platform lock. It allows quota-related index revisions and recognizable OAuth renewals for the same account. A switch, even a switch back, stops the write. After the first request, every retry and every confirmation of an absent write requires matching the original disk and live account snapshots. Account additions, removals, identity changes, token renewals, and read failures all stop recovery.

- `already_switched_externally` means the refreshed account shows usable quota. If `staleQuotaNote` or `summaryStale: true` is present, verify it read-only first.
- For `external_switch_detected` or `external_identity_mismatch`, stop overwriting and verify identity and live periodic quota read-only: (1) if one account matches and included quota is usable, reload credentials as needed and resume (enabled Credit fallback alone does not block included usage; never spend Credits); (2) if confirmed as transient switch contention (e.g. `platform_lock` / `cockpit_switch_busy` only with no identity conflict, exhausted source, and no auto-fallback Credit risk), recheck read-only after a bounded delay; (3) otherwise pause and report. Never switch again automatically.
- For `codex_process_probe_failed` (exit `3`, `writeConfirmedAbsent: true`) or `target_reauth_required` (exit `1`, `writeConfirmedAbsent: true`), read-only verification has already confirmed no credentials were written. On transient Windows `CODEX_PROCESS_PROBE_FAILED` teardown races, the CLI waits for exiting `ChatGPT.exe` processes to settle and performs up to 2 read-only-verified retries; persistent failures or re-auth errors stop cleanly with explicit diagnostics.
- For `switch_receipt_unconfirmed`, establish the [final write outcome](references/drain-and-recovery.md#切号前双重核验载荷) before applying the same sequence. If the outcome remains unclear, pause and report without retrying.
- For `sibling_sessions_still_running` or a busy bridge reconnect, route primarily by JSON `reason` (and `creditRiskError`; some shells normalize nonzero exit codes to `1`). Once the client confirms identity and no auto-fallback Credits are armed, check progress and wait non-blockingly (completion watch or bounded one-shot delayed recheck) rather than halting immediately; escalate on blocking approvals, stalls without progress, or genuinely unverified risk/identity.

## License

Unless otherwise explicitly stated, original code and documentation in this repository are licensed under the GNU General Public License v3.0 (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text.

Code, snippets, and related assets originating from other sources remain subject to their respective upstream licenses and copyright notices. Redistribution must preserve all required upstream notices and comply with applicable license and compatibility terms.

`Cockpit-Tools`, managed platform clients, and optional MCP bridge services are independent external projects governed by their own respective licenses.
