# cockpit-account-switcher

[简体中文](README.md) | **English**

An Agent Skill and zero-dependency Node.js CLI built on the local loopback WebSocket automation protocol of `Cockpit-Tools`. When automatic rotation is authorized by the user and included periodic plan quota reaches 0%, it performs active-session drain checks, single-step account switching, in-place restart of running desktop clients, credential reload guidance, and unfinished-task recovery—while strictly isolating non-plan `Credits` (paid, AI, overage balances, and reset cards).

> [!IMPORTANT]
> **Verification Scope**
>
> Based on the maintainer's live testing records, **only `codex` has completed end-to-end live verification** (covering local `Cockpit-Tools` WebSocket switching, desktop client restart, and service reconnection + task recovery in hosts with compatible bridge support).
>
> The CLI includes 23 built-in platform identifiers and supports dynamic platforms conforming to the automation protocol. [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) provides isolated quota and safety-gate simulation coverage across all 23 built-in platforms and dynamic platforms, but **live client switching has not yet been verified on non-Codex platforms**.
>
> Before first use on a platform without live verification, inspect client identity, quota, and active session state, then run `status --refresh`, `instances`, and `switch --dry-run` to confirm expected behavior (note: `--refresh` and `--dry-run` still request live quota refreshes from local `Cockpit-Tools`, though they do not issue a `switch` command; dry-run previews do not guarantee that live credential writes and desktop restarts are verified).

## Directory Structure

| Path | Description |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent Skill entry point and tiered auto-switch workflow |
| [references/protocol-and-quotas.md](references/protocol-and-quotas.md) | Local Cockpit WebSocket protocol, multi-platform quota schemas, Credit isolation rules, and CLI exit code contract |
| [references/drain-and-recovery.md](references/drain-and-recovery.md) | Active-session drain gate, pre-switch dual verification, candidate selection strategies, desktop restart, and optional bridge adapters |
| [scripts/cockpit_switch.mjs](scripts/cockpit_switch.mjs) | Zero-dependency Node.js CLI (`platforms` / `status` / `instances` / `drain-check` / `switch`) |
| [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) | Isolated regression test suite (23-platform matrix, redaction, multi-workspace identity, cross-platform mocks, and safety gates) |
| [LICENSE](LICENSE) | Full text of GNU General Public License v3.0 |

## Prerequisites & Notes

- **Node.js Version**: **Node.js 22.13.0+** (the script imports built-in `node:sqlite` at top level, which requires no experimental flag starting in `22.13.0`; Node.js 22.13+ LTS or 24+ is recommended). Zero third-party npm dependencies.
- **Cockpit-Tools Service**: Live status queries and account switching require a locally running `Cockpit-Tools` instance (`~/.cockpit_tools/server.json`, `automation_version === 1`).
- **No Mandatory MCP Dependency**: The core CLI works standalone without any private MCP bridge. If your host provides a persistent session bridge, see [Optional Persistent Bridge Adapters](references/drain-and-recovery.md#可选持久化桥接适配).
- **Desktop Instances & Privacy**. Running `switch --allow-switch` may terminate and relaunch the default desktop client of the target platform. Default output redacts common credentials and auth headers while keeping local diagnostic account identifiers. **Pass `--public-safe` whenever sharing logs externally or filing public issues** to mask emails, personal IDs, and absolute paths, including paths outside the home directory in quota errors and standard error output.

## Clone & Run Tests

The test suite uses isolated temporary home directories and local loopback mock servers. It does not require a running `Cockpit-Tools` instance, does not modify real credentials, and does not touch real desktop clients (requires a writable temp directory and loopback port binding; note: CLI subprocess tests still perform read-only queries against the host OS process list to verify caller-host self-protection, so running from a terminal outside the target host app is recommended):

```bash
git clone https://github.com/cloudfortree/cockpit-account-switcher.git
cd cockpit-account-switcher

node --check scripts/cockpit_switch.mjs
node tests/test_credit_guards.mjs
```

If caller-host protection blocks the switch tests, run `node tests/test_credit_guards.mjs --transport-only` to check directory links, connection handling, quota writebacks, token renewal, switch history, session checks, and cross-process locking. This suite exercises read-only detection with isolated Codex data and the full switch request with a simulated Grok account pool.

## Install as an Agent Skill

The repository root is a standard Agent Skill package. Clone it into your host's skill directory (or any custom skill directory—agents resolve `scripts/cockpit_switch.mjs` relative to the loaded `SKILL.md` directory):

```bash
# Antigravity user-level skills directory
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.gemini/config/skills/cockpit-account-switcher

# Codex / generic Agent Skills directory
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.agents/skills/cockpit-account-switcher

# Claude Code user-level skills directory
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.claude/skills/cockpit-account-switcher
```

## Quick Command Examples (Run from Repo/Skill Root)

| Command | Scope |
| :--- | :--- |
| `node scripts/cockpit_switch.mjs platforms` | List the 23 built-in platform identifiers (offline) |
| `node scripts/cockpit_switch.mjs platforms --live` | Query live supported platforms from local Cockpit-Tools |
| `node scripts/cockpit_switch.mjs status --platform codex --refresh` | Refresh live quotas for the entire pool and display candidate rankings (no switch) |
| `node scripts/cockpit_switch.mjs instances --platform codex` | Probe default desktop client instances and isolated multi-instances |
| `node scripts/cockpit_switch.mjs drain-check --platform codex` | Probe active sessions on the same platform and report `drainState` |
| `node scripts/cockpit_switch.mjs switch --platform codex --dry-run` | Refresh quotas and preview switch decision and restart plan (no switch) |

When included quota reaches zero, check identity, limits, and billing risk in one read-only client call, then run `switch --allow-switch`. It checks for active sessions and external switches, reads the cached pool, and verifies the source and candidates live as needed (up to six concurrent requests). Run `drain-check` or `status --refresh` separately only for manual checks, troubleshooting, or diagnosis after a nonzero exit. See [automatic switching](SKILL.md#常规自动切号).

```bash
# Set OBSERVED_AT to the start of the previous read. Include --from-account-id if the original Cockpit ID is known.
node scripts/cockpit_switch.mjs switch --platform codex \
  --observed-at "$OBSERVED_AT" \
  --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" \
  --strategy nearest-deadline --allow-switch

# Generate a privacy-redacted status snapshot suitable for public issue reports
node scripts/cockpit_switch.mjs status --platform codex --public-safe
```

`--observed-at` accepts Unix seconds, milliseconds, or an ISO timestamp. Reuse the `waiting_quota` event time or an existing `observedAtIso`. If omitted, the CLI uses its start time and the source identity. Pass `--from-workspace-id` when a UUID such as `rateLimits.accountId` is available, even for unnamed personal workspaces. Use `--from-plan <plan>` to distinguish plans sharing an email.

Before writing, the CLI checks for [intervening switches](references/protocol-and-quotas.md#切号观察与互斥) under a per-platform lock. It ignores quota-related index revisions and recognizable OAuth renewals for the same account. A switch, even a switch back, stops the write. The CLI returns `switchDetected` and, when identifiable, `currentAccount`.

- `already_switched_externally` means the refreshed account shows usable quota. If `staleQuotaNote` or `summaryStale: true` is present, verify it read-only first.
- For `external_switch_detected` or `external_identity_mismatch`, verify identity and live periodic quota read-only. If one account matches and included quota is usable, reload credentials as needed and resume. Otherwise pause and report. Enabled Credit fallback alone does not block included usage. Do not switch again or spend Credits automatically.
- For `switch_receipt_unconfirmed`, establish the [final write outcome](references/drain-and-recovery.md#切号前双重核验载荷) before applying the same checks. If the outcome remains unclear, pause and report without retrying.

## License

Unless otherwise explicitly stated, original code and documentation in this repository are licensed under the GNU General Public License v3.0 (`GPL-3.0-only`). See [LICENSE](LICENSE) for the full text.

Code, snippets, and related assets originating from other sources remain subject to their respective upstream licenses and copyright notices. Redistribution must preserve all required upstream notices and comply with applicable license and compatibility terms.

`Cockpit-Tools`, managed platform clients, and optional MCP bridge services are independent external projects governed by their own respective licenses.
