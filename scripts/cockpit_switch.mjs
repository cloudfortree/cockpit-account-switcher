#!/usr/bin/env node
/**
 * Non-interactive Cockpit-Tools v1 account inspection, active-session drain verification,
 * and multi-strategy account switching CLI.
 *
 * Run from skill root (where SKILL.md resides):
 *   node scripts/cockpit_switch.mjs --help
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const AUTOMATION_VERSION = 1;
const REQUEST_TYPE = "request.automation";
const RESPONSE_TYPE = "response.automation";
const QUOTA_CONCURRENCY = 6;
const CANDIDATE_BATCH_SIZE = 2;
const WS_CLOSE_GRACE_MS = 750;
const READ_RETRY_DELAYS_MS = [60, 160, 320];

const PLATFORMS = [
  "antigravity",
  "antigravity_ide",
  "codex",
  "claude_manager",
  "zed",
  "github-copilot",
  "windsurf",
  "kiro",
  "cursor",
  "grok",
  "codebuddy",
  "codebuddy_cn",
  "qoder",
  "qoder_cn",
  "zcode",
  "trae",
  "trae_solo",
  "trae_cn",
  "trae_solo_cn",
  "workbuddy",
  "workbuddy_ai",
  "minimaxcode",
  "codebuddy_cn_cli",
];
const PLATFORM_SET = new Set(PLATFORMS);
const VALID_PLATFORM_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const STRATEGIES = ["nearest-deadline", "most-remaining", "earliest-reset"];
const STRATEGY_SET = new Set(STRATEGIES);

const SUBCOMMANDS = new Set(["platforms", "status", "instances", "drain-check", "switch"]);

function scriptInvocationPath() {
  const raw = process.argv[1] || "scripts/cockpit_switch.mjs";
  const rel = path.relative(process.cwd(), raw);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  return raw;
}

function diagnosticText(message) {
  const isPublicSafe =
    GLOBAL_PUBLIC_SAFE || process.argv.includes("--public-safe") || process.argv.includes("--redact-pii");
  return isPublicSafe ? sanitizePayloadForPublic(String(message)) : redactSensitiveText(String(message));
}

function failCli(message, hint = "", exitCode = 1) {
  process.stderr.write(`[ERROR] ${diagnosticText(message)}\n`);
  if (hint) {
    process.stderr.write(`[HINT]  ${diagnosticText(hint)}\n`);
  }
  process.exit(exitCode);
}

function printHelp() {
  const cmd = `node "${GLOBAL_PUBLIC_SAFE ? "scripts/cockpit_switch.mjs" : scriptInvocationPath()}"`;
  const text = [
    "Cockpit-Tools Account Switcher & Drain Gate CLI",
    "",
    "Usage:",
    `  ${cmd} platforms [--live]`,
    `  ${cmd} status [--platform <name>] [--refresh] [--strategy <mode>] [--offset <n>] [--limit <n>]`,
    `  ${cmd} instances [--platform <name>] [--desktop-exe <path>]`,
    `  ${cmd} drain-check [--platform <name>] [--active-window-sec <sec>] [--exclude-thread <ids>]`,
    `  ${cmd} switch [--platform <name>] [--strategy <mode> | --to <accountId>]`,
    "    [--from-account-id <id>] [--from-workspace-id <id>] [--from-email <email>] [--from-plan <plan>]",
    "    [--observed-at <time>] [--current-exhausted] (--dry-run | --allow-switch)",
    "",
    "Options:",
    "  --platform <name>            Target platform (default: codex). Run 'platforms --live' for all supported IDs.",
    `  --strategy <mode>            Candidate sort: ${STRATEGIES.join(" | ")} (default: nearest-deadline).`,
    "  --refresh                    Refresh all quotas for status. Switch verifies quotas on demand.",
    "  --to <accountId>             Explicit target Cockpit accountId for 'switch'.",
    "  --from-account-id <id>       Expected exhausted Cockpit accountId.",
    "  --from-workspace-id <id>     Client account UUID (e.g. rateLimits.accountId), even for unnamed personal workspaces.",
    "  --from-email <email>         Expected exhausted account email for external-switch detection.",
    "  --from-plan <plan>           Observed source plan (e.g. plus, team) to distinguish rows sharing an email.",
    "  --observed-at <time>         Start of the preceding read (epoch seconds, milliseconds, or ISO 8601).",
    "  --exclude-account <ids>      Comma-separated Cockpit accountIds to exclude from candidate ranking.",
    "  --exclude-thread <ids>       Comma-separated threadIds to exclude in 'drain-check' / 'switch'.",
    "  --exclude-conversation <ids> Comma-separated Antigravity conversationIds to exclude in 'drain-check'.",
    "  --process-names <names>      Optional comma-separated CLI process names to treat as active during drain-check.",
    "  --active-window-sec <sec>    Recency window in seconds for active session log detection (default: 1800).",
    "  --mcp-log-dir <dir>          Optional MCP turn log directory for extra active-turn checks.",
    "  --desktop-exe <path>         Optional explicit desktop client executable path override.",
    "  --no-restart-instances       Do not restart desktop client instances that were running before switch.",
    "  --launch-client              Launch desktop client after switch even when it was not running beforehand.",
    "  --restart-timeout-ms <ms>    Confirmation timeout in ms for post-switch desktop restart (default: 15000).",
    "  --ignore-running             Bypass active-session drain gate (only when explicitly instructed).",
    "  --current-exhausted          Treat current account as exhausted when live client telemetry saw 0% included quota (still enforces external-switch & target checks).",
    "  --force-current              Allow switching when current account is usable or (after user confirmation) to an identified actionable Credit target.",
    "  --dry-run                    Optional preview of drain gate, prechecks, instance state, and target without switching.",
    "  --allow-switch               Execute credential switch + running-instance restart (built-in drain/external-switch/included-quota gates run before switching).",
    "  --public-safe, --redact-pii  Mask personal emails, local user paths, IDs, and session filenames for safe public issue/log sharing.",
    "  --offset <n> / --limit <n>   Pagination for 'status' account list (default: offset=0, limit=50).",
    "  --timeout-ms <ms>            WebSocket request timeout in milliseconds (default: 60000).",
    "  --max-chars <n>              Max stdout JSON characters before structured summarization (512..500000, default: 16000).",
    "  -h, --help                   Show this help text and exit.",
    "",
    "Examples:",
    `  ${cmd} status --platform codex --refresh --strategy nearest-deadline`,
    `  ${cmd} instances --platform codex`,
    `  ${cmd} drain-check --platform codex`,
    `  ${cmd} switch --platform codex --from-account-id "$EXHAUSTED_ACCOUNT_ID" --strategy nearest-deadline --dry-run`,
    `  ${cmd} switch --platform codex --from-account-id "$EXHAUSTED_ACCOUNT_ID" --strategy nearest-deadline --allow-switch`,
  ].join("\n");
  process.stdout.write(`${text}\n`);
}

function parsePositiveInt(raw, flagName, { allowZero = false, max = 86_400_000 } = {}) {
  if (!/^\d+$/.test(String(raw))) {
    failCli(
      `Invalid ${flagName} value '${raw}'.`,
      `Pass an integer ${allowZero ? ">= 0" : ">= 1"} (e.g. ${flagName} ${allowZero ? "0" : "20"}).`,
    );
  }
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || (allowZero ? val < 0 : val < 1) || val > max) {
    failCli(
      `Out-of-range ${flagName} value '${raw}'.`,
      `Allowed range: ${allowZero ? 0 : 1}..${max}.`,
    );
  }
  return val;
}

function parseCsvSet(raw) {
  if (!raw) return new Set();
  return new Set(
    String(raw)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function parseArgs(argv) {
  const opts = {
    subcommand: "",
    platform: "codex",
    strategy: "nearest-deadline",
    refresh: false,
    live: false,
    to: "",
    fromAccountId: "",
    fromWorkspaceId: "",
    fromEmail: "",
    fromPlan: "",
    observedAtMs: null,
    excludeAccounts: new Set(),
    excludeThreads: new Set(),
    excludeConversations: new Set(),
    processNames: new Set(),
    activeWindowSec: 1800,
    mcpLogDir: process.env.CODEX_MCP_LOG_DIR || "",
    desktopExe: process.env.COCKPIT_DESKTOP_EXE || "",
    restartRunningInstances: true,
    launchClient: false,
    restartTimeoutMs: 15_000,
    ignoreRunning: false,
    currentExhausted: false,
    forceCurrent: false,
    dryRun: false,
    allowSwitch: false,
    publicSafe: false,
    offset: 0,
    limit: 50,
    timeoutMs: 60_000,
    maxChars: 16_000,
    help: false,
  };

  const valueFlags = new Set([
    "--platform",
    "--strategy",
    "--to",
    "--from-account-id",
    "--from-workspace-id",
    "--from-email",
    "--from-plan",
    "--observed-at",
    "--exclude-account",
    "--exclude-thread",
    "--exclude-conversation",
    "--process-names",
    "--active-window-sec",
    "--mcp-log-dir",
    "--desktop-exe",
    "--restart-timeout-ms",
    "--offset",
    "--limit",
    "--timeout-ms",
    "--max-chars",
  ]);

  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }

    let flag = arg;
    let inlineVal = null;
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      flag = arg.slice(0, eqIdx);
      inlineVal = arg.slice(eqIdx + 1);
    }

    const nextVal = () => {
      if (inlineVal !== null) return inlineVal;
      if (i + 1 >= argv.length) {
        failCli(`Missing value for ${flag}.`, `Run 'node "${scriptInvocationPath()}" --help' for usage.`);
      }
      const candidate = argv[i + 1];
      if (candidate === "-h" || candidate.startsWith("--")) {
        failCli(
          `Missing value for ${flag} (got another flag).`,
          `Pass a value after ${flag} or use ${flag}=<value>.`,
        );
      }
      return argv[++i];
    };

    if (valueFlags.has(flag)) {
      const val = nextVal();
      if (!val.trim()) {
        failCli(`Empty value for ${flag}.`, `Provide a non-empty value for ${flag}.`);
      }
      switch (flag) {
        case "--platform":
          opts.platform = val.trim();
          break;
        case "--strategy":
          opts.strategy = val.trim();
          break;
        case "--to":
          opts.to = val.trim();
          break;
        case "--from-account-id":
          opts.fromAccountId = val.trim();
          break;
        case "--from-workspace-id":
          opts.fromWorkspaceId = val.trim();
          break;
        case "--from-email":
          opts.fromEmail = val.trim().toLowerCase();
          break;
        case "--from-plan":
          opts.fromPlan = normalizePlan(val);
          break;
        case "--observed-at":
          opts.observedAtMs = timestampMs(val);
          if (opts.observedAtMs === null) failCli("Invalid --observed-at. Use epoch seconds, milliseconds, or an ISO timestamp.");
          break;
        case "--exclude-account":
          for (const v of parseCsvSet(val)) opts.excludeAccounts.add(v);
          break;
        case "--exclude-thread":
          for (const v of parseCsvSet(val)) opts.excludeThreads.add(v);
          break;
        case "--exclude-conversation":
          for (const v of parseCsvSet(val)) opts.excludeConversations.add(v);
          break;
        case "--process-names":
          for (const v of parseCsvSet(val)) opts.processNames.add(v.toLowerCase());
          break;
        case "--active-window-sec":
          opts.activeWindowSec = parsePositiveInt(val, "--active-window-sec", { max: 604_800 });
          break;
        case "--mcp-log-dir":
          opts.mcpLogDir = val.trim();
          break;
        case "--desktop-exe":
          opts.desktopExe = path.resolve(val.trim());
          break;
        case "--restart-timeout-ms":
          opts.restartTimeoutMs = parsePositiveInt(val, "--restart-timeout-ms", { max: 120_000 });
          if (opts.restartTimeoutMs < 1_000) {
            failCli("Out-of-range --restart-timeout-ms value.", "Allowed range: 1000..120000.");
          }
          break;
        case "--offset":
          opts.offset = parsePositiveInt(val, "--offset", { allowZero: true, max: 100_000 });
          break;
        case "--limit":
          opts.limit = parsePositiveInt(val, "--limit", { max: 500 });
          break;
        case "--timeout-ms":
          opts.timeoutMs = parsePositiveInt(val, "--timeout-ms", { max: 300_000 });
          break;
        case "--max-chars":
          opts.maxChars = parsePositiveInt(val, "--max-chars", { max: 500_000 });
          if (opts.maxChars < 512) {
            failCli("Out-of-range --max-chars value.", "Allowed range: 512..500000.");
          }
          break;
      }
      continue;
    }

    if (inlineVal !== null) {
      failCli(`Boolean flag ${flag} does not accept a value ('${arg}').`);
    }

    switch (flag) {
      case "--refresh":
        opts.refresh = true;
        break;
      case "--live":
        opts.live = true;
        break;
      case "--ignore-running":
        opts.ignoreRunning = true;
        break;
      case "--current-exhausted":
        opts.currentExhausted = true;
        break;
      case "--force-current":
        opts.forceCurrent = true;
        break;
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--allow-switch":
        opts.allowSwitch = true;
        break;
      case "--no-restart-instances":
        opts.restartRunningInstances = false;
        break;
      case "--launch-client":
        opts.launchClient = true;
        break;
      case "--public-safe":
      case "--redact-pii":
        opts.publicSafe = true;
        break;
      default:
        failCli(
          `Unknown option '${arg}'.`,
          `Allowed subcommands: ${[...SUBCOMMANDS].join(", ")}. Run 'node "${scriptInvocationPath()}" --help'.`,
        );
    }
  }

  if (opts.help) return opts;
  if (positional.length === 0) {
    failCli(
      "Missing subcommand.",
      `Specify one of: ${[...SUBCOMMANDS].join(", ")}. Example: node "${scriptInvocationPath()}" status --refresh`,
    );
  }
  if (positional.length > 1) {
    failCli(`Unexpected extra positional argument '${positional[1]}'.`, "Pass options via named flags.");
  }

  opts.subcommand = positional[0];
  if (!SUBCOMMANDS.has(opts.subcommand)) {
    failCli(
      `Unknown subcommand '${opts.subcommand}'.`,
      `Allowed subcommands: ${[...SUBCOMMANDS].join(", ")}.`,
    );
  }
  if (!PLATFORM_SET.has(opts.platform) && !VALID_PLATFORM_SLUG_RE.test(opts.platform)) {
    failCli(
      `Unsupported --platform '${opts.platform}'.`,
      `Built-in platforms (${PLATFORMS.length}): ${PLATFORMS.join(", ")}. Run 'platforms --live' to query Cockpit-Tools.`,
    );
  }
  if (!STRATEGY_SET.has(opts.strategy)) {
    failCli(
      `Unsupported --strategy '${opts.strategy}'.`,
      `Allowed strategies: ${STRATEGIES.join(", ")}.`,
    );
  }
  if (opts.subcommand === "switch" && !opts.dryRun && !opts.allowSwitch) {
    failCli(
      "Refusing state-changing 'switch' without --allow-switch or --dry-run.",
      "Pass '--allow-switch' to execute (all drain/external-switch/included-quota safety gates run before switching), or '--dry-run' for an optional preview.",
    );
  }
  if (opts.dryRun && opts.allowSwitch) {
    failCli("Pass either --dry-run or --allow-switch, not both.");
  }

  return opts;
}

function redactHomePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return rawPath;
  const home = os.homedir();
  if (!home) return rawPath;
  const homeForward = home.replace(/\\/g, "/");
  const rawForward = rawPath.replace(/\\/g, "/");
  if (rawForward.toLowerCase().startsWith(homeForward.toLowerCase())) {
    const suffix = rawForward.slice(homeForward.length);
    if (!suffix || suffix.startsWith("/")) {
      return `~${suffix}`;
    }
  }
  return rawPath;
}

function redactHomePathsInText(text) {
  if (typeof text !== "string" || !text) return text;
  const home = os.homedir();
  if (!home || home.length < 3) return text;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const variants = new Set([home, home.replace(/\\/g, "/"), home.replace(/\//g, "\\")]);
  let out = text;
  for (const v of variants) {
    if (v.length >= 3) {
      out = out.replace(new RegExp(esc(v), "gi"), "~");
    }
  }
  return out;
}

function maskEmail(email) {
  if (typeof email !== "string" || !email.includes("@")) return email;
  const [local, domain] = email.split("@");
  const maskedLocal = local.length <= 2 ? `${local[0] || "*"}***` : `${local.slice(0, 2)}***`;
  const domParts = domain.split(".");
  const maskedDom =
    domParts.length >= 2
      ? `${domParts[0].slice(0, 1)}***.${domParts.slice(1).join(".")}`
      : `${domain.slice(0, 1)}***`;
  return `${maskedLocal}@${maskedDom}`;
}

function shortOpaqueHash(val) {
  return crypto.createHash("sha256").update(String(val)).digest("hex").slice(0, 8);
}

const PUBLIC_SAFE_USER_ID_KEYS = new Set([
  "userId",
  "user_id",
  "providerUserId",
  "provider_user_id",
  "workspaceAccountId",
  "workspace_account_id",
]);
const PUBLIC_SAFE_REF_KEYS = new Set([
  "id",
  "accountId",
  "account_id",
  "targetId",
  "target_id",
  "targetAccountId",
  "target_account_id",
  "switchedAccountId",
  "switched_account_id",
  "previousAccountId",
  "previous_account_id",
  "fromAccountId",
  "from_account_id",
  "turnId",
  "turn_id",
  "sessionId",
  "session_id",
  "threadId",
  "thread_id",
  "workspaceId",
  "workspace_id",
]);
const PUBLIC_SAFE_PATH_KEYS = new Set([
  "authFile",
  "executable",
  "executablePath",
  "configuredAppPath",
  "userDataDir",
  "launchTarget",
  "path",
]);

function redactPublicPaths(text) {
  // Node filesystem errors normally quote the path; single-quoted paths may contain apostrophes
  // (e.g. Members' Files), so match greedily to the closing quote on the line (stopping before
  // double quotes so JSON string values stay bounded). For unquoted paths, hide the rest of the line.
  return text
    .replace(/"(?:file:|[a-z]:|~)?[\\/][^"\r\n]*"(?=$|[\s,;.:)\]}])/gi, '"[REDACTED_PATH]"')
    .replace(/`(?:file:|[a-z]:|~)?[\\/][^`\r\n]*`(?=$|[\s,;.:)\]}])/gi, "`[REDACTED_PATH]`")
    .replace(/'(?:file:|[a-z]:|~)?[\\/][^"\r\n]*'(?=$|[\s,;.:)\]}"`])/gi, "'[REDACTED_PATH]'")
    .replace(/(?:\b(?:[a-z]:|file:)[\\/]|~[\\/]|(?<![\w./\\-])(?:\\|\/(?![\/\s])|(?<!:)\/\/))[^\r\n]*/gi, "[REDACTED_PATH]");
}

const PUBLIC_QUOTED_ID_PREFIX =
  /(?:--(?:to|from-account-id|from-workspace-id|from-email|from-plan|exclude-account|exclude-thread|exclude-conversation)|\b(?:account|workspace|current_id|points to|email|plan|rollout|MCP log|Claude session))(?:\s+|=)(['"])/gi;

function scrubQuotedIdentifiersForPublic(text) {
  const openingSingleTriggers = new Set();
  PUBLIC_QUOTED_ID_PREFIX.lastIndex = 0;
  for (let m; (m = PUBLIC_QUOTED_ID_PREFIX.exec(text)) !== null; ) {
    if (m[1] === "'") openingSingleTriggers.add(m.index + m[0].length - 1);
  }
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    PUBLIC_QUOTED_ID_PREFIX.lastIndex = cursor;
    const m = PUBLIC_QUOTED_ID_PREFIX.exec(text);
    if (!m) break;
    const quoteStart = m.index + m[0].length - 1;
    const quote = m[1];
    const contentStart = quoteStart + 1;
    let closeIdx = -1;
    if (quote === '"') {
      let idx = text.indexOf('"', contentStart);
      while (idx !== -1) {
        let bs = 0;
        while (idx - 1 - bs >= contentStart && text[idx - 1 - bs] === "\\") bs++;
        if (bs % 2 === 0) break;
        idx = text.indexOf('"', idx + 1);
      }
      closeIdx = idx;
    } else {
      const isInteriorApos = (i) =>
        i > contentStart && i + 1 < text.length &&
        /[A-Za-z0-9]/.test(text[i - 1]) && /[A-Za-z]/.test(text[i + 1]);
      // Treat quotes preceded by a delimiter and not followed by closing punctuation/whitespace
      // (so opening brackets like '[Acme]' count), plus any protected-field prefix quote, as opening quotes.
      const isOpeningQuote = (i) =>
        openingSingleTriggers.has(i) ||
        (i > 0 && /[\s=([{:，。！？；：、]/.test(text[i - 1]) &&
          i + 1 < text.length && !/[\s,;.:!?)\]}，。！？；：）】」》]/.test(text[i + 1]));
      const allQuotes = [];
      const extQuotes = [];
      for (let i = contentStart; i < text.length; i++) {
        if (text[i] === "'") {
          allQuotes.push(i);
          if (!isInteriorApos(i)) extQuotes.push(i);
        }
      }
      if (extQuotes.length === 1) {
        closeIdx = extQuotes[0];
      } else if (extQuotes.length > 1) {
        // Ignore interior apostrophes (e.g. "isn't", "Owner's"). Only stop at the first exterior
        // quote when the remaining count is even and begins with an opening quote (e.g. "platform 'codex'").
        closeIdx = extQuotes.length % 2 === 1 && isOpeningQuote(extQuotes[1])
          ? extQuotes[0]
          : extQuotes[extQuotes.length - 1];
      } else if (allQuotes.length > 0) {
        closeIdx = allQuotes[0];
      }
      if (closeIdx !== -1 && isOpeningQuote(closeIdx)) closeIdx = -1;
    }
    const endIdx = closeIdx === -1 ? text.length : closeIdx;
    const rawVal = text.slice(contentStart, endIdx);
    const replacement = /^\[REDACTED_REF:[0-9a-f]+\]$/.test(rawVal)
      ? rawVal
      : `[REDACTED_REF:${shortOpaqueHash(rawVal)}]`;
    out += text.slice(cursor, contentStart) + replacement + (closeIdx === -1 ? "" : quote);
    cursor = closeIdx === -1 ? text.length : closeIdx + 1;
  }
  return out + text.slice(cursor);
}

function sanitizePayloadForPublic(value, depth = 0, keyName = "") {
  if (value === null || value === undefined) return value;
  if (depth > 8) return "[OMITTED_MAX_DEPTH]";
  if (typeof value === "number" || typeof value === "bigint") {
    if (PUBLIC_SAFE_USER_ID_KEYS.has(keyName)) {
      return `[REDACTED_ID:${shortOpaqueHash(value)}]`;
    }
    if (PUBLIC_SAFE_REF_KEYS.has(keyName)) {
      return `[REDACTED_REF:${shortOpaqueHash(value)}]`;
    }
    if (keyName === "label") {
      return `[REDACTED_LABEL:${shortOpaqueHash(value)}]`;
    }
    return value;
  }
  if (typeof value === "string") {
    if (PUBLIC_SAFE_PATH_KEYS.has(keyName)) return `[REDACTED_PATH:${shortOpaqueHash(value)}]`;
    let s = redactPublicPaths(redactSensitiveText(value));
    if (keyName === "email") return maskEmail(s);
    if (PUBLIC_SAFE_USER_ID_KEYS.has(keyName)) {
      return `[REDACTED_ID:${shortOpaqueHash(s)}]`;
    }
    if (PUBLIC_SAFE_REF_KEYS.has(keyName)) {
      return `[REDACTED_REF:${shortOpaqueHash(s)}]`;
    }
    if (keyName === "label") {
      return s.includes("@") ? maskEmail(s) : `[REDACTED_LABEL:${shortOpaqueHash(s)}]`;
    }
    if (keyName === "file") {
      return `[REDACTED_FILE:${shortOpaqueHash(s)}]`;
    }
    s = scrubQuotedIdentifiersForPublic(s);
    s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => maskEmail(m));
    s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, (m) => `[UUID:${shortOpaqueHash(m)}]`);
    return s;
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const itemKey =
      keyName === "sourcesChecked"
        ? "path"
        : keyName === "runningSessionIds"
          ? "sessionId"
          : keyName === "accountsWithCreditsOnly" &&
              value.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "bigint")
            ? "accountId"
            : "";
    return value.map((item) => sanitizePayloadForPublic(item, depth + 1, itemKey));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "title") continue;
    out[k] = sanitizePayloadForPublic(v, depth + 1, k);
  }
  return out;
}

function redactSensitiveText(text) {
  if (typeof text !== "string" || !text) return text;
  const trimmed = text.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(sanitizeReceipt(parsed));
    } catch {}
  }
  return text
    // Quoted JSON key-value pairs first so embedded JSON error strings preserve surrounding non-secret fields
    .replace(
      /("[^"\r\n]*(?:token|secret|password|cookie|authorization|credential|api[_-]?key|private[_-]?key)[^"\r\n]*"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi,
      "$1[REDACTED]$3",
    )
    // Full HTTP Authorization / Proxy-Authorization header lines (Basic, Bearer, multi-param Digest, etc.)
    .replace(
      /(\b(?:proxy-)?authorization\s*:\s*)(?:basic|bearer|digest|token|ntlm|negotiate|apikey|api-key)?\s*[^\r\n]+/gi,
      "$1[REDACTED]",
    )
    // Full HTTP Cookie / Set-Cookie header lines including braces and multi-pair semicolon lists
    .replace(/(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    // Custom auth/CSRF/API-key HTTP header lines
    .replace(/(\bx-(?:api-key|auth-token|csrf-token|antigravity-csrf-token)\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(
      /(\b[A-Za-z0-9_.-]*(?:token|secret|password|cookie|authorization|credential|api[_-]?key|private[_-]?key)\s*[=:]\s*["']?)[^\s"',}]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED_KEY]");
}

function sanitizeReceipt(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 5) return "[OMITTED_MAX_DEPTH]";
  if (typeof value === "string") return redactSensitiveText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitizeReceipt(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (/token|secret|password|cookie|authorization|credential|api[_-]?key|private[_-]?key/i.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeReceipt(v, depth + 1);
    }
  }
  return out;
}

function sanitizeDesktopForOutput(snap) {
  if (!snap || typeof snap !== "object") return snap;
  const { defaultExtraArgs, ...rest } = snap;
  return {
    ...rest,
    configuredAppPath: redactHomePath(rest.configuredAppPath),
    storePackage: rest.storePackage
      ? { ...rest.storePackage, executable: redactHomePath(rest.storePackage.executable) }
      : rest.storePackage,
    runningInstances: Array.isArray(rest.runningInstances)
      ? rest.runningInstances.map((i) => ({
          ...i,
          executablePath: redactHomePath(i.executablePath),
          userDataDir: redactHomePath(i.userDataDir),
        }))
      : rest.runningInstances,
    isolatedMultiInstances: Array.isArray(rest.isolatedMultiInstances)
      ? rest.isolatedMultiInstances.map((i) => ({
          ...i,
          executablePath: redactHomePath(i.executablePath),
          userDataDir: redactHomePath(i.userDataDir),
        }))
      : rest.isolatedMultiInstances,
    specifiedApp: rest.specifiedApp
      ? { ...rest.specifiedApp, path: redactHomePath(rest.specifiedApp.path) }
      : rest.specifiedApp,
    defaultExtraArgsCount: Array.isArray(defaultExtraArgs) ? defaultExtraArgs.length : 0,
  };
}

function projectAccountBrief(acct) {
  if (!acct || typeof acct !== "object") return acct;
  return compactObject({
    id: acct.id,
    email: acct.email,
    label: acct.label,
    plan: acct.plan,
    current: acct.current,
    quotaStatus: acct.quotaStatus,
    usable: acct.usable,
    includedQuotaExhausted: acct.includedQuotaExhausted,
    creditOnly: acct.creditOnly,
    creditProtectionTriggered: acct.creditProtectionTriggered,
    summaryStale: acct.summaryStale,
    bottleneckRemainingPercent: acct.bottleneckRemainingPercent,
    recoveryResetAt: acct.recoveryResetAt,
    recoveryResetAtIncomplete: acct.recoveryResetAtIncomplete,
    extraCredits: acct.extraCredits
      ? compactObject({
          present: acct.extraCredits.present,
          actionable: acct.extraCredits.actionable,
          autoFallbackRisk: acct.extraCredits.autoFallbackRisk,
          burnRiskActive: acct.extraCredits.burnRiskActive,
        })
      : undefined,
  });
}

const EXTERNAL_RECOVERY =
  "Verify identity, workspace and live quota read-only. If one account matches and included quota is usable, reload if needed and continue. Otherwise pause and report. Do not re-switch or spend Credits.";
const RECEIPT_RECOVERY =
  "Do not retry. Verify the final write outcome read-only first. Once settled, confirm one matching identity and usable live plan quota before resuming. Otherwise pause and report.";
const STALE_QUOTA_NOTE = "Verify identity and live plan quota read-only before reconciliation.";
const CREDIT_GUARD_NOTE = "Automatic Credit fallback is enabled. Monitor included quota and stop before spending Credits.";

function hasStaleQuota(payload) {
  return Boolean(payload.staleQuotaNote || payload.summaryStale || payload.targetAccount?.summaryStale ||
    payload.wouldSwitchTo?.summaryStale || payload.currentAccount?.summaryStale);
}

function buildCompactSyncHint(payload, isPreview) {
  const codex = payload.platform === "codex";
  if (payload.reason === "switched_but_instance_restart_failed") {
    return "Relaunch desktop (do NOT re-switch). Verify live identity and quota read-only. If healthy, reload credentials and resume unfinished work.";
  }
  const preview = !isPreview ? "" : payload.reason === "already_switched_externally"
    ? "Preview of external switch. " : "Preview after --allow-switch. ";
  if (hasStaleQuota(payload)) {
    const quota = codex ? "Codex quota" : "quota";
    return `${preview}Verify live ${quota} first and check identity read-only. If matched with usable plan quota, reload as needed and resume unfinished work.`;
  }
  return preview + (codex
    ? "Reload Codex credentials if needed. Reconcile identity and plan quota. Resume paused work only if both checks pass."
    : "Reload credentials if needed. Verify identity and plan quota before resuming unfinished work.");
}

let GLOBAL_PUBLIC_SAFE = false;

function writeBoundedJson(payloadRaw, maxChars, exitCode = 0, { publicSafe = GLOBAL_PUBLIC_SAFE } = {}) {
  const payload = publicSafe ? sanitizePayloadForPublic(payloadRaw) : payloadRaw;
  const limit = Math.max(1, maxChars - 1);
  const full = JSON.stringify(payload, null, 2);
  if (full.length <= limit) {
    process.stdout.write(`${full}\n`);
    if (exitCode !== 0) process.exitCode = exitCode;
    return;
  }

  const alreadySwitched = Boolean(
    payload.switched === true || payload.reason === "switched_but_instance_restart_failed",
  );
  const suggestedMax = Math.min(500_000, full.length + 1024);
  const verifyReadOnly = Boolean(payload.switchDetected || payload.reason === "switch_receipt_unconfirmed");
  const howToRetrieveFull = verifyReadOnly
    ? "Inspect the current account with read-only status. Do not re-run switch."
    : alreadySwitched
      ? "Switch already executed (do NOT re-run switch). Run read-only 'status' or 'instances' to inspect full details."
      : full.length + 1024 <= 500_000
        ? `Re-run read-only command with --max-chars ${suggestedMax} or narrow results with --limit 10 --offset 0.`
        : "Narrow read-only results with --limit 10 --offset 0.";

  const runningArr = Array.isArray(payload.runningSessions)
    ? payload.runningSessions
    : Array.isArray(payload.drainCheck?.runningSessions)
      ? payload.drainCheck.runningSessions
      : null;
  const probeErrArr = Array.isArray(payload.probeErrors)
    ? payload.probeErrors
    : Array.isArray(payload.drainCheck?.probeErrors)
      ? payload.drainCheck.probeErrors
      : null;

  const summary = compactObject({
    truncated: true,
    totalChars: full.length,
    maxChars,
    howToRetrieveFull,
    ok: payload.ok ?? true,
    platform: payload.platform ?? null,
    switched: payload.switched,
    dryRun: payload.dryRun,
    reason: payload.reason,
    observedAtIso: payload.observedAtIso,
    latestSwitchAtIso: payload.latestSwitchAtIso,
    switchDetected: payload.switchDetected,
    remediation: payload.remediation,
    clearToSwitch: payload.clearToSwitch ?? payload.drainCheck?.clearToSwitch,
    creditBurnWarning: payload.creditBurnWarning,
    creditRiskStatus: payload.creditRiskStatus,
    creditConfirmationRequired: payload.creditConfirmationRequired,
    creditGuardNote: payload.creditGuardNote,
    staleQuotaNote: payload.staleQuotaNote,
    summaryStale: hasStaleQuota(payload) || undefined,
    accountsWithCreditsOnlyCount: Array.isArray(payload.accountsWithCreditsOnly)
      ? payload.accountsWithCreditsOnly.length
      : undefined,
    accountsWithCreditsOnly: Array.isArray(payload.accountsWithCreditsOnly)
      ? payload.accountsWithCreditsOnly.slice(0, 8).map(projectAccountBrief)
      : undefined,
    currentAccount: payload.currentAccount ? projectAccountBrief(payload.currentAccount) : undefined,
    wouldSwitchTo: payload.wouldSwitchTo ? projectAccountBrief(payload.wouldSwitchTo) : undefined,
    targetAccount: payload.targetAccount ? projectAccountBrief(payload.targetAccount) : undefined,
    anyUsable: payload.anyUsable,
    nextEarliestResetAt: payload.nextEarliestResetAt,
    nextEarliestResetAtIncomplete: payload.nextEarliestResetAtIncomplete,
    usableCandidateCount: Array.isArray(payload.usableCandidates) ? payload.usableCandidates.length : undefined,
    topCandidate: Array.isArray(payload.usableCandidates) && payload.usableCandidates[0]
      ? projectAccountBrief(payload.usableCandidates[0])
      : undefined,
    accounts: Array.isArray(payload.accounts) ? payload.accounts.slice(0, 8).map(projectAccountBrief) : undefined,
    runningSessionCount: runningArr ? runningArr.length : undefined,
    runningSessionIds: runningArr ? runningArr.slice(0, 10).map((s) => s?.id ?? String(s)) : undefined,
    probeErrors: probeErrArr ? probeErrArr.slice(0, 5) : undefined,
    wasDesktopRunningBeforeSwitch:
      payload.desktopInstances?.wasRunningBeforeSwitch ?? payload.instanceRestart?.wasRunningBeforeSwitch,
    wouldRestartDesktopInstances: payload.wouldRestartDesktopInstances,
    instanceRestart: payload.instanceRestart
      ? compactObject({
          attempted: payload.instanceRestart.attempted,
          restarted: payload.instanceRestart.restarted,
          action: payload.instanceRestart.action,
          afterPids: payload.instanceRestart.afterPids,
          error: payload.instanceRestart.error,
        })
      : undefined,
    onSuccessfulSwitch: payload.onSuccessfulSwitch,
    postSwitchSyncHint: payload.postSwitchSyncHint,
  });

  let serialized = JSON.stringify(summary, null, 2);
  if (serialized.length > limit) {
    // Stage 2a: drop paged account lists and switch to compact JSON while keeping projected objects
    delete summary.accounts;
    delete summary.topCandidate;
    serialized = JSON.stringify(summary);
  }
  if (serialized.length > limit && Array.isArray(payload.accountsWithCreditsOnly)) {
    // Stage 2b: compact accountsWithCreditsOnly to IDs if still over limit
    summary.accountsWithCreditsOnly = payload.accountsWithCreditsOnly.slice(0, 5).map((a) => a.id);
    serialized = JSON.stringify(summary);
  }
  if (serialized.length > limit) {
    // Stage 3: minimal decision envelope strictly respecting tight --max-chars (min 512)
    const rawTargetId = payload.targetAccount?.id ?? payload.wouldSwitchTo?.id;
    const compactPostHint = payload.postSwitchSyncHint ? buildCompactSyncHint(payload, false) : undefined;
    const compactPreviewHint = payload.onSuccessfulSwitch ? buildCompactSyncHint(payload, true) : undefined;
    const minimal = compactObject({
      truncated: true,
      ok: payload.ok ?? true,
      platform: payload.platform ?? null,
      dryRun: payload.dryRun,
      switched: payload.switched,
      reason: payload.reason,
      observedAtIso: payload.observedAtIso,
      latestSwitchAtIso: payload.latestSwitchAtIso,
      switchDetected: payload.switchDetected ? {
        detectedAtIso: payload.switchDetected.detectedAtIso,
        signals: payload.switchDetected.signals.slice(0, 1),
      } : undefined,
      creditBurnWarning: payload.creditBurnWarning,
      creditRiskStatus: payload.creditRiskStatus,
      creditConfirmationRequired: payload.creditConfirmationRequired,
      summaryStale: summary.summaryStale,
      remediation: verifyReadOnly ? payload.remediation : undefined,
      nextEarliestResetAt: payload.nextEarliestResetAt,
      nextEarliestResetAtIncomplete: payload.nextEarliestResetAtIncomplete,
      targetId: typeof rawTargetId === "string" ? rawTargetId.slice(0, 80) : rawTargetId,
      runningSessionCount: runningArr ? runningArr.length : undefined,
      postSwitchSyncHint: compactPostHint,
      onSuccessfulSwitch: compactPreviewHint,
      howToRetrieveFull: alreadySwitched || verifyReadOnly ? "Do NOT re-run switch. Run status." : "Narrow with --limit.",
    });
    serialized = JSON.stringify(minimal);
    if (serialized.length > limit && typeof minimal.targetId === "string" && minimal.targetId.length > 32) {
      minimal.targetId = minimal.targetId.slice(0, 32);
      serialized = JSON.stringify(minimal);
    }
    if (serialized.length > limit) {
      delete minimal.howToRetrieveFull;
      serialized = JSON.stringify(minimal);
    }
    if (serialized.length > limit) {
      // Preserve the recovery steps even for long platform names or escaped target IDs.
      delete minimal.targetId;
      if (minimal.switchDetected) delete minimal.switchDetected.detectedAtIso;
      serialized = JSON.stringify(minimal);
    }
  }

  process.stdout.write(`${serialized}\n`);
  if (exitCode !== 0) process.exitCode = exitCode;
}

function resolveCockpitDir() {
  if (process.env.COCKPIT_TOOLS_HOME) return path.resolve(process.env.COCKPIT_TOOLS_HOME);
  const candidates = [path.join(os.homedir(), ".cockpit_tools")];
  if (process.env.USERPROFILE) {
    candidates.push(path.join(process.env.USERPROFILE, ".cockpit_tools"));
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

function readJsonFileSafely(filePath, label) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link for ${label}: ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Expected regular file for ${label}: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readServerConfig() {
  const explicit = process.env.COCKPIT_SERVER_JSON
    ? path.resolve(process.env.COCKPIT_SERVER_JSON)
    : path.join(resolveCockpitDir(), "server.json");

  if (!fs.existsSync(explicit)) {
    throw new Error(
      `Cockpit-Tools server.json not found at ${explicit}. Start Cockpit-Tools desktop so its local automation WebSocket is active.`,
    );
  }
  const parsed = readJsonFileSafely(explicit, "Cockpit server.json");
  if (parsed.automation_version !== AUTOMATION_VERSION) {
    throw new Error(
      `Unsupported Cockpit automation_version '${parsed.automation_version}' (expected ${AUTOMATION_VERSION}).`,
    );
  }
  const port = Number(parsed.ws_port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ws_port '${parsed.ws_port}' in ${explicit}.`);
  }
  if (typeof parsed.auth_token !== "string" || parsed.auth_token.trim().length === 0) {
    throw new Error(`Missing non-empty auth_token in ${explicit}.`);
  }
  return {
    cockpitDir: path.dirname(explicit),
    wsPort: port,
    authToken: parsed.auth_token,
    appVersion: parsed.version ?? null,
  };
}

class CockpitConnectError extends Error {}

async function callCockpitAutomation(server, command, timeoutMs = 60_000, deferRetry = false) {
  const retryRead = !deferRetry && (command.operation === "list" || command.operation === "quota");
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendAutomationRequest(server, command, timeoutMs);
    } catch (err) {
      if (!retryRead || !(err instanceof CockpitConnectError) || attempt >= READ_RETRY_DELAYS_MS.length) throw err;
      await sleepMs(READ_RETRY_DELAYS_MS[attempt]);
    }
  }
}

async function sendAutomationRequest(server, command, timeoutMs) {
  const requestId = crypto.randomUUID();
  const frame = JSON.stringify({
    type: REQUEST_TYPE,
    payload: {
      version: AUTOMATION_VERSION,
      requestId,
      authToken: server.authToken,
      command,
    },
  });

  const url = `ws://127.0.0.1:${server.wsPort}`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let finished = false;
    let sent = false;

    const settle = async (fn, val) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      // Give single-connection servers time to release the slot before the next request.
      const waitForClose = command.operation === "list" || command.operation === "quota";
      if (waitForClose && sent && ws.readyState === WebSocket.CLOSING) {
        await new Promise((done) => {
          const grace = setTimeout(done, WS_CLOSE_GRACE_MS);
          ws.addEventListener("close", () => {
            clearTimeout(grace);
            done();
          }, { once: true });
        });
      }
      fn(val);
    };

    const timer = setTimeout(() => {
      settle(reject, new Error(`Cockpit-Tools WebSocket timed out after ${timeoutMs}ms (${url}).`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      if (finished) return;
      try {
        ws.send(frame);
        sent = true;
      } catch (err) {
        settle(reject, new CockpitConnectError(err.message));
      }
    });

    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg?.type !== RESPONSE_TYPE || msg?.payload?.requestId !== requestId) return;
        const payload = msg.payload;
        if (payload.version !== undefined && payload.version !== AUTOMATION_VERSION) {
          settle(reject, new Error(`Cockpit response version mismatch: ${payload.version}`));
          return;
        }
        if (payload.status === "ok") {
          settle(resolve, payload.data);
        } else {
          settle(reject, new Error(`${payload.code || "AUTOMATION_ERROR"}: ${payload.message || "Request failed"}`));
        }
      } catch (err) {
        settle(reject, err);
      }
    });

    const failConnection = (message) => {
      settle(reject, new CockpitConnectError(message));
    };
    ws.addEventListener("error", (ev) => {
      const detail = ev?.error?.message || ev?.message || "connection refused";
      failConnection(`Cannot connect to Cockpit-Tools at ${url}: ${detail}`);
    });

    ws.addEventListener("close", (ev) => {
      if (!finished) {
        failConnection(`Cockpit-Tools WebSocket closed before replying (${url}, code ${ev.code}).`);
      }
    });
  });
}

function normalizeAccountId(value) {
  if (typeof value === "string") return value.trim() || null;
  return Number.isSafeInteger(value) ? String(value) : null;
}

function indexCurrentId(state) {
  return normalizeAccountId(state?.current_id) ?? normalizeAccountId(state?.current_account_id) ??
    normalizeAccountId(state?.currentAccountId);
}

function listMarksCurrent(account) {
  return [account.current, account.isCurrent, account.is_current].some(
    (flag) => flag === true || flag === 1 || (typeof flag === "string" && /^(true|1)$/i.test(flag.trim())),
  );
}

function readPlatformSqliteIndexId(db) {
  const cols = db.prepare("PRAGMA table_info(account_index_state)").all().map((c) => c.name);
  if (!cols.includes("state")) return null;
  const where = cols.includes("singleton") ? "WHERE singleton = 1" : "";
  const row = db.prepare(`SELECT state FROM account_index_state ${where} LIMIT 1`).get();
  if (!row || row.state == null || row.state === "") return null;
  if (typeof row.state !== "string") throw new Error("Cannot verify the Cockpit account index.");
  // Quota writebacks also advance the index revision. Only the selected ID matters here.
  return indexCurrentId(JSON.parse(row.state));
}

function readCockpitCurrentAccountId(cockpitDir, platform) {
  let readError = false;
  // 1. Check unified provider_current_accounts.sqlite
  const unifiedDbPath = path.join(cockpitDir, "provider_current_accounts.sqlite");
  if (fs.existsSync(unifiedDbPath)) {
    try {
      const db = new DatabaseSync(unifiedDbPath, { open: true, readOnly: true });
      try {
        const cols = db.prepare("PRAGMA table_info(current_refs)").all().map((c) => c.name);
        if (cols.includes("platform") && cols.includes("account_id")) {
          const row = db.prepare("SELECT account_id FROM current_refs WHERE platform = ?").get(platform);
          const currentId = normalizeAccountId(row?.account_id);
          if (currentId) return { currentId, source: "provider_current_accounts.sqlite", readError: false };
        }
      } finally {
        db.close();
      }
    } catch {
      readError = true;
    }
  }

  // 2. Check <platform>_accounts.sqlite -> account_index_state.state.current_id
  const dbStem = platform === "antigravity_ide" ? "antigravity" : platform.replace(/-/g, "_");
  const platformDbPath = path.join(cockpitDir, `${dbStem}_accounts.sqlite`);
  let platformReadError = false;
  if (fs.existsSync(platformDbPath)) {
    try {
      const db = new DatabaseSync(platformDbPath, { open: true, readOnly: true });
      try {
        const currentId = readPlatformSqliteIndexId(db);
        if (currentId) return { currentId, source: `${dbStem}_accounts.sqlite`, readError };
      } finally {
        db.close();
      }
    } catch {
      platformReadError = true;
      readError = true;
    }
  }

  // 3. Check <platform>_accounts/index.json (only when platform SQLite returned no valid ID without error)
  const indexJsonPath = path.join(cockpitDir, `${dbStem}_accounts`, "index.json");
  if (!platformReadError && fs.existsSync(indexJsonPath)) {
    try {
      const parsed = readJsonFileSafely(indexJsonPath, "account index.json");
      const currentId = indexCurrentId(parsed);
      if (currentId) return { currentId, source: `${dbStem}_accounts/index.json`, readError };
    } catch {
      readError = true;
    }
  }

  return { currentId: null, source: null, readError };
}

function readCodexSqliteSummaries(cockpitDir) {
  const map = new Map();
  const dbPath = path.join(cockpitDir, "codex_accounts.sqlite");
  if (!fs.existsSync(dbPath)) return map;
  try {
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const rows = db.prepare("SELECT account_id, plan_type, provider_user_id FROM summaries").all();
      for (const r of rows) {
        if (r?.account_id) {
          map.set(String(r.account_id), {
            planType: r.plan_type ? String(r.plan_type).toLowerCase() : null,
            providerUserId: r.provider_user_id ? String(r.provider_user_id) : null,
          });
        }
      }
    } finally {
      db.close();
    }
  } catch {}
  return map;
}

function resolveCodexHome() {
  if (process.env.CODEX_HOME) return path.resolve(process.env.CODEX_HOME);
  return path.join(os.homedir(), ".codex");
}

function decodeJwtPayload(jwt) {
  if (typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function readLocalCodexAuth() {
  const authPath = path.join(resolveCodexHome(), "auth.json");
  const stat = fs.lstatSync(authPath, { throwIfNoEntry: false });
  if (!stat) return { local: null, auth: null };
  const mtimeMs = Math.trunc(stat.mtimeMs);
  try {
    const raw = readJsonFileSafely(authPath, "Codex auth.json");
    const idClaims = decodeJwtPayload(raw?.tokens?.id_token) || {};
    const accessClaims = decodeJwtPayload(raw?.tokens?.access_token) || {};
    const idAuth = idClaims["https://api.openai.com/auth"];
    const accessAuth = accessClaims["https://api.openai.com/auth"];
    const text = (v) => typeof v === "string" ? v.trim() || null : null;
    const email = text(idClaims.email) || text(accessClaims["https://api.openai.com/profile"]?.email);
    const workspaceAccountId =
      text(raw?.tokens?.account_id) || text(accessAuth?.chatgpt_account_id) || text(idAuth?.chatgpt_account_id);
    const userId = text(accessAuth?.chatgpt_user_id) || text(accessAuth?.user_id) ||
      text(idAuth?.chatgpt_user_id) || text(idAuth?.user_id);
    const planType = text(accessAuth?.chatgpt_plan_type) || text(idAuth?.chatgpt_plan_type);
    const local = {
      authFile: redactHomePath(authPath),
      authMode: raw?.auth_mode ?? null,
      email: email?.toLowerCase() || null,
      userId,
      workspaceAccountId,
      planType: planType?.toLowerCase() || null,
    };

    // Only keep equality checks in the internal snapshot. Never attach credentials,
    // session IDs or their digests to the public client identity.
    const { tokens, last_refresh, ...other } = raw;
    const { access_token, refresh_token, id_token, ...metadata } = tokens || {};
    const digest = (parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    const loginAtMs = Math.max(timestampMs(idClaims.auth_time) || 0, timestampMs(accessClaims.auth_time) || 0);
    const lastRefreshMs = timestampMs(last_refresh) || 0;
    // A renewed token can repeat a session ID already asserted by the other token.
    const sessionIds = new Set([idClaims.sid, idClaims.session_id, accessClaims.sid, accessClaims.session_id]
      .map(text).filter(Boolean));
    const auth = {
      mtimeMs, loginAtMs, lastRefreshMs,
      oauth: Boolean(workspaceAccountId && (userId || local.email) && (id_token || access_token) &&
        !raw.OPENAI_API_KEY && !raw.personal_access_token),
      refreshedAtMs: Math.max(lastRefreshMs, loginAtMs ? timestampMs(accessClaims.iat) || 0 : 0),
      hasId: Boolean(text(id_token)),
      hasAccess: Boolean(text(access_token)),
      hasRefresh: Boolean(text(refresh_token)),
      rotation: digest([access_token, refresh_token, last_refresh, loginAtMs ? id_token : null]),
      session: digest([
        Object.entries(other).sort(), Object.entries(metadata).sort(), loginAtMs,
        [...sessionIds].sort(),
        text(idAuth?.chatgpt_account_id) || workspaceAccountId, text(accessAuth?.chatgpt_account_id) || workspaceAccountId,
      ]),
    };
    return { local, auth };
  } catch {
    return { local: null, auth: { mtimeMs } };
  }
}

function timestampMs(value, assumeUtc = false) {
  const raw = String(value ?? "").trim();
  let ms;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    ms = n < 1e11 ? n * 1000 : n;
  } else if (/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}/.test(raw)) {
    // SQLite datetime() writes UTC without a zone. Preserve explicit offsets.
    const iso = raw.slice(0, 10) + "T" + raw.slice(11).replace(/z$/, "Z");
    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(iso);
    ms = Date.parse(assumeUtc && !hasZone ? iso + "Z" : iso);
  }
  return Number.isFinite(ms) && ms >= 0 && ms <= 8.64e15 ? Math.trunc(ms) : null;
}

function readPlatformSwitchActivity(cockpitDir, platform, accounts = null) {
  const stem = platform === "antigravity_ide" ? "antigravity" : platform.replace(/-/g, "_");
  const current = readCockpitCurrentAccountId(cockpitDir, platform);
  const { local, auth } = platform === "codex" ? readLocalCodexAuth() : { local: null, auth: null };
  const times = new Map();
  const timeSignals = new Map();
  function record(source, id, value, signal = source) {
    const ms = timestampMs(value);
    const key = `${source}:${id}`;
    if (!ms || ms <= (times.get(key) || 0)) return;
    times.set(key, ms);
    timeSignals.set(key, signal);
  }
  function readDb(name, inspect) {
    const file = path.join(cockpitDir, name);
    if (!fs.existsSync(file)) return;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      inspect(db);
    } finally {
      db.close();
    }
  }
  let indexId = null;
  let indexSource = `${stem}_accounts.sqlite`;
  readDb(`${stem}_accounts.sqlite`, (db) => {
    const columns = db.prepare("PRAGMA table_info(summaries)").all().map((c) => c.name);
    if (columns.includes("last_used")) {
      const id = columns.includes("account_id") ? "account_id" : columns.includes("id") ? "id" : "NULL";
      for (const row of db.prepare(`SELECT ${id} AS key, last_used FROM summaries`).iterate()) {
        record("summaries.last_used", row.key ?? "", row.last_used);
      }
    }
    try {
      indexId = readPlatformSqliteIndexId(db);
    } catch {
      throw new Error("Cannot verify the Cockpit account index.");
    }
  });
  if (!indexId) {
    const indexJsonPath = path.join(cockpitDir, `${stem}_accounts`, "index.json");
    if (fs.existsSync(indexJsonPath)) {
      try {
        indexId = indexCurrentId(readJsonFileSafely(indexJsonPath, "account index.json"));
        indexSource = `${stem}_accounts/index.json`;
      } catch {
        throw new Error("Cannot verify the Cockpit account index.");
      }
    }
  }
  let historyCount = 0;
  let historyMaxSeq = 0;
  readDb("switch_history.sqlite", (db) => {
    const columns = db.prepare("PRAGMA table_info(history)").all().map((c) => c.name);
    if (!columns.includes("timestamp") || !columns.includes("scope")) return;
    const seqExpr = columns.includes("sequence") ? "CAST(sequence AS INTEGER)" : "rowid";
    const history = db.prepare(`
      SELECT timestamp, ${seqExpr} AS seq FROM history WHERE lower(trim(scope)) IN (?, ?)
    `);
    let latest = 0;
    for (const row of history.iterate(platform, stem)) {
      historyCount++;
      historyMaxSeq = Math.max(historyMaxSeq, row.seq ?? 0);
      latest = Math.max(latest, timestampMs(row.timestamp, true) || 0);
    }
    if (latest) times.set("history.timestamp:", latest);
  });
  if (accounts) {
    for (const a of accounts) {
      record("list.last_used", a.id, a.last_used);
      record("list.last_used", a.id, a.lastUsed, "list.lastUsed");
      record("list.switchedAt", a.id, a.switchedAt);
    }
  }
  return {
    current: !current.currentId && indexId
      ? { currentId: indexId, source: indexSource, readError: Boolean(current.readError) }
      : current,
    indexId, historyCount, historyMaxSeq, local, auth, times, timeSignals,
    listCurrent: accounts?.filter(listMarksCurrent).map((a) => normalizeAccountId(a.id)).sort(),
    latestSwitchAtIso: latestActivityIso(times, auth?.mtimeMs),
  };
}

function latestActivityIso(times, authTime = 0) {
  const latestMs = Math.max(authTime, ...times.values());
  return latestMs ? new Date(latestMs).toISOString() : undefined;
}

function hasCurrentId(activity, id) {
  return id && (activity.current.currentId === id || activity.indexId === id ||
    (activity.listCurrent?.length === 1 && activity.listCurrent[0] === id));
}

function isCodexRenewal(activity, baseline, opts) {
  const { auth, local } = activity;
  if (!auth?.oauth) return false;
  if (baseline) {
    return baseline.auth?.oauth && baseline.auth.session === auth.session &&
      JSON.stringify(baseline.local) === JSON.stringify(local) &&
      !credentialsRegressed(baseline.auth, auth) && baseline.auth.rotation !== auth.rotation;
  }
  const fromPlan = normalizePlan(opts.fromPlan);
  if (fromPlan && normalizePlan(local.planType) !== fromPlan) return false;
  // Before startup there is no earlier token snapshot. Require a matching
  // observed source and a refresh timestamp consistent with this file write.
  const sameSource = opts.fromWorkspaceId
    ? identityKey(local.workspaceAccountId) === identityKey(opts.fromWorkspaceId)
    : opts.fromAccountId && identityKey(opts.fromAccountId) === identityKey(activity.current.currentId);
  // JWT auth_time has only second precision. A login in the observation
  // second could have happened after the read began.
  const observedSecond = Math.floor(opts.observedAtMs / 1000) * 1000;
  return sameSource && (!opts.fromEmail || identityKey(opts.fromEmail) === identityKey(local.email)) &&
    auth.loginAtMs < observedSecond && auth.refreshedAtMs >= observedSecond &&
    Math.abs(auth.mtimeMs - auth.refreshedAtMs) < 1000;
}

function credentialsRegressed(before, after) {
  if (!before) return false;
  if ((before.hasId && !after?.hasId) || (before.hasAccess && !after?.hasAccess) ||
      (before.hasRefresh && !after?.hasRefresh)) return true;
  // Compare persisted refresh times within one session. A newer access-token
  // iat must not conceal a rollback. Other sessions have independent clocks.
  return before.session === after?.session && before.lastRefreshMs > after?.lastRefreshMs;
}

function switchActivitySignals(activity, baseline, opts) {
  const signals = new Set();
  const { observedAtMs } = opts;
  const { auth } = activity;
  if (auth && (baseline ? auth.mtimeMs !== baseline.auth?.mtimeMs : auth.mtimeMs > observedAtMs) &&
      !isCodexRenewal(activity, baseline, opts)) signals.add("auth.mtimeMs");
  if (baseline?.auth?.session && auth?.session && baseline.auth.session !== auth.session) signals.add("auth.session");
  if (activity?.current?.readError || baseline?.current?.readError) signals.add("identity_unverified");
  if (credentialsRegressed(baseline?.auth, auth)) signals.add("identity_unverified");
  const observedSecond = Math.floor(observedAtMs / 1000) * 1000;
  for (const [key, ms] of activity.times) {
    // The first List has no List baseline. Later snapshots may backfill old
    // timestamps or change the spelling of the same field.
    const source = key.slice(0, key.indexOf(":"));
    const comparable = baseline && (baseline.listCurrent || !source.startsWith("list."));
    const previous = baseline?.times.get(key);
    if (ms <= (previous ?? 0)) continue;
    // A known timestamp advancing is independent of the caller's clock. For a
    // missing/default prior value, only count evidence in the observation window.
    if (ms > observedAtMs || previous > 0 || (comparable && ms >= observedSecond)) {
      signals.add(activity.timeSignals.get(key) ?? source);
    }
  }
  if (baseline) {
    // Some versions populate an optional marker from another source during List.
    // Never suppress a change between two different positive IDs, even if another source lags.
    function changedId(before, after) {
      if (before === after) return false;
      if (!before) return !hasCurrentId(baseline, after);
      if (!after) return !hasCurrentId(activity, before);
      return true;
    }
    if (changedId(baseline.current.currentId, activity.current.currentId) || changedId(baseline.indexId, activity.indexId)) {
      signals.add("current_id");
    }
    if (activity.historyCount > baseline.historyCount || activity.historyMaxSeq > baseline.historyMaxSeq) {
      signals.add("history.sequence");
    }
    const before = baseline.listCurrent;
    const after = activity.listCurrent;
    if (before && after && JSON.stringify(before) !== JSON.stringify(after)) {
      if (before.length > 1 || after.length > 1 || changedId(before[0], after[0])) signals.add("list.current");
    }
    if (JSON.stringify(baseline.local) !== JSON.stringify(activity.local)) signals.add("client_identity");
  }
  return signals;
}

function normalizeEpochSec(val) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  if (typeof val === "string" && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e12 ? Math.floor(asNum / 1000) : Math.floor(asNum);
    }
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function normalizePlan(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return null;
  const chatgptPlan = s.match(/^chatgpt[\s_-]*(free|go|plus|pro|edu|team|enterprise|business)(?:[\s_-]*plan)?$/);
  if (chatgptPlan) return chatgptPlan[1];
  if (s.includes("team")) return "team";
  if (s.includes("enterprise")) return "enterprise";
  if (s.includes("business")) return "business";
  return s;
}

function parseFiniteNum(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function compactObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

function evaluatePlatformQuota(platform, quotaResp, nowSec) {
  const snap = quotaResp?.quota ?? quotaResp ?? {};
  const status = snap?.status ?? "unknown";
  const updatedAt = normalizeEpochSec(snap?.updatedAt);
  const data = snap?.data ?? null;

  const rawWindows = [];
  let resetCreditsAvailable = null;
  let resetCardExpiresAt = null;
  let explicitBlocked = status === "failed" || status === "unavailable" || status === "unknown";
  let creditOnly = false;
  const summaryStale = status === "stale" || snap.summaryStale === true || snap.summary_stale === true ||
    data?.summaryStale === true || data?.summary_stale === true;
  const extraCreditItems = [];
  let hasActionableExtraCredits = false;
  let creditAutoFallbackRisk = false;
  let priorOverageRecorded = false;

  const addWindow = (name, remainingPercentRaw, resetAtRaw) => {
    if (remainingPercentRaw === undefined || remainingPercentRaw === null) return;
    const parsed = parseFiniteNum(remainingPercentRaw);
    if (parsed === null) {
      explicitBlocked = true;
      return;
    }
    const clamped = Math.max(0, Math.min(100, parsed));
    const resetAt = normalizeEpochSec(resetAtRaw);
    rawWindows.push({ name, remainingPercent: clamped, resetAt });
  };
  const addUsedPercentWindow = (name, usedPercentRaw, resetAtRaw) => {
    if (usedPercentRaw === undefined || usedPercentRaw === null) return;
    const parsed = parseFiniteNum(usedPercentRaw);
    if (parsed === null) {
      explicitBlocked = true;
      return;
    }
    addWindow(name, 100 - parsed, resetAtRaw);
  };
  const addRatioWindow = (name, numRaw, denRaw, resetAtRaw, { invertUsed = false } = {}) => {
    const den = parseFiniteNum(denRaw);
    const num = parseFiniteNum(numRaw);
    if (den !== null && den > 0 && num !== null) {
      const pct = invertUsed ? ((den - num) / den) * 100 : (num / den) * 100;
      addWindow(name, pct, resetAtRaw);
      return true;
    }
    if ((numRaw !== undefined && numRaw !== null && num === null) || (denRaw !== undefined && denRaw !== null && den === null)) {
      explicitBlocked = true;
    }
    return false;
  };

  const addExtraCredit = (item, { autoFallback = false, actionable = false, recordedUsage = false } = {}) => {
    extraCreditItems.push(compactObject(item));
    if (autoFallback) creditAutoFallbackRisk = true;
    if (actionable || autoFallback) hasActionableExtraCredits = true;
    if (recordedUsage) priorOverageRecorded = true;
  };

  const inspectResetCredits = (obj) => {
    const avail =
      parseFiniteNum(obj?.resetCreditsAvailable) ??
      parseFiniteNum(obj?.rateLimitResetCredits?.availableCount);
    const exp = normalizeEpochSec(
      obj?.resetCreditsNextExpiresAt ?? obj?.rateLimitResetCredits?.nextExpiresAt,
    );
    if (avail !== null) resetCreditsAvailable = avail;
    if (exp !== null) resetCardExpiresAt = exp;
    if (avail !== null && avail > 0) {
      addExtraCredit(
        {
          kind: "reset_credits",
          available: avail,
          nextExpiresAt: exp,
        },
        { autoFallback: false, actionable: true, recordedUsage: false },
      );
    }
  };

  const inspectOverageObject = (kind, raw) => {
    if (raw === null || raw === undefined || raw === false) return;
    if (raw === true) {
      addExtraCredit({ kind, enabled: true }, { autoFallback: true, actionable: true });
      return;
    }
    const directNum = parseFiniteNum(raw);
    if (directNum !== null) {
      if (directNum > 0) {
        addExtraCredit({ kind, amount: directNum }, { autoFallback: true, actionable: true, recordedUsage: true });
      }
      return;
    }
    if (typeof raw !== "object") return;
    const enabled =
      raw.enabled === true || raw.isEnabled === true || raw.is_enabled === true
        ? true
        : raw.enabled === false || raw.isEnabled === false || raw.is_enabled === false
          ? false
          : null;
    const usedPercent = parseFiniteNum(raw.usedPercent ?? raw.utilization ?? raw.percentage);
    const usedAmount = parseFiniteNum(
      raw.usedCents ?? raw.used_cents ?? raw.usedCredits ?? raw.used_credits ?? raw.used ?? raw.amount,
    );
    const limitAmount = parseFiniteNum(
      raw.limitCents ?? raw.limit_cents ?? raw.monthlyLimit ?? raw.monthly_limit ?? raw.limit ?? raw.total,
    );
    const remaining = parseFiniteNum(raw.remaining ?? raw.balance ?? raw.available);
    const unlimited = raw.unlimited === true ? true : null;
    const resetAt = normalizeEpochSec(raw.resetAt ?? raw.resetsAt ?? raw.resets_at ?? raw.resetDate);

    const explicitlyDepleted =
      (remaining !== null && remaining <= 0) ||
      (limitAmount !== null && limitAmount > 0 && usedAmount !== null && usedAmount >= limitAmount) ||
      (usedPercent !== null && usedPercent >= 100);

    const hasRemainingBudget =
      enabled !== false &&
      !explicitlyDepleted &&
      (unlimited === true ||
        (remaining !== null && remaining > 0) ||
        (limitAmount !== null && limitAmount > 0 && (usedAmount === null || usedAmount < limitAmount)) ||
        (enabled === true && usedPercent === null && remaining === null && limitAmount === null) ||
        (usedPercent !== null && usedPercent < 100));
    const hasRecordedUsage =
      (usedPercent !== null && usedPercent > 0) || (usedAmount !== null && usedAmount > 0);

    if (hasRemainingBudget || hasRecordedUsage) {
      addExtraCredit(
        {
          kind,
          enabled,
          unlimited,
          usedPercent,
          usedAmount,
          limitAmount,
          remaining,
          resetAt,
        },
        { autoFallback: hasRemainingBudget, actionable: hasRemainingBudget, recordedUsage: hasRecordedUsage },
      );
    }
  };

  const inspectCreditPool = (kind, raw, { forceDisableAutoFallback = false } = {}) => {
    if (raw === null || raw === undefined || raw === false) return;
    if (raw === true) {
      addExtraCredit(
        { kind, enabled: true },
        { autoFallback: !forceDisableAutoFallback, actionable: true },
      );
      return;
    }
    const directNum = parseFiniteNum(raw);
    if (directNum !== null) {
      if (directNum > 0) {
        addExtraCredit(
          { kind, remaining: directNum },
          { autoFallback: !forceDisableAutoFallback, actionable: true },
        );
      }
      return;
    }
    if (Array.isArray(raw)) {
      let totalRem = 0;
      let anyEnabled = false;
      let anyAutoFallback = false;
      for (const entry of raw) {
        if (typeof entry === "number" && Number.isFinite(entry) && entry > 0) {
          totalRem += entry;
          if (!forceDisableAutoFallback) anyAutoFallback = true;
        } else if (entry && typeof entry === "object") {
          const disabled =
            forceDisableAutoFallback ||
            entry.enabled === false ||
            entry.isEnabled === false ||
            entry.is_enabled === false;
          const rem =
            parseFiniteNum(entry.remaining ?? entry.available ?? entry.balance ?? entry.amount) ??
            (parseFiniteNum(entry.total) !== null && parseFiniteNum(entry.used) !== null
              ? Math.max(0, parseFiniteNum(entry.total) - parseFiniteNum(entry.used))
              : null);
          const depleted = rem !== null && rem <= 0 && entry.unlimited !== true;
          if (rem !== null && rem > 0) {
            totalRem += rem;
            if (!disabled) anyAutoFallback = true;
          }
          if (!disabled && !depleted && (entry.enabled === true || entry.hasCredits === true || entry.unlimited === true)) {
            anyEnabled = true;
            anyAutoFallback = true;
          }
        }
      }
      if (totalRem > 0 || anyEnabled) {
        addExtraCredit(
          { kind, remaining: totalRem > 0 ? totalRem : null, enabled: anyEnabled || null },
          { autoFallback: anyAutoFallback, actionable: true },
        );
      }
      return;
    }
    if (typeof raw !== "object") return;
    const disabled =
      forceDisableAutoFallback || raw.enabled === false || raw.isEnabled === false || raw.is_enabled === false;
    const hasCredits = raw.hasCredits === true || raw.has_credits === true;
    const unlimited = raw.unlimited === true;
    const enabled = raw.enabled === true || raw.isEnabled === true || raw.is_enabled === true;
    const used = parseFiniteNum(raw.used ?? raw.usedCredits ?? raw.used_credits);
    const total = parseFiniteNum(raw.total ?? raw.limit ?? raw.entitlement);
    const balance =
      parseFiniteNum(raw.balance ?? raw.remaining ?? raw.available ?? raw.amount) ??
      (total !== null && used !== null ? Math.max(0, total - used) : null);
    const explicitlyDepleted = balance !== null && balance <= 0 && !unlimited;
    const hasPositiveBalance = balance !== null && balance > 0;
    const hasResource = !explicitlyDepleted && (hasCredits || unlimited || enabled || hasPositiveBalance);
    if (hasResource) {
      addExtraCredit(
        {
          kind,
          hasCredits: hasCredits || hasPositiveBalance || null,
          unlimited: unlimited || null,
          enabled: disabled ? false : enabled || null,
          balance,
          total,
          used,
        },
        { autoFallback: !disabled, actionable: true, recordedUsage: used !== null && used > 0 },
      );
    } else if (used !== null && used > 0) {
      addExtraCredit(
        { kind, enabled: disabled ? false : enabled || null, balance, total, used },
        { autoFallback: false, actionable: false, recordedUsage: true },
      );
    }
  };

  if (data && typeof data === "object") {
    if (
      data.forbidden === true ||
      data.exhausted === true ||
      data.ordinaryUsageAllowed === false ||
      (typeof data.rateLimitReachedType === "string" && data.rateLimitReachedType.trim().length > 0)
    ) {
      explicitBlocked = true;
    }

    if (platform === "codex") {
      if (data.hourly) addWindow("hourly", data.hourly.remainingPercent, data.hourly.resetAt);
      if (data.weekly) addWindow("weekly", data.weekly.remainingPercent, data.weekly.resetAt);
      inspectResetCredits(data);
      inspectCreditPool("codex_credits", data.credits);
      inspectOverageObject("codex_extra_usage", data.extraUsage ?? data.extra_usage);
      inspectOverageObject("codex_overage", data.overage);
      if (rawWindows.length === 0 && data.providerUsage) {
        const pu = data.providerUsage;
        const puRem = parseFiniteNum(pu.remaining);
        const puLimit = parseFiniteNum(pu.quotaLimit);
        const puBal = parseFiniteNum(pu.balance);
        const hasPaidBalance =
          pu.quotaUnlimited === true ||
          (puRem !== null && puRem > 0) ||
          (puBal !== null && puBal > 0);
        creditOnly = true;
        if (hasPaidBalance) {
          addExtraCredit(
            {
              kind: "provider_balance",
              unlimited: pu.quotaUnlimited === true || null,
              remaining: puRem,
              quotaLimit: puLimit,
              balance: puBal,
            },
            { autoFallback: true, actionable: true },
          );
        }
      }
    } else if (platform === "claude_manager") {
      if (data.fiveHour) addUsedPercentWindow("fiveHour", data.fiveHour.usedPercent, data.fiveHour.resetAt);
      if (data.sevenDay) addUsedPercentWindow("sevenDay", data.sevenDay.usedPercent, data.sevenDay.resetAt);
      if (data.sevenDaySonnet) addUsedPercentWindow("sevenDaySonnet", data.sevenDaySonnet.usedPercent, data.sevenDaySonnet.resetAt);
      inspectResetCredits(data);
      inspectOverageObject("claude_extra_usage", data.extraUsage ?? data.extra_usage);
      inspectOverageObject("claude_overage_limit", data.overageSpendLimit);
    } else if (platform === "antigravity" || platform === "antigravity_ide") {
      if (Array.isArray(data.models) && data.models.length > 0) {
        for (const m of data.models) {
          const hasRemPct = m?.remainingPercent !== undefined && m?.remainingPercent !== null;
          const hasPctField = m?.percentage !== undefined && m?.percentage !== null;
          const hasRemFrac = m?.remaining_fraction !== undefined && m?.remaining_fraction !== null;
          const remPct = parseFiniteNum(m?.remainingPercent);
          const pctField = parseFiniteNum(m?.percentage);
          const remFrac = parseFiniteNum(m?.remaining_fraction);
          if ((hasRemPct && remPct === null) || (hasPctField && pctField === null) || (hasRemFrac && remFrac === null)) {
            explicitBlocked = true;
            continue;
          }
          let pct =
            remPct !== null
              ? remPct
              : pctField !== null
                ? pctField
                : remFrac !== null
                  ? remFrac * 100
                  : null;
          if (m?.summary_exhausted === true || m?.summaryExhausted === true) {
            pct = 0;
          }
          if (pct !== null) {
            addWindow(m.name || m.id || "model", pct, m.resetAt ?? m.reset_time ?? m.resetTime);
          }
        }
      }
      const g1Disabled = data.useG1Credits === false;
      const hasExplicitCreditPoolField =
        data.credits !== undefined || data.aiCredits !== undefined || data.g1Credits !== undefined;
      inspectCreditPool("antigravity_ai_credits", data.credits, { forceDisableAutoFallback: g1Disabled });
      inspectCreditPool("antigravity_ai_credits", data.aiCredits, { forceDisableAutoFallback: g1Disabled });
      inspectCreditPool("antigravity_g1_credits", data.g1Credits, { forceDisableAutoFallback: g1Disabled });
      if (data.useG1Credits === true && !hasExplicitCreditPoolField) {
        addExtraCredit({ kind: "antigravity_g1_credits", enabled: true }, { autoFallback: true, actionable: true });
      }
    } else if (platform === "windsurf") {
      const p = data.plan || {};
      addWindow("daily", p.dailyRemainingPercent, p.dailyResetAt);
      addWindow("weekly", p.weeklyRemainingPercent, p.weeklyResetAt);
      if (rawWindows.length === 0 && p.promptCredits) {
        if (!addRatioWindow("promptCredits", p.promptCredits.remaining, p.promptCredits.total, data.resetDate)) {
          addRatioWindow("promptCredits", p.promptCredits.used, p.promptCredits.total, data.resetDate, { invertUsed: true });
        }
      }
      inspectCreditPool("windsurf_flex_credits", p.flexCredits ?? data.flexCredits);
      inspectCreditPool("windsurf_addon_credits", p.addOnCredits ?? data.addOnCredits);
      inspectOverageObject("windsurf_overage", data.overage ?? p.overage);
    } else if (platform === "github-copilot") {
      const w = data.windows || {};
      const seenKeys = new Set();
      for (const [k, v] of Object.entries(w)) {
        if (!v || typeof v !== "object") continue;
        const beforeLen = rawWindows.length;
        const remPct = parseFiniteNum(v.remainingPercent);
        const remNum = parseFiniteNum(v.remaining);
        const entNum = parseFiniteNum(v.entitlement);
        if (v.hasQuota === false) addWindow(k, 0, data.resetDate);
        else if (v.unlimited === true) addWindow(k, 100, data.resetDate);
        else if (remPct !== null) addWindow(k, remPct, data.resetDate);
        else if (remNum !== null && entNum !== null && entNum > 0) {
          addWindow(k, (remNum / entNum) * 100, data.resetDate);
        } else if (remNum !== null) {
          addWindow(k, remNum > 0 ? 100 : 0, data.resetDate);
        } else if (v.remainingPercent !== undefined || v.remaining !== undefined) {
          explicitBlocked = true;
        }
        if (rawWindows.length > beforeLen) seenKeys.add(k.toLowerCase());
      }
      if (data.limited && typeof data.limited === "object") {
        for (const [k, remRaw] of Object.entries(data.limited)) {
          const rem = parseFiniteNum(remRaw);
          if (rem !== null && !seenKeys.has(k.toLowerCase())) {
            addWindow(`limited_${k}`, rem > 0 ? 100 : 0, data.limitedResetAt ?? data.resetDate);
          } else if (remRaw !== undefined && remRaw !== null && rem === null && !seenKeys.has(k.toLowerCase())) {
            explicitBlocked = true;
          }
        }
      }
      inspectOverageObject("copilot_overage", data.overage);
      inspectOverageObject("copilot_extra_usage", data.extraUsage);
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      inspectCreditPool("copilot_credits", data.credits);
    } else if (platform === "cursor") {
      if (data.plan) addUsedPercentWindow("plan", data.plan.usedPercent, data.plan.resetDate);
      inspectOverageObject("cursor_on_demand", data.onDemand);
      inspectOverageObject("cursor_usage_based", data.usageBased);
      inspectOverageObject("cursor_extra_usage", data.extraUsage);
      inspectOverageObject("cursor_overage", data.overage);
      inspectOverageObject("cursor_spend", data.spend);
    } else if (platform === "kiro" || platform.startsWith("qoder")) {
      const c = data.credits || {};
      const cUsedPct = parseFiniteNum(c.usedPercent);
      const cRem = parseFiniteNum(c.remaining);
      if (cUsedPct !== null) {
        addWindow("credits", 100 - cUsedPct, data.resetAt);
      } else if (addRatioWindow("credits", c.remaining, c.total, data.resetAt)) {
        // parsed
      } else if (addRatioWindow("credits", c.used, c.total, data.resetAt, { invertUsed: true })) {
        // parsed
      } else if (cRem !== null) {
        addWindow("credits", cRem > 0 ? 100 : 0, data.resetAt);
      } else if (c.usedPercent !== undefined || c.remaining !== undefined) {
        explicitBlocked = true;
      }
      inspectCreditPool("bonus_credits", data.bonus);
      inspectOverageObject("overage", data.overage);
      inspectOverageObject("extra_usage", data.extraUsage);
    } else if (platform === "zcode") {
      if (!addRatioWindow("quota", data.remaining, data.total, data.resetAt)) {
        addRatioWindow("quota", data.used, data.total, data.resetAt, { invertUsed: true });
      }
      inspectOverageObject("overage", data.overage);
      inspectOverageObject("extra_usage", data.extraUsage);
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      inspectCreditPool("extra_credits", data.credits);
    } else if (platform === "zed") {
      const ts = data.tokenSpend || {};
      if (!addRatioWindow("tokenSpend", ts.remainingCents, ts.limitCents, data.billingPeriodEndAt)) {
        addRatioWindow("tokenSpend", ts.usedCents, ts.limitCents, data.billingPeriodEndAt, { invertUsed: true });
      }
      inspectOverageObject("overage", data.overage);
      inspectOverageObject("extra_usage", data.extraUsage);
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      inspectCreditPool("extra_credits", data.credits);
    } else if (platform.startsWith("trae")) {
      const b = data.basic || {};
      if (!addRatioWindow("basic", b.remaining, b.total, data.planResetAt ?? data.resetDate)) {
        addRatioWindow("basic", b.used, b.total, data.planResetAt ?? data.resetDate, { invertUsed: true });
      }
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      inspectCreditPool("bonus_credits", data.bonus);
    } else if (platform.startsWith("codebuddy") || platform.startsWith("workbuddy")) {
      if (Array.isArray(data.packages)) {
        for (const pkg of data.packages) {
          addRatioWindow(pkg?.name || "package", pkg?.remaining, pkg?.total, pkg?.resetDate);
        }
      }
      inspectOverageObject("overage", data.overage);
      inspectOverageObject("extra_usage", data.extraUsage);
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      inspectCreditPool("extra_credits", data.credits);
    } else if (platform === "minimaxcode") {
      const hasPurchased = data.purchasedRemaining !== undefined && data.purchasedRemaining !== null;
      const hasGifted = data.giftedRemaining !== undefined && data.giftedRemaining !== null;
      const hasTotalRem = data.remaining !== undefined && data.remaining !== null;
      const purchased = parseFiniteNum(data.purchasedRemaining);
      const gifted = parseFiniteNum(data.giftedRemaining);
      const totalRem = parseFiniteNum(data.remaining);
      if ((hasPurchased && purchased === null) || (hasGifted && gifted === null) || (hasTotalRem && totalRem === null)) {
        explicitBlocked = true;
      }
      if (purchased !== null && purchased > 0) {
        addExtraCredit({ kind: "purchased_credits", remaining: purchased }, { autoFallback: true, actionable: true });
      }
      if (gifted !== null) {
        addWindow("gifted", gifted > 0 ? 100 : 0, null);
        if (gifted <= 0 && purchased !== null && purchased > 0) {
          creditOnly = true;
        }
      } else if (totalRem !== null && !hasGifted) {
        if (purchased !== null && purchased > 0 && totalRem <= purchased) {
          creditOnly = true;
        } else {
          addWindow("credits", totalRem > 0 ? 100 : 0, null);
        }
      } else if (purchased !== null && !hasGifted && !hasTotalRem) {
        creditOnly = true;
      }
    } else {
      // Generic schema support (grok & future Cockpit platforms): never synthesize 100% without window evidence
      if (data.remainingPercent !== undefined) {
        addWindow("quota", data.remainingPercent, data.resetAt ?? data.resetDate);
      } else if (data.usedPercent !== undefined) {
        addUsedPercentWindow("quota", data.usedPercent, data.resetAt ?? data.resetDate);
      } else if (addRatioWindow("quota", data.remaining, data.total, data.resetAt ?? data.resetDate)) {
        // parsed
      } else if (addRatioWindow("quota", data.used, data.total, data.resetAt ?? data.resetDate, { invertUsed: true })) {
        // parsed
      } else if (Array.isArray(data.packages) && data.packages.length > 0) {
        for (const pkg of data.packages) {
          addRatioWindow(pkg?.name || "package", pkg?.remaining, pkg?.total, pkg?.resetDate ?? data.resetAt);
        }
      }
      inspectResetCredits(data);
      inspectOverageObject("extra_usage", data.extraUsage ?? data.extra_usage);
      inspectOverageObject("overage", data.overage);
      inspectOverageObject("pay_as_you_go", data.payAsYouGoAmount);
      if (data.credits !== undefined) {
        inspectCreditPool("extra_credits", data.credits);
      }
    }
  }

  // Across all platforms, an account with zero periodic plan windows and actionable extra Credits is credit-only
  if (rawWindows.length === 0 && hasActionableExtraCredits) {
    creditOnly = true;
  }

  let windows = rawWindows;
  let primaryWindow = rawWindows[0] ?? null;
  let secondaryWindow = rawWindows[1] ?? null;

  if ((platform === "antigravity" || platform === "antigravity_ide") && rawWindows.length > 0) {
    const summaryPriority = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
    const byName = new Map(rawWindows.map((w) => [String(w.name).toLowerCase(), w]));
    const summaryWindows = [];
    for (const key of summaryPriority) {
      if (byName.has(key)) summaryWindows.push(byName.get(key));
    }
    for (const w of rawWindows) {
      const lower = String(w.name).toLowerCase();
      if (!summaryPriority.includes(lower) && (lower.endsWith("-5h") || lower.endsWith("-weekly"))) {
        summaryWindows.push(w);
      }
    }
    if (summaryWindows.length > 0) {
      const fiveHourSummaries = summaryWindows.filter((w) => String(w.name).toLowerCase().endsWith("-5h"));
      const weeklySummaries = summaryWindows.filter((w) => String(w.name).toLowerCase().endsWith("-weekly"));
      const pickMinWindow = (arr) =>
        arr.length === 0
          ? null
          : arr.reduce((best, cur) => (cur.remainingPercent < best.remainingPercent ? cur : best), arr[0]);

      primaryWindow = pickMinWindow(fiveHourSummaries) || summaryWindows[0] || rawWindows[0];
      secondaryWindow = pickMinWindow(weeklySummaries) || summaryWindows[1] || null;

      const minSummaryPct = Math.min(...summaryWindows.map((w) => w.remainingPercent));
      const summaryNameSet = new Set(summaryWindows.map((w) => w.name));
      const outliers = rawWindows.filter(
        (w) => !summaryNameSet.has(w.name) && (w.remainingPercent <= 0 || w.remainingPercent < minSummaryPct),
      );
      windows = [...summaryWindows, ...outliers];
    }
  }

  const includedQuotaExhausted = rawWindows.length > 0 && rawWindows.some((w) => w.remainingPercent <= 0);
  const usable =
    !explicitBlocked &&
    !creditOnly &&
    rawWindows.length > 0 &&
    rawWindows.every((w) => w.remainingPercent > 0);
  const bottleneckRemainingPercent =
    rawWindows.length > 0 ? Math.min(...rawWindows.map((w) => w.remainingPercent)) : null;

  const extraCredits = {
    present: extraCreditItems.length > 0,
    actionable: hasActionableExtraCredits,
    autoFallbackRisk: creditAutoFallbackRisk,
    burnRiskActive: Boolean((includedQuotaExhausted || creditOnly) && creditAutoFallbackRisk),
    ...(priorOverageRecorded ? { priorOverageRecorded: true } : {}),
    ...(extraCreditItems.length > 0 ? { items: extraCreditItems } : {}),
  };
  const creditProtectionTriggered = Boolean((includedQuotaExhausted || creditOnly) && extraCredits.actionable);

  const deadlines = [];
  for (const w of rawWindows) {
    if (typeof w.resetAt === "number" && w.resetAt > nowSec) {
      deadlines.push({ kind: `${w.name}_reset`, at: w.resetAt });
    }
  }
  if (typeof resetCardExpiresAt === "number" && resetCardExpiresAt > nowSec) {
    deadlines.push({ kind: "reset_card_expiry", at: resetCardExpiresAt });
  }
  deadlines.sort((a, b) => a.at - b.at);
  const nearestDeadline = deadlines[0] ?? null;

  // Earliest recovery time when currently unusable: all zeroed windows must reset
  let recoveryResetAt = null;
  let recoveryResetAtIncomplete = false;
  if (!usable && rawWindows.length > 0) {
    const zeroedWindows = rawWindows.filter((w) => w.remainingPercent <= 0);
    const blockingResets = zeroedWindows
      .filter((w) => typeof w.resetAt === "number")
      .map((w) => w.resetAt);
    if (zeroedWindows.length > 0 && blockingResets.length < zeroedWindows.length) {
      recoveryResetAtIncomplete = true;
    }
    if (blockingResets.length > 0) {
      recoveryResetAt = Math.max(...blockingResets);
    }
  }

  return {
    quotaStatus: status,
    updatedAt,
    usable,
    includedQuotaExhausted,
    creditOnly,
    creditProtectionTriggered,
    ...(summaryStale ? { summaryStale: true } : {}),
    ...(recoveryResetAtIncomplete ? { recoveryResetAtIncomplete: true } : {}),
    primaryRemainingPercent: primaryWindow?.remainingPercent ?? null,
    primaryResetAt: primaryWindow?.resetAt ?? null,
    secondaryRemainingPercent: secondaryWindow?.remainingPercent ?? null,
    secondaryResetAt: secondaryWindow?.resetAt ?? null,
    bottleneckRemainingPercent,
    resetCreditsAvailable,
    resetCardExpiresAt,
    extraCredits,
    nearestDeadlineAt: nearestDeadline?.at ?? null,
    nearestDeadlineKind: nearestDeadline?.kind ?? null,
    secondsUntilNearestDeadline: nearestDeadline ? nearestDeadline.at - nowSec : null,
    recoveryResetAt,
    windows,
  };
}

function rankCandidates(rows, strategy, excludeIds = new Set()) {
  const eligible = rows.filter((r) => !excludeIds.has(r.id) && r.usable);
  eligible.sort((a, b) => {
    // Prefer fresh non-stale quota summaries over stale summaries
    const staleA = a.summaryStale === true ? 1 : 0;
    const staleB = b.summaryStale === true ? 1 : 0;
    if (staleA !== staleB) return staleA - staleB;
    if (strategy === "nearest-deadline") {
      const dA = a.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER;
      const dB = b.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER;
      if (dA !== dB) return dA - dB;
      const sResetA = a.secondaryResetAt ?? Number.MAX_SAFE_INTEGER;
      const sResetB = b.secondaryResetAt ?? Number.MAX_SAFE_INTEGER;
      if (sResetA !== sResetB) return sResetA - sResetB;
      return (b.bottleneckRemainingPercent ?? 0) - (a.bottleneckRemainingPercent ?? 0);
    }
    if (strategy === "most-remaining") {
      const remA = a.secondaryRemainingPercent ?? a.bottleneckRemainingPercent ?? 0;
      const remB = b.secondaryRemainingPercent ?? b.bottleneckRemainingPercent ?? 0;
      if (remB !== remA) return remB - remA;
      const pA = a.primaryRemainingPercent ?? 0;
      const pB = b.primaryRemainingPercent ?? 0;
      if (pB !== pA) return pB - pA;
      return (a.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER);
    }
    // earliest-reset
    const rA = a.primaryResetAt ?? a.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER;
    const rB = b.primaryResetAt ?? b.nearestDeadlineAt ?? Number.MAX_SAFE_INTEGER;
    if (rA !== rB) return rA - rB;
    return (b.bottleneckRemainingPercent ?? 0) - (a.bottleneckRemainingPercent ?? 0);
  });
  return eligible;
}

const MAX_SESSION_SCAN_DEPTH = 6;

function walkRecentFiles(rootDir, cutoffMs, filterFn, out = [], depth = 0, errors = null) {
  if (depth > MAX_SESSION_SCAN_DEPTH) {
    if (errors) {
      errors.push(
        `Session directory scan exceeded max depth (${MAX_SESSION_SCAN_DEPTH}) at '${redactHomePath(rootDir)}'; drain state incomplete.`,
      );
    }
    return out;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return out;
    if (errors) {
      errors.push(
        `Failed to read session directory '${redactHomePath(rootDir)}': ${redactHomePathsInText(redactSensitiveText(err?.message || String(err)))}`,
      );
    }
    return out;
  }
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkRecentFiles(full, cutoffMs, filterFn, out, depth + 1, errors);
    } else if (entry.isFile()) {
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs >= cutoffMs && filterFn(full, entry.name, st)) {
          out.push({ full, name: entry.name, mtimeMs: st.mtimeMs, mtimeIso: st.mtime.toISOString(), size: st.size });
        }
      } catch (err) {
        if (err?.code !== "ENOENT" && errors) {
          errors.push(
            `Failed to stat session file '${redactHomePath(full)}': ${redactHomePathsInText(redactSensitiveText(err?.message || String(err)))}`,
          );
        }
      }
    }
  }
  return out;
}

function readTailLines(filePath, size, maxBytes = 98_304) {
  if (size <= 0) return [];
  const start = Math.max(0, size - maxBytes);
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split(/\r?\n/).filter(Boolean);
    return start > 0 ? lines.slice(1) : lines;
  } finally {
    fs.closeSync(fd);
  }
}

function extractUuid(text) {
  const m = String(text).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return m ? m[1] : null;
}

function inspectCodexRolloutState(fileInfo) {
  const threadId = extractUuid(fileInfo.name) || fileInfo.name;
  const lines = readTailLines(fileInfo.full, fileInfo.size);
  let state = "unknown";
  let lastEvent = null;
  let lastError = null;

  const terminalStates = new Set(["completed", "interrupted", "quota_exhausted", "error"]);

  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      const top = ev?.type;
      const sub = ev?.payload?.type;
      lastEvent = sub ? `${top}:${sub}` : top;

      if (top === "event_msg") {
        if (sub === "task_started" || sub === "turn_started" || sub === "user_message") {
          state = "running";
          lastError = null;
        } else if (
          sub === "agent_reasoning" ||
          sub === "item_started" ||
          sub === "exec_command_begin" ||
          sub === "token_count"
        ) {
          // Only mark unknown->running when task_started scrolled past tail buffer;
          // never flip an already-settled turn back to running on late teardown events.
          if (!terminalStates.has(state)) {
            state = "running";
          }
        } else if (sub === "task_complete" || sub === "turn_complete") {
          if (state !== "quota_exhausted" && state !== "error") {
            state = "completed";
          }
        } else if (sub === "turn_aborted" || sub === "interrupted") {
          if (state !== "quota_exhausted") {
            state = "interrupted";
          }
        } else if (sub === "error" || sub === "stream_error") {
          const msg = JSON.stringify(ev.payload || {});
          if (/usageLimitExceeded|usage limit|spend cap|out of credits/i.test(msg)) {
            state = "quota_exhausted";
            lastError = redactSensitiveText(String(ev.payload?.message || "usageLimitExceeded")).slice(0, 300);
          } else if (sub === "error") {
            state = "error";
            lastError = redactSensitiveText(String(ev.payload?.message || "error")).slice(0, 300);
          }
        }
      } else if (top === "response_item") {
        if (!terminalStates.has(state)) {
          state = "running";
        }
      }
    } catch {}
  }

  if (state === "unknown") state = "idle";

  return {
    source: "codex_rollout",
    id: threadId,
    file: fileInfo.name,
    mtimeIso: fileInfo.mtimeIso,
    ageSeconds: Math.max(0, Math.round((Date.now() - fileInfo.mtimeMs) / 1000)),
    state,
    lastEvent,
    lastError,
  };
}

function inspectMcpTurnLogState(fileInfo) {
  const threadId = path.basename(path.dirname(fileInfo.full));
  const turnId = path.basename(fileInfo.name, ".jsonl");
  const lines = readTailLines(fileInfo.full, fileInfo.size);
  let state = "running";
  let lastEvent = null;

  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      const method = row?.data?.method || row?.data?.type;
      if (method) lastEvent = method;
      if (method === "turn/started" || method === "item/started") {
        state = "running";
      } else if (method === "turn/completed" || method === "mcp.turn_settled") {
        state = "completed";
      } else if (method === "mcp.quota_wait_entered") {
        state = "quota_exhausted";
      } else if (method === "error") {
        const code = row?.data?.params?.error?.codexErrorInfo;
        state = code === "usageLimitExceeded" ? "quota_exhausted" : "error";
      }
    } catch {}
  }

  return {
    source: "codex_mcp_log",
    id: threadId,
    turnId,
    file: fileInfo.name,
    mtimeIso: fileInfo.mtimeIso,
    ageSeconds: Math.max(0, Math.round((Date.now() - fileInfo.mtimeMs) / 1000)),
    state,
    lastEvent,
  };
}

function matchingProcessNames(probe, names, windows) {
  if (probe.error) throw probe.error;
  if (probe.status !== 0 || !probe.stdout.trim()) throw new Error("Process list command failed.");
  const found = [];
  for (const line of probe.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = windows ? /^"([^"]+)","(\d+)"/.exec(line) : /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) throw new Error("Unexpected process list format.");
    const pid = Number(match[windows ? 2 : 1]);
    // Only this CLI and its own tasklist/ps are known to be part of the probe.
    if (pid === process.pid || pid === probe.pid) continue;
    const name = path.basename(match[windows ? 1 : 2].trim()).toLowerCase();
    if (names.has(name) || names.has(name.replace(/\.exe$/i, ""))) found.push(name);
  }
  return found;
}

async function checkActiveSessions(opts) {
  const cutoffMs = Date.now() - opts.activeWindowSec * 1000;
  const runningSessions = [];
  const quotaBlockedSessions = [];
  const sourcesChecked = [];

  const probeErrors = [];

  if (opts.platform === "codex") {
    const sessionsDir = path.join(resolveCodexHome(), "sessions");
    const errCountBefore = probeErrors.length;
    const files = walkRecentFiles(
      sessionsDir,
      cutoffMs,
      (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl"),
      [],
      0,
      probeErrors,
    );
    if (files.length > 0 || probeErrors.length > errCountBefore || fs.existsSync(sessionsDir)) {
      sourcesChecked.push(redactHomePath(sessionsDir));
    }

    const latestByThread = new Map();
    for (const f of files) {
      let info;
      try {
        info = inspectCodexRolloutState(f);
      } catch (err) {
        probeErrors.push(`Failed to read rollout '${f.name}': ${redactSensitiveText(err?.message || String(err))}`);
        continue;
      }
      if (opts.excludeThreads.has(info.id)) continue;
      const prev = latestByThread.get(info.id);
      if (!prev || info.mtimeIso > prev.mtimeIso) {
        latestByThread.set(info.id, info);
      }
    }

    for (const item of latestByThread.values()) {
      if (item.state === "running") runningSessions.push(item);
      else if (item.state === "quota_exhausted") quotaBlockedSessions.push(item);
    }

    if (opts.mcpLogDir) {
      const resolvedMcpDir = path.resolve(opts.mcpLogDir);
      const errCountBefore = probeErrors.length;
      const mcpFiles = walkRecentFiles(
        resolvedMcpDir,
        cutoffMs,
        (_full, name) => name.endsWith(".jsonl"),
        [],
        0,
        probeErrors,
      );
      if (mcpFiles.length > 0 || probeErrors.length > errCountBefore || fs.existsSync(resolvedMcpDir)) {
        sourcesChecked.push(redactHomePath(resolvedMcpDir));
      }
      const latestMcpByThread = new Map();
      for (const f of mcpFiles) {
        let info;
        try {
          info = inspectMcpTurnLogState(f);
        } catch (err) {
          probeErrors.push(`Failed to read MCP log '${f.name}': ${redactSensitiveText(err?.message || String(err))}`);
          continue;
        }
        if (opts.excludeThreads.has(info.id)) continue;
        const prev = latestMcpByThread.get(info.id);
        if (!prev || info.mtimeIso > prev.mtimeIso) {
          latestMcpByThread.set(info.id, info);
        }
      }
      for (const item of latestMcpByThread.values()) {
        if (item.state === "running" && !runningSessions.some((r) => r.id === item.id)) {
          runningSessions.push(item);
        } else if (item.state === "quota_exhausted" && !quotaBlockedSessions.some((q) => q.id === item.id)) {
          quotaBlockedSessions.push(item);
        }
      }
    }
  } else if (opts.platform === "antigravity" || opts.platform === "antigravity_ide") {
    const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (lsAddr && csrf) {
      let baseLoopbackUrl = null;
      try {
        const parsed = new URL(`http://${lsAddr}`);
        const portNum = Number(parsed.port);
        if (
          parsed.protocol === "http:" &&
          (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
          Number.isInteger(portNum) &&
          portNum >= 1 &&
          portNum <= 65535 &&
          parsed.pathname === "/" &&
          !parsed.username &&
          !parsed.password
        ) {
          baseLoopbackUrl = `http://${parsed.hostname}:${portNum}`;
        } else {
          probeErrors.push("ANTIGRAVITY_LS_ADDRESS must be a strict loopback host:port (127.0.0.1:<port> or localhost:<port>).");
        }
      } catch {
        probeErrors.push("ANTIGRAVITY_LS_ADDRESS is not a valid loopback host:port.");
      }
      if (baseLoopbackUrl) {
        const cascadeUrl = `${baseLoopbackUrl}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`;
        const convUrl = `${baseLoopbackUrl}/product.v1.ConversationService/ListConversations`;
        const headers = {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf,
        };
        let probedOk = false;
        let firstErr = "";

        try {
          const resp = await fetch(cascadeUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({}),
            redirect: "error",
            signal: AbortSignal.timeout(6_000),
          });
          if (resp.ok) {
            sourcesChecked.push(cascadeUrl);
            const data = await resp.json();
            probedOk = true;
            const summaries = data?.trajectorySummaries || {};
            for (const [id, info] of Object.entries(summaries)) {
              if (!id || opts.excludeConversations.has(id)) continue;
              const st = info?.status;
              if (st && st !== "CASCADE_RUN_STATUS_IDLE" && st !== "CASCADE_RUN_STATUS_UNSPECIFIED") {
                runningSessions.push({
                  source: "antigravity_language_server",
                  id,
                  runState: st,
                  updateTime: info?.lastModifiedTime || null,
                });
              }
            }
          } else {
            firstErr = `HTTP ${resp.status} from GetAllCascadeTrajectories`;
          }
        } catch (err) {
          firstErr = redactSensitiveText(err?.message || String(err));
        }

        if (!probedOk) {
          sourcesChecked.push(convUrl);
          try {
            const resp = await fetch(convUrl, {
              method: "POST",
              headers,
              body: JSON.stringify({ pageSize: 100, includeArchived: false }),
              redirect: "error",
              signal: AbortSignal.timeout(8_000),
            });
            if (resp.ok) {
              const data = await resp.json();
              probedOk = true;
              for (const conv of data.conversations || []) {
                if (!conv?.id || opts.excludeConversations.has(conv.id)) continue;
                const rs = conv?.state?.runState;
                if (rs && rs !== "RUN_STATE_IDLE") {
                  runningSessions.push({
                    source: "antigravity_conversation_service",
                    id: conv.id,
                    runState: rs,
                    updateTime: conv?.state?.updateTime || null,
                  });
                }
              }
            } else {
              probeErrors.push(`Antigravity drain probe failed (${firstErr}; fallback HTTP ${resp.status})`);
            }
          } catch (err) {
            probeErrors.push(
              `Antigravity drain probe failed (${firstErr}; fallback: ${redactSensitiveText(err?.message || String(err))})`,
            );
          }
        }
      }
    }
  } else if (opts.platform === "claude_manager") {
    const claudeProjectsDir = path.join(os.homedir(), ".claude", "projects");
    const errCountBefore = probeErrors.length;
    const effectiveClaudeWindowSec = Math.min(opts.activeWindowSec, 300);
    const recentCutoff = Date.now() - effectiveClaudeWindowSec * 1000;
    const files = walkRecentFiles(
      claudeProjectsDir,
      recentCutoff,
      (_full, name) => name.endsWith(".jsonl"),
      [],
      0,
      probeErrors,
    );
    if (files.length > 0 || probeErrors.length > errCountBefore || fs.existsSync(claudeProjectsDir)) {
      sourcesChecked.push(redactHomePath(claudeProjectsDir));
    }
    for (const f of files) {
      const sessionId = path.basename(f.name, ".jsonl");
      if (opts.excludeThreads.has(sessionId)) continue;
      let lines;
      try {
        lines = readTailLines(f.full, f.size, 32_768);
      } catch (err) {
        probeErrors.push(`Failed to read Claude session '${f.name}': ${redactSensitiveText(err?.message || String(err))}`);
        continue;
      }
      let inFlight = false;
      for (const line of lines) {
        try {
          const ev = JSON.parse(line);
          if (ev?.type === "user") inFlight = true;
          else if (ev?.type === "assistant" && ev?.message?.stop_reason && ev.message.stop_reason !== "tool_use") {
            inFlight = false;
          }
        } catch {}
      }
      if (inFlight) {
        runningSessions.push({
          source: "claude_session_log",
          id: sessionId,
          file: f.name,
          mtimeIso: f.mtimeIso,
          ageSeconds: Math.max(0, Math.round((Date.now() - f.mtimeMs) / 1000)),
          state: "running",
        });
      }
    }
  }

  if (opts.processNames.size > 0) {
    sourcesChecked.push(`process_list:${[...opts.processNames].join(",")}`);
    try {
      const windows = process.platform === "win32";
      const probe = spawnSync(windows ? "tasklist" : "ps", windows ? ["/FO", "CSV", "/NH"] : ["-eo", "pid=,comm="],
        { encoding: "utf8", timeout: 5_000, windowsHide: true });
      for (const id of matchingProcessNames(probe, opts.processNames, windows)) {
        runningSessions.push({ source: "os_process", id, state: "running" });
      }
    } catch (err) {
      probeErrors.push(`Process enumeration failed: ${redactSensitiveText(err?.message || String(err))}`);
    }
  }

  const probeSupported = sourcesChecked.length > 0 || probeErrors.length > 0;
  const effectiveActiveWindowSec =
    opts.platform === "claude_manager" ? Math.min(opts.activeWindowSec, 300) : opts.activeWindowSec;
  const drainState =
    probeErrors.length > 0 || !probeSupported
      ? "unverified"
      : runningSessions.length > 0
        ? "running"
        : "confirmed_clear";
  return {
    platform: opts.platform,
    checkedAtIso: new Date().toISOString(),
    activeWindowSec: opts.activeWindowSec,
    ...(effectiveActiveWindowSec !== opts.activeWindowSec ? { effectiveActiveWindowSec } : {}),
    probeSupported,
    drainState,
    ...(!probeSupported ? { manualDrainCheckRecommended: true } : {}),
    sourcesChecked,
    ...(probeErrors.length > 0 ? { probeErrors } : {}),
    clearToSwitch: drainState === "confirmed_clear",
    runningSessions,
    quotaBlockedSessions,
  };
}

function identityKey(value) {
  return String(value ?? "").trim().toLowerCase();
}

function compatibleIdentity(row, local) {
  const email = identityKey(local.email);
  const plan = normalizePlan(local.planType);
  const rowEmail = identityKey(row.email);
  const rowPlan = normalizePlan(row.plan);
  return (!local.userId || !row.providerUserId || row.providerUserId === local.userId) &&
    (!email || !rowEmail || rowEmail === email) &&
    (!plan || !rowPlan || rowPlan === plan);
}

function inspectWorkspaceMatches(rows, local) {
  const ws = identityKey(local?.workspaceAccountId);
  if (!ws) return { matches: [], rawExactCount: 0, exactConflict: false };
  const email = identityKey(local.email);
  // Keep duplicate exact (workspace, email) pairs and plan/userId conflicts visible
  // so filtering cannot silently promote a weaker email+plan fallback row.
  const byWs = rows.filter((r) => identityKey(r.workspaceAccountId) === ws);
  const exact = email ? byWs.filter((r) => identityKey(r.email) === email) : [];
  const pool = exact.length ? exact : byWs;
  const matches = pool.filter((r) => compatibleIdentity(r, local));
  const exactConflict = exact.length > 1 || (exact.length === 1 && matches.length === 0);
  return { matches: exactConflict ? [] : matches, rawExactCount: exact.length, exactConflict };
}

function resolveRowByLocalCodex(rows, localCodex) {
  if (!localCodex) return null;
  const wsCheck = inspectWorkspaceMatches(rows, localCodex);
  if (wsCheck.exactConflict || wsCheck.matches.length > 1) return null;
  if (wsCheck.matches.length === 1) return wsCheck.matches[0];
  const possible = rows.filter((r) => compatibleIdentity(r, localCodex) &&
    (!localCodex.workspaceAccountId || !r.workspaceAccountId ||
      r.workspaceAccountId.toLowerCase() === localCodex.workspaceAccountId.toLowerCase()));
  if (localCodex.userId) {
    const byUserAndPlan = possible.filter((r) => r.providerUserId === localCodex.userId);
    if (byUserAndPlan.length === 1) return byUserAndPlan[0];
    if (byUserAndPlan.length > 1) return null;
  }
  if (localCodex.email) {
    const byEmailAndPlan = possible.filter((r) => identityKey(r.email) === identityKey(localCodex.email));
    if (byEmailAndPlan.length === 1) return byEmailAndPlan[0];
    if (byEmailAndPlan.length > 1) return null;
  }
  return null;
}

async function peekCurrentAccountRiskForGate1(server, opts) {
  // Use the switch gate's identity rules, but only query the marked account's quota.
  const snap = await readAccountSnapshot(server, opts);
  const current = snap.currentAccount;
  if (!current?.current) return { status: "unknown", reason: "current_account_unidentified" };
  const ext = detectExternalSwitch(opts, snap);
  if (ext.switchedExternally || ext.sourceUnverified || resolveActiveRow(snap, ext) !== current) {
    return { status: "unknown", reason: "external_identity_changed" };
  }
  const targetId = current.id;
  const quotaResp = await callCockpitAutomation(
    server,
    { operation: "quota", platform: opts.platform, accountId: targetId, refresh: false },
    Math.min(opts.timeoutMs, 15_000),
  );
  const evalQuota = evaluatePlatformQuota(opts.platform, quotaResp, Math.floor(Date.now() / 1000));
  if (
    evalQuota.quotaStatus === "failed" ||
    evalQuota.quotaStatus === "unavailable" ||
    evalQuota.quotaStatus === "unknown"
  ) {
    return { status: "unknown", reason: `current_quota_${evalQuota.quotaStatus}` };
  }

  const effectiveExhausted = evalQuota.includedQuotaExhausted || evalQuota.creditOnly || opts.currentExhausted;
  if (evalQuota.extraCredits?.autoFallbackRisk && effectiveExhausted) {
    return { status: "armed", extraCredits: evalQuota.extraCredits };
  }
  if (effectiveExhausted && opts.platform === "codex" && !evalQuota.extraCredits?.present) {
    return { status: "unknown", reason: "cockpit_omits_client_credit_flags" };
  }
  return { status: "clear" };
}

async function emitDrainBlockedResponse(server, opts, drainCheck, prefixNote = "") {
  let creditBurnWarning = false;
  let creditRiskStatus = undefined;
  let creditRiskError = undefined;
  let currentAccountExtraCredits = undefined;
  const unverifiedNoProbe = !drainCheck.probeErrors?.length && drainCheck.drainState === "unverified";
  if (!drainCheck.probeErrors?.length && !unverifiedNoProbe) {
    try {
      const risk = await peekCurrentAccountRiskForGate1(server, opts);
      creditRiskStatus = risk.status;
      if (risk.status === "armed") {
        creditBurnWarning = true;
        currentAccountExtraCredits = risk.extraCredits;
      } else if (risk.status === "unknown") {
        creditRiskError = risk.reason;
      }
    } catch (err) {
      creditRiskStatus = "unknown";
      creditRiskError = redactSensitiveText(err?.message || String(err));
    }
  }
  const baseRemediation = drainCheck.probeErrors?.length
    ? "Active-session drain probe failed; resolve probeErrors before switching accounts."
    : unverifiedNoProbe
      ? "No built-in active-session probe is available for this platform. Verify no same-account sessions are running manually, pass --process-names to probe CLI processes, or re-run with --ignore-running only after confirming idle."
      : creditBurnWarning
        ? "Current account has exhausted included quota while auto-fallback Credits are armed. Interrupt or pause verified same-account Credit-consuming sessions via host/client controls, re-verify drain-check, then switch immediately."
        : creditRiskStatus === "unknown"
          ? "Sibling sessions are running and auto-fallback Credit risk could not be confirmed from Cockpit alone. Verify live client credits via your client/bridge read-only check: if auto-fallback Credits are armed on an exhausted account, stop/interrupt those same-account sessions; otherwise wait for running sessions to finish."
          : "Do not switch accounts yet. Wait for running same-account conversations in runningSessions[] to finish and produce results, then re-run.";
  writeBoundedJson(
    {
      ok: false,
      switched: false,
      platform: opts.platform,
      reason: drainCheck.probeErrors?.length
        ? "drain_probe_failed"
        : unverifiedNoProbe
          ? "drain_unverified"
          : "sibling_sessions_still_running",
      ...(creditBurnWarning ? { creditBurnWarning: true, currentAccountExtraCredits } : {}),
      ...(creditRiskStatus ? { creditRiskStatus } : {}),
      ...(creditRiskError ? { creditRiskError } : {}),
      remediation: prefixNote ? `${prefixNote} ${baseRemediation}` : baseRemediation,
      runningSessions: drainCheck.runningSessions,
      drainCheck,
    },
    opts.maxChars,
    3,
  );
}

function isValidSwitchReceipt(receipt, platform, targetId) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
  if (Object.keys(receipt).length === 0) return false;
  if (receipt.ok === false || receipt.applied === false || receipt.switched === false || receipt.error) return false;
  const declaredIds = [
    receipt.accountId,
    receipt.account_id,
    receipt.targetAccountId,
    receipt.target_account_id,
    receipt.switchedAccountId,
    receipt.switched_account_id,
  ]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v).trim())
    .filter(Boolean);
  if (targetId && declaredIds.some((id) => id.toLowerCase() !== String(targetId).trim().toLowerCase())) {
    return false;
  }
  if (
    typeof receipt.platform === "string" &&
    receipt.platform.trim() &&
    receipt.platform.trim().toLowerCase() !== String(platform).trim().toLowerCase()
  ) {
    return false;
  }
  const st = typeof receipt.status === "string" ? receipt.status.trim().toLowerCase() : "";
  if (["failed", "error", "noop", "pending", "unknown", "skipped", "rejected", "queued"].includes(st)) return false;
  const eff = typeof receipt.effect === "string" ? receipt.effect.trim().toLowerCase() : "";
  if (["failed", "error", "noop", "pending", "unknown", "skipped", "rejected", "queued"].includes(eff)) return false;
  if (platform === "codex") {
    return eff === "client_credentials_applied" || receipt.applied === true || receipt.switched === true;
  }
  const positiveEffect =
    /^(?:client_credentials_applied|credentials_applied|credentials_updated|applied|switched|completed|success|ok|restarted(?:_[a-z_]+)?|injected(?:_[a-z_]+)?|launched(?:_[a-z_]+)?)$/.test(
      eff,
    );
  const positiveStatus = st === "ok" || st === "completed" || st === "applied" || st === "switched" || st === "success";
  return Boolean(positiveEffect || positiveStatus || receipt.applied === true || receipt.switched === true || receipt.ok === true);
}

async function readAccountSnapshot(server, opts) {
  const rawList = await callCockpitAutomation(
    server,
    { operation: "list", platform: opts.platform },
    opts.timeoutMs,
  );
  const accounts = (Array.isArray(rawList) ? rawList : rawList?.accounts ?? []).map((acct) => {
    const id = normalizeAccountId(acct.id);
    if (!id) throw new Error("Cannot verify a Cockpit account without an ID.");
    return { ...acct, id };
  });
  const activity = readPlatformSwitchActivity(server.cockpitDir, opts.platform, accounts);
  const cockpitCurrent = activity.current;
  const localCodex = activity.local;
  const codexSummaries = opts.platform === "codex" ? readCodexSqliteSummaries(server.cockpitDir) : new Map();
  const rows = accounts.map((acct) => {
    const sqlMeta = codexSummaries.get(acct.id) || null;
    const plan = normalizePlan(acct.plan) || normalizePlan(acct.planType) || normalizePlan(sqlMeta?.planType);
    const email = String(acct.email || "").trim().toLowerCase() || null;
    const label = String(acct.name || acct.label || email || acct.id).trim();
    const isIndexCurrent = Boolean(cockpitCurrent.currentId && acct.id === cockpitCurrent.currentId);
    const isListCurrent = listMarksCurrent(acct);
    const isCockpitCurrent = cockpitCurrent.currentId ? isIndexCurrent : isListCurrent;

    const workspaceAccountId =
      (typeof acct.workspaceAccountId === "string" && acct.workspaceAccountId.trim()) ||
      (typeof acct.workspace_account_id === "string" && acct.workspace_account_id.trim()) ||
      null;
    return {
      id: acct.id,
      email,
      label,
      plan,
      providerUserId: sqlMeta?.providerUserId ?? null,
      ...(workspaceAccountId ? { workspaceAccountId } : {}),
      current: isCockpitCurrent,
    };
  });

  let currentRow = rows.find((r) => r.current) || null;
  if (!currentRow && localCodex) {
    currentRow = resolveRowByLocalCodex(rows, localCodex);
  }

  // Detect out-of-band credential rotation between Cockpit current_id and local Codex auth.json
  let externalClientMismatch = false;
  let localMatchedRow = null;
  if (localCodex && currentRow) {
    const wsCheck = inspectWorkspaceMatches(rows, localCodex);
    const positiveWsRow = wsCheck.matches.length === 1 ? wsCheck.matches[0] : null;
    const wsMismatch = Boolean(
      wsCheck.exactConflict ||
        (localCodex.workspaceAccountId &&
          currentRow.workspaceAccountId &&
          localCodex.workspaceAccountId.toLowerCase() !== currentRow.workspaceAccountId.toLowerCase()) ||
        (positiveWsRow && positiveWsRow.id !== currentRow.id),
    );
    externalClientMismatch = !compatibleIdentity(currentRow, localCodex) || wsMismatch;
    if (externalClientMismatch) {
      localMatchedRow = positiveWsRow || resolveRowByLocalCodex(rows, localCodex);
    }
  }

  return {
    activity,
    platform: opts.platform,
    strategy: opts.strategy,
    cockpitCurrentSource: cockpitCurrent.source,
    localClientIdentity: localCodex,
    externalClientMismatch,
    localMatchedRow,
    currentAccount: currentRow,
    rows,
  };
}

async function queryQuota(server, opts, accountId, refresh, nowSec, deferConnectError = false) {
  try {
    const response = await callCockpitAutomation(
      server,
      { operation: "quota", platform: opts.platform, accountId, refresh },
      opts.timeoutMs,
      deferConnectError,
    );
    return evaluatePlatformQuota(opts.platform, response, nowSec);
  } catch (err) {
    if (deferConnectError && err instanceof CockpitConnectError) return null;
    return {
      quotaError: redactSensitiveText(err?.message || String(err)),
      ...evaluatePlatformQuota(opts.platform, { status: "failed", data: null }, nowSec),
    };
  }
}

async function loadPlatformStatus(server, opts) {
  const nowSec = Math.floor(Date.now() / 1000);
  const snap = await readAccountSnapshot(server, opts);
  const { rows } = snap;
  const switching = opts.subcommand === "switch";
  const metadata = rows.slice();
  const liveQuotas = new Map();
  async function loadRow(index, refresh, deferRetry) {
    const acct = metadata[index];
    const at = switching && refresh ? Math.floor(Date.now() / 1000) : nowSec;
    const quota = await queryQuota(server, opts, acct.id, refresh, at, deferRetry);
    if (!quota) return null;
    if (refresh) liveQuotas.set(acct.id, quota);
    return { ...acct, ...quota };
  }

  let concurrency = QUOTA_CONCURRENCY;
  async function loadBatch(indices, refresh) {
    const workers = Math.min(concurrency, indices.length);
    let next = 0;
    let needsSerialPass = false;
    async function worker() {
      while (!needsSerialPass && next < indices.length) {
        const index = indices[next++];
        rows[index] = await loadRow(index, refresh, workers > 1);
        if (rows[index] === null) needsSerialPass = true;
      }
    }
    await Promise.all(Array.from({ length: workers }, worker));

    // Retry only interrupted reads after all other requests have finished.
    if (needsSerialPass) {
      concurrency = 1;
      await sleepMs(READ_RETRY_DELAYS_MS[0]);
      for (let i = 0; i < indices.length; i++) {
        const index = indices[i];
        if (i >= next || rows[index] === null) rows[index] = await loadRow(index, refresh);
      }
    }
  }

  const allIndices = [...rows.keys()];
  await loadBatch(allIndices, !switching && Boolean(opts.refresh));

  snap.nowSec = nowSec;
  snap.currentAccount = rows[metadata.indexOf(snap.currentAccount)] ?? null;
  snap.localMatchedRow = rows[metadata.indexOf(snap.localMatchedRow)] ?? null;
  if (switching) return prepareSwitchQuotas({ ...snap, liveQuotas }, opts, loadBatch);

  const excludeSet = new Set(opts.excludeAccounts);
  if (snap.currentAccount?.id) excludeSet.add(snap.currentAccount.id);
  return {
    ...snap,
    totalAccounts: rows.length,
    anyUsable: rows.some((r) => r.usable),
    usableCandidates: rankCandidates(rows, opts.strategy, excludeSet),
    ...summarizeQuotas(rows, nowSec),
  };
}

function localMatchesSourceIdentity(email, ws, local) {
  return Boolean(ws && email && identityKey(local?.workspaceAccountId) === ws && identityKey(local?.email) === email);
}

function resolveSourcePlan(fromPlan, email, ws, local) {
  const plan = normalizePlan(fromPlan);
  if (plan) return plan;
  // After a manual switch the active plan belongs to the new account.
  if (localMatchesSourceIdentity(email, ws, local)) {
    return normalizePlan(local.planType);
  }
  return null;
}

function resolveSourceRow(opts, rows, local) {
  const id = identityKey(opts.fromAccountId);
  const email = identityKey(opts.fromEmail);
  const ws = identityKey(opts.fromWorkspaceId);
  const plan = resolveSourcePlan(opts.fromPlan, email, ws, local);
  const wsCheck = id ? null : inspectWorkspaceMatches(rows, { workspaceAccountId: ws, email });
  if (wsCheck?.exactConflict) {
    return { row: null, wsSourceAmbiguous: wsCheck.rawExactCount > 1, conflict: wsCheck.rawExactCount === 1 };
  }
  let matches = id
    ? rows.filter((r) => identityKey(r.id) === id)
    : wsCheck.matches;

  // A plan can refine an email fallback, never break an ID or workspace tie.
  if (matches.length > 1) return { row: null, wsSourceAmbiguous: !id, conflict: Boolean(id) };
  if (!id && !matches.length && email) {
    matches = rows.filter((r) => identityKey(r.email) === email && (!ws || !r.workspaceAccountId));
    if (matches.length > 1) {
      // An unknown plan could be the source. Never infer it by elimination.
      if (plan && matches.every((r) => normalizePlan(r.plan))) {
        matches = matches.filter((r) => normalizePlan(r.plan) === plan);
        if (!matches.length) return { row: null, conflict: true };
      }
      if (matches.length > 1) return { row: null, emailSourceAmbiguous: true };
    }
  }

  const row = matches[0] ?? null;
  // Separate local plan-fallback eligibility (which requires email + workspace match)
  // from userId conflict checks so an explicit --from-plan without a local UUID cannot
  // bypass a known providerUserId mismatch on the same account/plan, while staying isolated
  // from an already-switched local account.
  const localSameSourceForUser = Boolean(
    row &&
      local?.userId &&
      (!email || !local.email || identityKey(local.email) === email) &&
      (!ws || !local.workspaceAccountId || identityKey(local.workspaceAccountId) === ws) &&
      (!plan || !local.planType || normalizePlan(local.planType) === plan) &&
      (!row.email || !local.email || identityKey(local.email) === identityKey(row.email)) &&
      (!row.plan || !local.planType || normalizePlan(local.planType) === normalizePlan(row.plan)) &&
      (!row.workspaceAccountId || !local.workspaceAccountId ||
        identityKey(local.workspaceAccountId) === identityKey(row.workspaceAccountId)),
  );
  const localUserId = localSameSourceForUser ? local.userId : null;
  const conflict = Boolean(row && (
    !compatibleIdentity(row, { email, planType: plan, userId: localUserId }) ||
    (ws && row.workspaceAccountId && identityKey(row.workspaceAccountId) !== ws)
  ));
  return { row, conflict };
}

async function prepareSwitchQuotas(snap, opts, loadBatch) {
  const { rows, currentAccount, localMatchedRow } = snap;
  // Each live result replaces its entire cached row, including any old error or stale flags.
  const pending = new Map(rows.map((row, index) => [row, index]));
  const currentIndex = pending.get(currentAccount);
  const localIndex = pending.get(localMatchedRow);
  async function refresh(batch) {
    await loadBatch(batch.map((row) => pending.get(row)), true);
    for (const row of batch) pending.delete(row);
  }

  const { row: source } = resolveSourceRow(opts, rows, snap.localClientIdentity);
  const nowSec = Math.floor(Date.now() / 1000);
  const required = rows.filter((row) => {
    if (row === currentAccount || row === localMatchedRow || row === source) return true;
    if (opts.to) return row.id === opts.to;
    if (row.quotaStatus !== "available" || row.summaryStale) return true;
    if (!row.includedQuotaExhausted) return !row.usable && !row.creditOnly;
    return !row.recoveryResetAt || row.recoveryResetAtIncomplete || row.recoveryResetAt <= nowSec;
  });
  await refresh(required);

  // Gate 3 supplies the actual exclusions after resolving external switches and client exhaustion.
  async function selectCandidate(excluded) {
    while (true) {
      const now = Math.floor(Date.now() / 1000);
      const due = [...pending.keys()].filter((row) => row.includedQuotaExhausted && row.recoveryResetAt <= now);
      if (due.length) {
        await refresh(due);
        continue;
      }
      const ranked = rankCandidates(rows, opts.strategy, excluded);
      if (!ranked.length) {
        if (!pending.size) return null;
        // A cached zero can also be wrong. Check the remaining eligible rows in small batches,
        // then any filtered rows to distinguish exhaustion from a restrictive filter.
        const remaining = [...pending.keys()];
        const eligible = remaining.filter((row) => !excluded.has(row.id));
        await refresh(eligible.length ? eligible.slice(0, CANDIDATE_BATCH_SIZE) : remaining);
        continue;
      }
      if (!pending.has(ranked[0])) return ranked[0];
      const batch = [];
      for (const row of ranked) {
        if (!pending.has(row) || batch.length === CANDIDATE_BATCH_SIZE) break;
        batch.push(row);
      }
      await refresh(batch);
    }
  }

  return {
    ...snap,
    currentAccount: rows[currentIndex] ?? null,
    localMatchedRow: rows[localIndex] ?? null,
    selectCandidate,
  };
}

function summarizeQuotas(rows, nowSec) {
  const quotaErrors = rows
    .filter((row) => row.quotaError)
    .map((row) => ({ accountId: row.id, error: row.quotaError }));
  const recoveryCandidates = rows
    .map((r) => r.recoveryResetAt)
    .filter((t) => typeof t === "number" && t > nowSec);
  const nextEarliestResetAt = recoveryCandidates.length > 0 ? Math.min(...recoveryCandidates) : null;

  return {
    nextEarliestResetAt,
    secondsUntilEarliestReset: nextEarliestResetAt ? nextEarliestResetAt - nowSec : null,
    ...(quotaErrors.length > 0 ? { quotaErrors } : {}),
  };
}

function detectExternalSwitch(opts, snap) {
  const { rows, currentAccount: cur, localClientIdentity: local } = snap;
  const source = resolveSourceRow(opts, rows, local);
  const fromRow = source.row;
  const fromEmail = identityKey(opts.fromEmail);
  const fromWorkspace = identityKey(opts.fromWorkspaceId);
  const fromAccount = identityKey(opts.fromAccountId);
  const fromPlan = normalizePlan(opts.fromPlan);
  const activeEmail = identityKey(local?.email) || identityKey(cur?.email);
  const activeWorkspace = identityKey(local?.workspaceAccountId) || identityKey(cur?.workspaceAccountId);
  const activePlan = normalizePlan(local?.planType) || normalizePlan(cur?.plan);
  const emailChanged = Boolean(fromEmail && activeEmail && activeEmail !== fromEmail);
  const workspaceStillMatchesFrom = Boolean(fromWorkspace && identityKey(local?.workspaceAccountId) === fromWorkspace);
  const cockpitMovedToDistinctRow = Boolean(cur && fromRow && cur.id !== fromRow.id);
  const isCockpitId = Boolean(fromRow) || PLATFORMS.some((p) => fromAccount.startsWith(`${p.replace(/-/g, "_")}_`));
  const cockpitIdDiffersFromExpected = Boolean(cockpitMovedToDistinctRow ||
    (cur && fromAccount && isCockpitId && identityKey(cur.id) !== fromAccount));
  // Older callers may have passed a provider user or workspace ID.
  const matchesLocalId = fromAccount && [local?.workspaceAccountId, local?.userId, cur?.providerUserId]
    .some((id) => identityKey(id) === fromAccount);
  const legacyIdChanged = Boolean(fromAccount && !isCockpitId && (cur || local) &&
    !matchesLocalId && identityKey(cur?.id) !== fromAccount);
  const workspaceChanged = Boolean((fromWorkspace && activeWorkspace && activeWorkspace !== fromWorkspace) ||
    (legacyIdChanged && local?.workspaceAccountId));
  const reverseWorkspaceConflict = Boolean(cockpitIdDiffersFromExpected && (workspaceStillMatchesFrom ||
    (fromEmail && fromRow && snap.localMatchedRow === fromRow)));
  const clientDiffersFromCockpit = Boolean(snap.externalClientMismatch || reverseWorkspaceConflict);

  const reasons = [];
  if (snap.externalClientMismatch) reasons.push("Local credentials differ from the Cockpit current account.");
  if (reverseWorkspaceConflict) reasons.push("Local credentials still match the source while Cockpit points elsewhere.");
  if (workspaceChanged) reasons.push("Active workspace differs from the observed workspace.");
  if (cockpitIdDiffersFromExpected || legacyIdChanged) reasons.push("Active account differs from the observed source.");
  if (emailChanged) reasons.push("Active email differs from --from-email.");

  const localWsCheck = inspectWorkspaceMatches(rows, local);
  const positiveWorkspaceMatchRow = localWsCheck.matches.length === 1 ? localWsCheck.matches[0] : null;
  const sameIdentity = local && (local.email || local.userId) ? rows.filter((r) => compatibleIdentity(r, local)) : [];
  const currentIds = new Set(
    [snap.activity?.current?.currentId, snap.activity?.indexId, ...(snap.activity?.listCurrent || [])]
      .map(normalizeAccountId)
      .filter(Boolean),
  );
  const rowIds = new Set(rows.map((r) => normalizeAccountId(r.id)).filter(Boolean));
  const missingCurrentRow = [...currentIds].some((id) => !rowIds.has(id));
  const multipleCurrent = rows.filter((r) => r.current).length > 1 ||
    (snap.activity?.listCurrent?.length || 0) > 1 ||
    currentIds.size > 1;
  const sharedWorkspace = fromWorkspace && [local?.workspaceAccountId, cur?.workspaceAccountId]
    .some((ws) => identityKey(ws) === fromWorkspace);
  const conflictingEmail = emailChanged && (sharedWorkspace || matchesLocalId ||
    (fromAccount && identityKey(cur?.id) === fromAccount));

  // Only an independently identified, marked current row can make the old
  // email tie irrelevant. A row inferred from auth alone has current:false.
  const emailRows = emailChanged ? rows.filter((r) => identityKey(r.email) === activeEmail) : [];
  const uniqueActive = local
    ? identityKey(local.email) === activeEmail && (!fromWorkspace || local.workspaceAccountId) &&
      (positiveWorkspaceMatchRow === cur || (sameIdentity.length === 1 &&
        (emailRows.length === 1 || normalizePlan(cur?.plan) === normalizePlan(local.planType))))
    : emailRows.length === 1 && (opts.platform !== "codex" || (!fromWorkspace && fromRow && !snap.activity?.auth));
  const distinctActiveEmail = Boolean(emailChanged && !conflictingEmail && cur?.current && !multipleCurrent &&
    !clientDiffersFromCockpit && identityKey(cur.email) === activeEmail && uniqueActive);

  // A plan mismatch alone cannot confirm a switch or clear --current-exhausted.
  const planUnverified = fromPlan && rows.length && !emailChanged && !cockpitMovedToDistinctRow &&
    (activePlan || (!cur && normalizePlan(fromRow?.plan))) !== fromPlan;
  const missingWorkspace = fromWorkspace && opts.platform === "codex" && cockpitMovedToDistinctRow &&
    !local?.workspaceAccountId && !cur.workspaceAccountId;
  const indexReadError = Boolean(snap.activity?.current?.readError);
  const sourceConflict = Boolean(source.conflict || source.wsSourceAmbiguous || localWsCheck.exactConflict ||
    indexReadError || missingCurrentRow || planUnverified || missingWorkspace ||
    (opts.currentExhausted && rows.length && !cur && !fromRow && !source.emailSourceAmbiguous));

  return {
    switchedExternally: reasons.length > 0,
    wsSourceAmbiguous: Boolean(source.wsSourceAmbiguous),
    emailSourceAmbiguous: Boolean(source.emailSourceAmbiguous),
    sourceConflict,
    sourceUnverified: Boolean(sourceConflict || source.emailSourceAmbiguous),
    indexReadError,
    missingCurrentRow,
    multipleCurrent,
    emailChanged,
    distinctActiveEmail,
    clientDiffersFromCockpit,
    reverseWorkspaceConflict,
    workspaceStillMatchesFrom,
    cockpitIdDiffersFromExpected,
    workspaceChanged,
    cockpitMovedToDistinctRow,
    positiveWorkspaceMatchRow,
    sameIdentityAllCount: sameIdentity.length,
    sameIdentityNonFromCount: sameIdentity.filter((r) => r !== fromRow).length,
    fromRowId: fromRow?.id ?? null,
    fromEmail,
    fromPlan,
    detail: reasons.length > 0 ? reasons.join(" ") : null,
  };
}

function resolveActiveRow(snap, ext) {
  if (ext.multipleCurrent || ext.indexReadError || ext.missingCurrentRow || ext.reverseWorkspaceConflict) return null;
  if (ext.emailChanged) return ext.distinctActiveEmail ? snap.currentAccount : null;
  if (ext.positiveWorkspaceMatchRow) return ext.positiveWorkspaceMatchRow;
  if (ext.clientDiffersFromCockpit) {
    const matched = snap.localMatchedRow;
    if (!matched) return null;
    // Without a positive UUID mapping, same-email plan disambiguation (multiple rows sharing the
    // matched email or a plan mismatch on the observed email) must match Cockpit's current row.
    const matchedEmail = identityKey(matched.email);
    const sameEmailRows = matchedEmail
      ? snap.rows.filter((r) => identityKey(r.email) === matchedEmail).length
      : 0;
    const sameEmailPlanMismatch = Boolean(
      matchedEmail && matchedEmail === ext.fromEmail && ext.fromPlan &&
        normalizePlan(matched.plan) !== ext.fromPlan,
    );
    if ((!matchedEmail || sameEmailRows > 1 || sameEmailPlanMismatch) && !matched.current) {
      return null;
    }
    return matched;
  }
  if (ext.workspaceChanged && snap.localClientIdentity?.workspaceAccountId) {
    // Without a UUID mapping, require a marked move and only one possible destination.
    return snap.currentAccount?.current && ext.cockpitMovedToDistinctRow && ext.sameIdentityNonFromCount === 1
      ? snap.currentAccount : null;
  }
  if (ext.sameIdentityAllCount > 1 && !ext.workspaceStillMatchesFrom) return null;
  return snap.currentAccount;
}

function sameRowIdentity(a, b) {
  return Boolean(a && b) &&
    normalizeAccountId(a.id) === normalizeAccountId(b.id) &&
    identityKey(a.email) === identityKey(b.email) &&
    identityKey(a.workspaceAccountId) === identityKey(b.workspaceAccountId) &&
    normalizePlan(a.plan) === normalizePlan(b.plan) &&
    String(a.providerUserId ?? "") === String(b.providerUserId ?? "");
}

async function observeSwitch(server, opts, start, snap, desktopInstances, contended = false, expectedTarget = null) {
  let latest = await readAccountSnapshot(server, opts);
  const postSnapSignals = switchActivitySignals(latest.activity, snap.activity, opts);
  const signals = switchActivitySignals(start, null, opts);
  for (const signal of switchActivitySignals(snap.activity, start, opts)) signals.add(signal);
  for (const signal of postSnapSignals) signals.add(signal);
  if (contended) signals.add("platform_lock");
  const ext = detectExternalSwitch(opts, latest);
  const original = detectExternalSwitch(opts, snap);
  if (ext.switchedExternally || original.switchedExternally) signals.add("source_identity");
  const active = resolveActiveRow(latest, ext);
  const lostIdentity = [start.local, snap.localClientIdentity].some((prior) =>
    prior && (!latest.localClientIdentity || ["workspaceAccountId", "userId", "email", "planType"].some(
      (key) => prior[key] && !latest.localClientIdentity[key],
    )),
  );
  const snapActive = resolveActiveRow(snap, original);
  const row = active ?? latest.localMatchedRow ?? latest.currentAccount;
  const snapRow = row ? snap.rows.find((r) => r.id === row.id) : null;
  const latestSnapActive = snapActive ? latest.rows.find((r) => r.id === snapActive.id) : null;
  const activeIdentityLost = Boolean(
    snapActive && (!active || (active.id === snapActive.id && (!latestSnapActive || !sameRowIdentity(snapActive, latestSnapActive)))),
  );
  const rowIdentityChanged = Boolean(snapRow && !sameRowIdentity(snapRow, row));
  const snapTargetRow = expectedTarget ? snap.rows.find((r) => r.id === expectedTarget.id) : null;
  const latestTargetRow = expectedTarget ? latest.rows.find((r) => r.id === expectedTarget.id) : null;
  const targetIdentityChanged = Boolean(
    expectedTarget && (!latestTargetRow || !sameRowIdentity(snapTargetRow ?? expectedTarget, latestTargetRow)),
  );
  const snapFromRow = original.fromRowId ? snap.rows.find((r) => r.id === original.fromRowId) : null;
  const latestFromRow = original.fromRowId ? latest.rows.find((r) => r.id === original.fromRowId) : null;
  const sourceRowMutated = Boolean(
    snapFromRow && latestFromRow && !sameRowIdentity(snapFromRow, latestFromRow) && !ext.distinctActiveEmail,
  );
  if (activeIdentityLost || rowIdentityChanged || targetIdentityChanged || sourceRowMutated) signals.add("source_identity");
  const emailAmbiguous = (original.emailSourceAmbiguous || ext.emailSourceAmbiguous) && !ext.distinctActiveEmail;
  const sourceChanged = original.fromRowId !== ext.fromRowId &&
    (!ext.distinctActiveEmail || original.fromRowId === active?.id);
  const ambiguous = lostIdentity || signals.has("identity_unverified") ||
    activeIdentityLost || rowIdentityChanged || targetIdentityChanged || sourceRowMutated ||
    original.sourceConflict || ext.sourceConflict || emailAmbiguous || sourceChanged ||
    original.multipleCurrent || ext.multipleCurrent ||
    (!active && (ext.sameIdentityAllCount > 1 || Boolean(latest.currentAccount)));
  if (ambiguous) signals.add("identity_unverified");
  if (!signals.size) return null;

  // Keep the live evidence separate from --current-exhausted, which describes the old observation.
  // Always re-query live quota when post-snapshot change or lock contention occurred so pre-change readings are never reused.
  const priorQuota = row && !postSnapSignals.size && !contended && !activeIdentityLost &&
    !rowIdentityChanged && !targetIdentityChanged && !sourceRowMutated &&
    sameRowIdentity(snapRow, row) && snap.liveQuotas.get(row.id);
  let currentAccount = null;
  if (row) {
    const quota = priorQuota || await queryQuota(server, opts, row.id, true, Math.floor(Date.now() / 1000));
    currentAccount = { ...row, ...quota };
  }
  // An unexplained write warrants a pause, but cannot override client-reported exhaustion.
  const switchConfirmed = [...signals].some((s) => !["platform_lock", "auth.mtimeMs", "identity_unverified"].includes(s));
  // A late live query can outlast another manual switch. Bind a positive
  // result to one final identity read, without polling or replaying a write.
  if (!priorQuota && !ambiguous && active && switchConfirmed && currentAccount.usable) {
    const afterQuota = await readAccountSnapshot(server, opts);
    const changes = switchActivitySignals(afterQuota.activity, latest.activity, opts);
    const finalIdentity = detectExternalSwitch(opts, afterQuota);
    const finalRow = resolveActiveRow(afterQuota, finalIdentity);
    if (changes.size || finalIdentity.sourceConflict ||
        (finalIdentity.emailSourceAmbiguous && !finalIdentity.distinctActiveEmail) ||
        !sameRowIdentity(finalRow, active)) {
      for (const signal of changes) signals.add(signal);
      signals.add("identity_unverified");
      latest = afterQuota;
      currentAccount = null;
    }
  }
  const verified = !signals.has("identity_unverified") && Boolean(active);
  const ok = verified && switchConfirmed && currentAccount.usable === true;
  const reason = !verified ? "external_identity_mismatch" : ok ? "already_switched_externally" : "external_switch_detected";
  const hint = ok ? buildPostSwitchSyncHint(opts.platform, null, { stale: Boolean(currentAccount.summaryStale) }) : null;
  const result = {
    ok, switched: false, platform: opts.platform, reason,
    ...(opts.dryRun ? { dryRun: true } : {}),
    switchDetected: {
      observedAtIso: new Date(opts.observedAtMs).toISOString(),
      detectedAtIso: new Date().toISOString(),
      latestSwitchAtIso: signals.has("auth.mtimeMs") || signals.has("auth.session") || signals.has("client_identity")
        ? latest.activity.latestSwitchAtIso : latestActivityIso(latest.activity.times),
      signals: [...signals],
    },
    currentAccount,
    localClientIdentity: latest.localClientIdentity,
    desktopInstances,
    ...(currentAccount?.summaryStale ? { staleQuotaNote: STALE_QUOTA_NOTE } : {}),
    ...(currentAccount?.extraCredits?.autoFallbackRisk ? { creditGuardNote: CREDIT_GUARD_NOTE } : {}),
    ...(ok
      ? opts.dryRun ? { onSuccessfulSwitch: `External switch already active. ${hint}` } : { postSwitchSyncHint: hint }
      : { remediation: EXTERNAL_RECOVERY }),
  };
  return result;
}

async function acquireSwitchLock(server, opts) {
  const file = path.join(server.cockpitDir, `.cockpit_switch_${opts.platform}.lock`);
  const deadline = Date.now() + Math.min(opts.timeoutMs, 30_000);
  const token = crypto.randomUUID();
  const lockErr = (action, err) =>
    new Error(`Failed to ${action} platform switch lock (${err?.code || "ERR"}).`);
  let contended = false;
  while (true) {
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
    } catch (err) {
      if (err.code !== "EEXIST") throw lockErr("acquire", err);
      let stat;
      try {
        stat = fs.lstatSync(file, { throwIfNoEntry: false });
      } catch (statErr) {
        throw lockErr("inspect", statErr);
      }
      if (!stat) continue;
      if (!stat.isFile()) throw new Error("Invalid platform switch lock.");
      let owner;
      try {
        owner = readJsonFileSafely(file, "platform switch lock");
      } catch (readErr) {
        if (readErr.code === "ENOENT") continue;
        if (!(readErr instanceof SyntaxError)) throw lockErr("read", readErr);
      }
      // An empty lock may still be in the short interval between open and write.
      const dead = Number.isInteger(owner?.pid) && !isPidAlive(owner.pid);
      const expired = Date.now() - (owner?.createdAtMs ?? stat.mtimeMs) > 15 * 60_000;
      if (dead || expired) {
        let check;
        try {
          check = fs.lstatSync(file, { throwIfNoEntry: false });
        } catch (checkErr) {
          throw lockErr("inspect", checkErr);
        }
        if (check && check.ino === stat.ino && check.mtimeMs === stat.mtimeMs) {
          try { fs.unlinkSync(file); } catch (unlinkErr) { if (unlinkErr.code !== "ENOENT") throw lockErr("clean stale", unlinkErr); }
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the platform switch lock. Check the active account read-only.");
      contended = true;
      await sleepMs(50);
      continue;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), token }));
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(file); } catch {}
      throw lockErr("write", err);
    }
    fs.closeSync(fd);
    return {
      contended,
      release() {
        try {
          if (readJsonFileSafely(file, "platform switch lock").token === token) fs.unlinkSync(file);
        } catch {
          // Best-effort release: never mask a confirmed switch receipt after credentials are written.
        }
      },
    };
  }
}

const PLATFORM_DESKTOP_SPECS = {
  codex: {
    automationSwitchBehavior: "stops_without_relaunch",
    configPathKeys: ["codex_app_path"],
    registryName: "codex_instances.json",
    winExeNames: ["chatgpt.exe", "codex.exe"],
    macAppNames: ["Codex.app", "ChatGPT.app"],
    linuxExeNames: ["codex-desktop", "chatgpt"],
    defaultDataDirSlugs: ["Codex", "Codex/web/Codex"],
    storePackagePrefixes: ["OpenAI.Codex", "OpenAI.ChatGPT"],
    storeGuiExeNames: ["chatgpt.exe", "codex.exe"],
    specifiedAppKeys: {
      enabledKey: "codex_restart_specified_app_on_switch",
      pathKey: "codex_specified_app_path",
    },
  },
  antigravity: {
    automationSwitchBehavior: "injects_without_relaunch",
    configPathKeys: ["antigravity_legacy_app_path", "antigravity_app_path"],
    registryName: "antigravity_legacy_instances.json",
    winExeNames: ["antigravity.exe", "antigravity ide.exe", "antigravity-ide.exe"],
    macAppNames: ["Antigravity.app", "Antigravity IDE.app"],
    linuxExeNames: ["antigravity", "antigravity-ide"],
    defaultDataDirSlugs: ["Antigravity"],
    storePackagePrefixes: [],
  },
  antigravity_ide: {
    automationSwitchBehavior: "restarts_if_configured",
    configPathKeys: ["antigravity_app_path"],
    registryName: "antigravity_instances.json",
    winExeNames: ["antigravity ide.exe", "antigravity-ide.exe", "antigravity.exe"],
    macAppNames: ["Antigravity IDE.app", "Antigravity.app"],
    linuxExeNames: ["antigravity-ide", "antigravity"],
    defaultDataDirSlugs: ["Antigravity IDE", "Antigravity"],
    storePackagePrefixes: [],
  },
  claude_manager: {
    automationSwitchBehavior: "mode_dependent",
    configPathKeys: ["claude_app_path"],
    registryName: "claude_instances.json",
    winExeNames: ["claude.exe"],
    macAppNames: ["Claude.app"],
    linuxExeNames: ["claude-desktop"],
    defaultDataDirSlugs: ["Claude"],
    storePackagePrefixes: ["Claude"],
    storeGuiExeNames: ["claude.exe"],
  },
  cursor: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["cursor_app_path"],
    registryName: "cursor_instances.json",
    winExeNames: ["cursor.exe"],
    macAppNames: ["Cursor.app"],
    linuxExeNames: ["cursor"],
    defaultDataDirSlugs: ["Cursor"],
    storePackagePrefixes: [],
  },
  windsurf: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["windsurf_app_path"],
    registryName: "windsurf_instances.json",
    winExeNames: ["windsurf.exe"],
    macAppNames: ["Windsurf.app"],
    linuxExeNames: ["windsurf"],
    defaultDataDirSlugs: ["Windsurf"],
    storePackagePrefixes: [],
  },
  "github-copilot": {
    automationSwitchBehavior: "restarts_if_configured",
    configPathKeys: ["vscode_app_path"],
    registryName: "github_copilot_instances.json",
    winExeNames: ["code.exe"],
    macAppNames: ["Visual Studio Code.app"],
    linuxExeNames: ["code"],
    defaultDataDirSlugs: ["Code"],
    storePackagePrefixes: [],
  },
  zed: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["zed_app_path"],
    registryName: null,
    winExeNames: ["zed.exe"],
    macAppNames: ["Zed.app"],
    linuxExeNames: ["zed", "zed-editor"],
    defaultDataDirSlugs: ["Zed", "zed"],
    storePackagePrefixes: [],
  },
  kiro: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["kiro_app_path"],
    registryName: "kiro_instances.json",
    winExeNames: ["kiro.exe"],
    macAppNames: ["Kiro.app"],
    linuxExeNames: ["kiro"],
    defaultDataDirSlugs: ["Kiro"],
    storePackagePrefixes: [],
  },
  qoder: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["qoder_app_path", "qoder_desktop_app_path"],
    registryName: "qoder_instances.json",
    winExeNames: ["qoder.exe"],
    macAppNames: ["Qoder.app"],
    linuxExeNames: ["qoder"],
    defaultDataDirSlugs: ["Qoder"],
    storePackagePrefixes: [],
  },
  qoder_cn: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["qoder_cn_app_path", "qoder_cn_ide_path"],
    registryName: "qoder_cn_instances.json",
    winExeNames: ["qoder.exe"],
    macAppNames: ["Qoder.app"],
    linuxExeNames: ["qoder"],
    defaultDataDirSlugs: ["Qoder", "Qoder CN"],
    storePackagePrefixes: [],
  },
  codebuddy: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["codebuddy_app_path"],
    registryName: "codebuddy_instances.json",
    winExeNames: ["codebuddy.exe"],
    macAppNames: ["CodeBuddy.app"],
    linuxExeNames: ["codebuddy"],
    defaultDataDirSlugs: ["CodeBuddy"],
    storePackagePrefixes: [],
  },
  codebuddy_cn: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["codebuddy_cn_app_path"],
    registryName: "codebuddy_cn_instances.json",
    winExeNames: ["codebuddy.exe", "codebuddy cn.exe"],
    macAppNames: ["CodeBuddy CN.app", "CodeBuddy.app"],
    linuxExeNames: ["codebuddy"],
    defaultDataDirSlugs: ["CodeBuddy CN", "CodeBuddy"],
    storePackagePrefixes: [],
  },
  codebuddy_cn_cli: {
    automationSwitchBehavior: "cli_only",
    configPathKeys: [],
    registryName: null,
    winExeNames: [],
    macAppNames: [],
    linuxExeNames: [],
    defaultDataDirSlugs: [],
    storePackagePrefixes: [],
  },
  workbuddy: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["workbuddy_app_path"],
    registryName: "workbuddy_instances.json",
    winExeNames: ["workbuddy.exe"],
    macAppNames: ["WorkBuddy.app"],
    linuxExeNames: ["workbuddy"],
    defaultDataDirSlugs: ["WorkBuddy", ".workbuddy/app"],
    storePackagePrefixes: [],
  },
  workbuddy_ai: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["workbuddy_ai_app_path"],
    registryName: "workbuddy_ai_instances.json",
    winExeNames: ["workbuddy.exe"],
    macAppNames: ["WorkBuddy.app"],
    linuxExeNames: ["workbuddy"],
    defaultDataDirSlugs: ["WorkBuddy", ".workbuddy/app"],
    storePackagePrefixes: [],
  },
  trae: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["trae_app_path"],
    registryName: "trae_instances.json",
    winExeNames: ["trae.exe"],
    macAppNames: ["Trae.app"],
    linuxExeNames: ["trae"],
    defaultDataDirSlugs: ["Trae"],
    storePackagePrefixes: [],
  },
  trae_solo: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["trae_solo_app_path"],
    registryName: "trae_solo_instances.json",
    winExeNames: ["trae solo.exe", "trae.exe"],
    macAppNames: ["Trae Solo.app", "Trae.app"],
    linuxExeNames: ["trae-solo", "trae"],
    defaultDataDirSlugs: ["Trae Solo", "Trae"],
    storePackagePrefixes: [],
  },
  trae_cn: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["trae_cn_app_path"],
    registryName: "trae_cn_instances.json",
    winExeNames: ["trae cn.exe", "trae.exe"],
    macAppNames: ["Trae CN.app", "Trae.app"],
    linuxExeNames: ["trae"],
    defaultDataDirSlugs: ["Trae CN", "Trae"],
    storePackagePrefixes: [],
  },
  trae_solo_cn: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["trae_solo_cn_app_path"],
    registryName: "trae_solo_cn_instances.json",
    winExeNames: ["trae solo.exe", "trae cn.exe", "trae.exe"],
    macAppNames: ["Trae Solo CN.app", "Trae CN.app"],
    linuxExeNames: ["trae"],
    defaultDataDirSlugs: ["Trae Solo CN", "Trae CN"],
    storePackagePrefixes: [],
  },
  zcode: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["zcode_app_path"],
    registryName: "zcode_instances.json",
    winExeNames: ["zcode.exe"],
    macAppNames: ["ZCode.app"],
    linuxExeNames: ["zcode"],
    defaultDataDirSlugs: ["ZCode"],
    storePackagePrefixes: [],
  },
  minimaxcode: {
    automationSwitchBehavior: "restarts_default_by_cockpit",
    configPathKeys: ["minimax_code_app_path"],
    registryName: "minimax_code_instances.json",
    winExeNames: ["minimax code.exe", "minimaxcode.exe"],
    macAppNames: ["MiniMax Code.app"],
    linuxExeNames: ["minimax-code", "minimaxcode"],
    defaultDataDirSlugs: ["MiniMax Code", "minimaxcode"],
    storePackagePrefixes: [],
  },
  grok: {
    automationSwitchBehavior: "cli_only",
    configPathKeys: [],
    registryName: null,
    winExeNames: [],
    macAppNames: [],
    linuxExeNames: [],
    defaultDataDirSlugs: [],
    storePackagePrefixes: [],
  },
};

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeComparePath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return "";
  let cleaned = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return "";
  if (process.platform === "win32") {
    cleaned = cleaned.replace(/\//g, "\\").replace(/^\\\\\?\\/, "").replace(/\\+$/, "");
    return cleaned.toLowerCase();
  }
  return cleaned.replace(/\/+$/, "");
}

function isWindowsAppsPath(rawPath) {
  const norm = normalizeComparePath(rawPath);
  return norm.includes("\\windowsapps\\");
}

function resolveStorePackageHintFromPath(exePath) {
  if (process.platform !== "win32" || !exePath || !isWindowsAppsPath(exePath)) return null;
  try {
    if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) return null;
    const normalized = exePath.replace(/\//g, "\\");
    const lower = normalized.toLowerCase();
    const marker = "\\windowsapps\\";
    const idx = lower.indexOf(marker);
    if (idx === -1) return null;
    const afterMarker = normalized.slice(idx + marker.length);
    const pkgDirName = afterMarker.split("\\")[0];
    if (!pkgDirName || !pkgDirName.includes("__")) return null;
    const installRoot = normalized.slice(0, idx + marker.length + pkgDirName.length);
    const lastDoubleUnderscore = pkgDirName.lastIndexOf("__");
    const nameVerArch = pkgDirName.slice(0, lastDoubleUnderscore);
    const publisher = pkgDirName.slice(lastDoubleUnderscore + 2);
    const pkgName = nameVerArch.split("_")[0];
    if (!pkgName || !publisher) return null;

    const manifestPath = path.win32.join(installRoot, "AppxManifest.xml");
    if (!fs.existsSync(manifestPath)) return null;
    const xml = fs.readFileSync(manifestPath, "utf8");
    const targetNorm = normalizeComparePath(exePath);
    const appTagRegex = /<Application\b([^>]*)>/gi;
    let match;
    while ((match = appTagRegex.exec(xml)) !== null) {
      const attrs = match[1];
      const idMatch = attrs.match(/\bId\s*=\s*"([^"]+)"/i);
      const exeMatch = attrs.match(/\bExecutable\s*=\s*"([^"]+)"/i);
      if (!idMatch || !exeMatch) continue;
      const relExe = exeMatch[1].replace(/\//g, "\\");
      if (path.win32.isAbsolute(relExe) || relExe.split("\\").includes("..")) continue;
      const candidateFull = path.win32.resolve(installRoot, relExe);
      if (normalizeComparePath(candidateFull) === targetNorm) {
        return {
          name: pkgName,
          familyName: `${pkgName}_${publisher}`,
          appId: idMatch[1],
          executable: candidateFull,
        };
      }
    }
  } catch {}
  return null;
}

function splitCommandLineTokens(cmdLine) {
  if (!cmdLine || typeof cmdLine !== "string") return [];
  const tokens = [];
  let current = "";
  let inQuotes = false;
  let quoteChar = "";
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i];
    if (inQuotes) {
      if (ch === quoteChar) {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      inQuotes = true;
      quoteChar = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function sanitizeDefaultExtraArgs(rawExtraArgs) {
  const tokens = splitCommandLineTokens(rawExtraArgs || "");
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--user-data-dir") {
      i += 1;
      continue;
    }
    if (tok.startsWith("--user-data-dir=")) continue;
    out.push(tok);
  }
  return out;
}

function extractUserDataDirFromCmd(cmdLine) {
  const tokens = splitCommandLineTokens(cmdLine);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") break;
    if (tok === "--user-data-dir" && i + 1 < tokens.length) {
      return tokens[i + 1];
    }
    if (tok.startsWith("--user-data-dir=")) {
      return tok.slice("--user-data-dir=".length);
    }
  }
  return null;
}

function resolveExecutableInPath(rawCmd) {
  if (!rawCmd || typeof rawCmd !== "string") return null;
  const trimmed = rawCmd.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) {
    return fs.existsSync(trimmed) ? trimmed : null;
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const abs = path.resolve(trimmed);
    return fs.existsSync(abs) ? abs : null;
  }
  const pathEnv = process.env.PATH || "";
  const sep = process.platform === "win32" ? ";" : ":";
  const exts =
    process.platform === "win32"
      ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !trimmed.toLowerCase().endsWith(ext.toLowerCase()) ? `${trimmed}${ext}` : trimmed);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {}
    }
  }
  return null;
}

function extractPosixExecutableFromCmd(cmdLine, pid = 0) {
  if (process.platform === "linux" && pid > 0) {
    try {
      const target = fs.readlinkSync(`/proc/${pid}/exe`).replace(/\s+\(deleted\)$/, "");
      if (target && fs.existsSync(target)) return target;
    } catch {}
  }
  const trimmed = String(cmdLine || "").trim();
  if (!trimmed) return "";
  const macBundleMatch = trimmed.match(/^["']?(.*?\.app\/Contents\/MacOS\/.+?)(?=["']?(?:\s+-|\s*$))/i);
  if (macBundleMatch && macBundleMatch[1]) {
    return macBundleMatch[1].replace(/^["']|["']$/g, "");
  }
  const firstToken = splitCommandLineTokens(trimmed)[0] || "";
  if (firstToken && !path.isAbsolute(firstToken)) {
    return resolveExecutableInPath(firstToken) || firstToken;
  }
  return firstToken;
}

function readCockpitLaunchConfig(cockpitDir, platform, opts) {
  const spec = PLATFORM_DESKTOP_SPECS[platform] || PLATFORM_DESKTOP_SPECS.grok;
  let configuredAppPath = opts.desktopExe || null;
  let specifiedAppEnabled = false;
  let specifiedAppPath = null;

  const cfgPath = path.join(cockpitDir, "config.json");
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = readJsonFileSafely(cfgPath, "Cockpit config.json");
      if (!configuredAppPath) {
        for (const key of spec.configPathKeys || []) {
          const val = typeof cfg?.[key] === "string" ? cfg[key].trim() : "";
          if (val) {
            configuredAppPath = val;
            break;
          }
        }
      }
      if (spec.specifiedAppKeys) {
        specifiedAppEnabled = Boolean(cfg?.[spec.specifiedAppKeys.enabledKey]);
        const sp = typeof cfg?.[spec.specifiedAppKeys.pathKey] === "string" ? cfg[spec.specifiedAppKeys.pathKey].trim() : "";
        specifiedAppPath = sp || null;
      }
    } catch {}
  }

  let defaultLaunchMode = null;
  let defaultExtraArgs = [];
  let defaultLastPid = null;
  const isolatedUserDataDirs = new Set();

  if (spec.registryName) {
    const regDbPath = path.join(cockpitDir, "instance_registry.sqlite");
    if (fs.existsSync(regDbPath)) {
      try {
        const db = new DatabaseSync(regDbPath, { open: true, readOnly: true });
        try {
          const stateRow = db
            .prepare("SELECT state FROM instance_registry WHERE registry = ? AND active = 1")
            .get(spec.registryName);
          if (stateRow && typeof stateRow.state === "string") {
            const parsedState = JSON.parse(stateRow.state);
            const defs = parsedState?.defaults || {};
            if (typeof defs.launchMode === "string") defaultLaunchMode = defs.launchMode.toLowerCase();
            if (typeof defs.extraArgs === "string") defaultExtraArgs = sanitizeDefaultExtraArgs(defs.extraArgs);
            if (Number.isInteger(defs.lastPid) && defs.lastPid > 0) defaultLastPid = defs.lastPid;
          }
          const profileRows = db
            .prepare("SELECT user_data_dir FROM instance_profiles WHERE registry = ?")
            .all(spec.registryName);
          for (const r of profileRows) {
            const norm = normalizeComparePath(r?.user_data_dir);
            if (norm) isolatedUserDataDirs.add(norm);
          }
        } finally {
          db.close();
        }
      } catch {}
    }
  }

  return {
    spec,
    configuredAppPath,
    defaultLaunchMode,
    defaultExtraArgs,
    defaultLastPid,
    isolatedUserDataDirs,
    specifiedAppEnabled,
    specifiedAppPath,
  };
}

function resolveWindowsPowerShellExe() {
  const sysRoot = process.env.SystemRoot || process.env.windir || "";
  if (sysRoot) {
    const candidate = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "powershell.exe";
}

function runWindowsPowerShellJson(psBody, timeoutMs = 12_000, { errorAction = "SilentlyContinue", env = process.env } = {}) {
  const sentinel = "COCKPIT_PROBE_JSON:";
  const wrapped =
    `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n` +
    `$OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n` +
    `$ProgressPreference = 'SilentlyContinue'\n` +
    `$ErrorActionPreference = '${errorAction}'\n` +
    `${psBody}`;
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  const out = execFileSync(
    resolveWindowsPowerShellExe(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true, env },
  );
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^\uFEFF/, "");
    if (line.startsWith(sentinel)) {
      return JSON.parse(line.slice(sentinel.length));
    }
  }
  throw new Error("Missing JSON sentinel from Windows PowerShell helper.");
}

function buildAncestorSet(startPid, ppidMap) {
  const ancestors = new Set();
  let cur = startPid;
  for (let hop = 0; hop < 48 && cur > 0 && !ancestors.has(cur); hop++) {
    ancestors.add(cur);
    const parent = ppidMap.get(cur) || 0;
    if (parent <= 0 || parent === cur) break;
    cur = parent;
  }
  return ancestors;
}

function hasAncestorInSet(pid, targetSet, ppidMap) {
  if (targetSet.size === 0) return false;
  const visited = new Set([pid]);
  let cur = ppidMap.get(pid) || 0;
  for (let hop = 0; hop < 48 && cur > 0 && !visited.has(cur); hop++) {
    if (targetSet.has(cur)) return true;
    visited.add(cur);
    const next = ppidMap.get(cur) || 0;
    if (next <= 0 || next === cur) break;
    cur = next;
  }
  return false;
}

function probeOsDesktopProcesses(launchCfg, opts, { includeStorePackages = true } = {}) {
  const { spec, configuredAppPath, specifiedAppPath } = launchCfg;

  if (process.platform === "win32") {
    const exeNames = new Set((spec.winExeNames || []).map((n) => n.toLowerCase()));
    for (const custom of [opts.desktopExe, configuredAppPath, specifiedAppPath]) {
      if (custom) {
        const base = path.win32.basename(custom).toLowerCase();
        if (base) exeNames.add(base);
      }
    }
    const exeNameList = [...exeNames].filter(Boolean);
    const allSimpleWql = exeNameList.every((n) => /^[a-z0-9 _.-]+$/i.test(n));
    const nameClauses = allSimpleWql
      ? exeNameList.map((n) => `Name = '${n.replace(/'/g, "''")}'`)
      : [];
    const psExeNamesArray = exeNameList.map((n) => `'${n.replace(/'/g, "''")}'`).join(", ");

    const localManifestHint = resolveStorePackageHintFromPath(opts.desktopExe || configuredAppPath);
    const storePrefixes =
      includeStorePackages && (!opts.desktopExe || isWindowsAppsPath(opts.desktopExe))
        ? (spec.storePackagePrefixes || [])
        : [];
    const storeGuiExes = (spec.storeGuiExeNames || ["chatgpt.exe"]).map((s) => s.toLowerCase());

    const psScript = `
$ppids = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId -ErrorAction Stop | ForEach-Object { "$([int]$_.ProcessId):$([int]$_.ParentProcessId)" })
$procs = @()
${
  exeNameList.length > 0
    ? allSimpleWql
      ? `$procs = @(Get-CimInstance Win32_Process -Filter "${nameClauses.join(" OR ")}" -ErrorAction Stop | ForEach-Object {
  @{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    exe = [string]$_.ExecutablePath
    cmd = [string]$_.CommandLine
  }
})`
      : `$wantedNames = @(${psExeNamesArray})
$procs = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $wantedNames -contains ([string]$_.Name).ToLowerInvariant() } | ForEach-Object {
  @{
    pid = [int]$_.ProcessId
    ppid = [int]$_.ParentProcessId
    name = [string]$_.Name
    exe = [string]$_.ExecutablePath
    cmd = [string]$_.CommandLine
  }
})`
    : ""
}
$storePkg = $null
${
  storePrefixes.length > 0
    ? `$pkgNames = @(${storePrefixes.map((p) => `'${p.replace(/'/g, "''")}*'`).join(", ")})
$guiNames = @(${storeGuiExes.map((g) => `'${g.replace(/'/g, "''")}'`).join(", ")})
$rawPkgs = @()
foreach ($pat in $pkgNames) {
  $rawPkgs += @(Get-AppxPackage -Name $pat)
}
$sortedPkgs = @($rawPkgs | Where-Object { $_.InstallLocation -and $_.PackageFamilyName } | Sort-Object Version -Descending)
foreach ($pkg in $sortedPkgs) {
  $manifest = Get-AppxPackageManifest -Package $pkg
  if (-not $manifest) { continue }
  foreach ($app in @($manifest.Package.Applications.Application)) {
    $relExe = [string]$app.Executable
    $appId = [string]$app.Id
    if (-not $relExe -or -not $appId) { continue }
    $leaf = [IO.Path]::GetFileName($relExe).ToLowerInvariant()
    if ($guiNames -contains $leaf) {
      $fullExe = [IO.Path]::GetFullPath((Join-Path ([string]$pkg.InstallLocation) $relExe))
      if (Test-Path -LiteralPath $fullExe -PathType Leaf) {
        $storePkg = @{
          name = [string]$pkg.Name
          familyName = [string]$pkg.PackageFamilyName
          appId = $appId
          executable = $fullExe
        }
        break
      }
    }
  }
  if ($storePkg) { break }
}`
    : ""
}
$out = @{ ppids = $ppids; processes = $procs; storePackage = $storePkg }
Write-Output ('COCKPIT_PROBE_JSON:' + ($out | ConvertTo-Json -Compress -Depth 6))
`;
    try {
      const res = runWindowsPowerShellJson(psScript);
      const ppidMap = new Map();
      for (const pair of res.ppids || []) {
        const [pStr, ppStr] = String(pair).split(":");
        const pNum = Number(pStr);
        const ppNum = Number(ppStr);
        if (pNum > 0) ppidMap.set(pNum, ppNum);
      }
      for (const p of res.processes || []) {
        if (p?.pid > 0 && typeof p.ppid === "number") ppidMap.set(p.pid, p.ppid);
      }
      const ancestorPids = buildAncestorSet(process.pid, ppidMap);
      return {
        ppidMap,
        ancestorPids,
        processes: Array.isArray(res.processes) ? res.processes : [],
        // Prefer live Get-AppxPackage registration over localManifestHint so Store updates are picked up automatically
        storePackage: res.storePackage || localManifestHint || null,
        probeError: null,
      };
    } catch (err) {
      return {
        ppidMap: new Map(),
        ancestorPids: new Set([process.pid]),
        processes: [],
        storePackage: localManifestHint,
        probeError: `Windows desktop process enumeration failed: ${redactSensitiveText(err?.message || String(err))}`,
      };
    }
  }

  // macOS & Linux: use pid=,ppid=,args= so .app paths containing spaces are never truncated
  try {
    const raw = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 5_000 });
    const all = [];
    const ppidMap = new Map();
    for (const line of raw.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      ppidMap.set(pid, ppid);
      const exe = extractPosixExecutableFromCmd(cmd, pid);
      all.push({
        pid,
        ppid,
        name: path.basename(exe || splitCommandLineTokens(cmd)[0] || ""),
        exe,
        cmd,
      });
    }
    const ancestorPids = buildAncestorSet(process.pid, ppidMap);
    return { ppidMap, ancestorPids, processes: all, storePackage: null, probeError: null };
  } catch (err) {
    return {
      ppidMap: new Map(),
      ancestorPids: new Set([process.pid]),
      processes: [],
      storePackage: null,
      probeError: `POSIX process enumeration failed: ${redactSensitiveText(err?.message || String(err))}`,
    };
  }
}

function isHelperOrNodeWorkerCmd(cmdLine) {
  if (!cmdLine) return false;
  const lower = cmdLine.toLowerCase();
  if (
    lower.includes("crashpad_handler") ||
    lower.includes("--type=crashpad-handler") ||
    lower.includes("--ms-enable-electron-run-as-node") ||
    lower.includes("--node-ipc") ||
    lower.includes("--clientprocessid") ||
    lower.includes("\\sidecar_sdk\\") ||
    lower.includes("/sidecar_sdk/") ||
    lower.includes("\\resources\\app\\out\\cli.js") ||
    lower.includes("/resources/app/out/cli.js") ||
    lower.includes("\\extensions\\") ||
    lower.includes("/extensions/") ||
    lower.includes("\\node_modules\\") ||
    lower.includes("/node_modules/")
  ) {
    return true;
  }

  const tokens = splitCommandLineTokens(cmdLine);
  const cliOrWorkerFlags = new Set([
    "--type",
    "--import",
    "-e",
    "--eval",
    "--stdio",
    "--lsp",
    "--headless",
    "--version",
    "-v",
    "--help",
    "-h",
    "--status",
    "--list-extensions",
    "--install-extension",
    "--uninstall-extension",
    "--locate-shell-integration-path",
    "tunnel",
    "serve-web",
  ]);
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") break;
    const tokLower = tok.toLowerCase();
    if (
      cliOrWorkerFlags.has(tokLower) ||
      tokLower.startsWith("--type=") ||
      tokLower.startsWith("--import=") ||
      tokLower.startsWith("--clientprocessid=") ||
      tokLower.startsWith("--inspect-brk") ||
      /\.(?:m?js|cjs)$/i.test(tokLower)
    ) {
      return true;
    }
  }
  return false;
}

function matchesConfiguredExecutablePath(procExeNorm, cmdFirstNorm, targetRaw) {
  if (!targetRaw) return false;
  const targetNorm = normalizeComparePath(targetRaw);
  if (!targetNorm) return false;
  if (procExeNorm === targetNorm || cmdFirstNorm === targetNorm) return true;
  // macOS .app bundle matching: /Applications/Codex.app matches /Applications/Codex.app/Contents/MacOS/Codex
  if (targetNorm.toLowerCase().endsWith(".app")) {
    const bundlePrefix = `${targetNorm.toLowerCase()}/contents/macos/`;
    if (procExeNorm.toLowerCase().startsWith(bundlePrefix) || cmdFirstNorm.toLowerCase().startsWith(bundlePrefix)) {
      return true;
    }
  }
  const procBundle = resolveMacAppBundleRoot(procExeNorm);
  const targetBundle = resolveMacAppBundleRoot(targetNorm);
  if (procBundle && targetBundle && procBundle.toLowerCase() === targetBundle.toLowerCase()) {
    return true;
  }
  return false;
}

function isTargetPlatformHostAncestor(platform, proc, launchCfg, opts) {
  const exeNorm = normalizeComparePath(proc.exe || "");
  const cmdFirst = normalizeComparePath(splitCommandLineTokens(proc.cmd || "")[0] || "");
  const baseLower = path.basename(proc.exe || proc.name || "").toLowerCase();
  if (opts.desktopExe && matchesConfiguredExecutablePath(exeNorm, cmdFirst, opts.desktopExe)) return true;
  if (launchCfg.configuredAppPath && matchesConfiguredExecutablePath(exeNorm, cmdFirst, launchCfg.configuredAppPath)) {
    return true;
  }
  const spec = launchCfg.spec || {};
  if ((spec.winExeNames || []).includes(baseLower)) return true;
  if ((spec.linuxExeNames || []).includes(baseLower)) return true;
  if (
    (spec.macAppNames || []).some((appName) =>
      exeNorm.toLowerCase().includes(`${appName.toLowerCase()}/contents/macos/`),
    )
  ) {
    return true;
  }
  if (platform === "codex" && (baseLower === "codex" || baseLower === "codex.exe" || baseLower === "chatgpt.exe")) {
    return true;
  }
  if (platform === "claude_manager" && (baseLower === "claude" || baseLower === "claude.exe")) {
    return true;
  }
  return false;
}

function isCliOrDaemonProcess(platform, proc, launchCfg, opts, hostPlatform = process.platform) {
  const exeNorm = normalizeComparePath(proc.exe || "");
  const cmdLower = String(proc.cmd || "").toLowerCase();
  const baseLower = path.basename(proc.exe || proc.name || "").toLowerCase();
  const cmdFirst = normalizeComparePath(splitCommandLineTokens(proc.cmd || "")[0] || "");
  const tokens = splitCommandLineTokens(proc.cmd || "").slice(1).map((t) => t.toLowerCase());

  if (opts.desktopExe) {
    return !matchesConfiguredExecutablePath(exeNorm, cmdFirst, opts.desktopExe);
  }

  if (platform === "codex") {
    const cliSubcommands = new Set([
      "app-server",
      "mcp-server",
      "exec",
      "exec-server",
      "resume",
      "review",
      "proto",
      "login",
      "logout",
      "completion",
      "debug",
    ]);
    if (tokens.some((t) => cliSubcommands.has(t))) return true;
    if (
      exeNorm.includes("\\resources\\codex.exe") ||
      exeNorm.includes("/resources/codex") ||
      exeNorm.includes("\\openai\\codex\\bin\\") ||
      exeNorm.includes("\\npm\\") ||
      exeNorm.includes("\\pnpm\\") ||
      exeNorm.includes("\\scoop\\") ||
      exeNorm.includes("\\cargo\\") ||
      exeNorm.includes("\\winget\\")
    ) {
      return true;
    }
    if (matchesConfiguredExecutablePath(exeNorm, cmdFirst, launchCfg.configuredAppPath)) return false;
    if (hostPlatform === "win32") {
      return baseLower !== "chatgpt.exe";
    }
    if (hostPlatform === "darwin") {
      const exeLower = exeNorm.toLowerCase();
      return !(exeLower.includes(".app/contents/macos/chatgpt") || exeLower.includes(".app/contents/macos/codex"));
    }
    return !(launchCfg.spec.linuxExeNames || []).includes(baseLower);
  }

  if (platform === "claude_manager") {
    const claudeCliFlags = new Set(["-p", "--print", "--output-format", "mcp", "doctor", "update"]);
    if (
      tokens.some((t) => claudeCliFlags.has(t)) ||
      cmdLower.includes("@anthropic-ai/claude-code") ||
      exeNorm.includes("\\npm\\") ||
      exeNorm.includes("\\pnpm\\") ||
      exeNorm.includes("\\scoop\\") ||
      exeNorm.includes("\\winget\\") ||
      exeNorm.includes("\\.claude\\local\\") ||
      exeNorm.includes("/.claude/local/") ||
      exeNorm.includes("\\claude-code\\") ||
      exeNorm.includes("/claude-code/") ||
      exeNorm.includes("\\.local\\bin\\") ||
      exeNorm.includes("/.local/bin/")
    ) {
      return true;
    }
  }

  if (matchesConfiguredExecutablePath(exeNorm, cmdFirst, launchCfg.configuredAppPath)) return false;

  if (hostPlatform === "win32") {
    return !(launchCfg.spec.winExeNames || []).includes(baseLower);
  }
  if (hostPlatform === "darwin") {
    return !(launchCfg.spec.macAppNames || []).some((appName) =>
      exeNorm.toLowerCase().includes(`${appName.toLowerCase()}/contents/macos/`),
    );
  }
  return !(launchCfg.spec.linuxExeNames || []).includes(baseLower);
}

function resolveStandardDefaultUserDataDirs(platform) {
  const spec = PLATFORM_DESKTOP_SPECS[platform];
  const slugs = spec?.defaultDataDirSlugs || [];
  const allowed = new Set();
  const home = os.homedir();

  for (const slug of slugs) {
    if (slug.startsWith(".")) {
      allowed.add(normalizeComparePath(path.join(home, slug)));
      continue;
    }
    if (process.platform === "win32") {
      if (process.env.APPDATA) {
        allowed.add(normalizeComparePath(path.join(process.env.APPDATA, slug)));
      }
      if (process.env.LOCALAPPDATA) {
        allowed.add(normalizeComparePath(path.join(process.env.LOCALAPPDATA, slug)));
      }
    } else if (process.platform === "darwin") {
      allowed.add(normalizeComparePath(path.join(home, "Library", "Application Support", slug)));
    } else {
      const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
      const xdgData = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
      allowed.add(normalizeComparePath(path.join(xdgConfig, slug)));
      allowed.add(normalizeComparePath(path.join(xdgData, slug)));
    }
  }
  return allowed;
}

function isDefaultDesktopUserDataDir(platform, userDataDir, launchCfg) {
  if (!userDataDir) return true;
  const norm = normalizeComparePath(userDataDir);
  if (!norm) return true;
  if (launchCfg.isolatedUserDataDirs.has(norm)) return false;
  const allowedDefaults = resolveStandardDefaultUserDataDirs(platform);
  if (allowedDefaults.size === 0) return false;
  return allowedDefaults.has(norm);
}

function snapshotPlatformDesktopInstances(
  cockpitDir,
  opts,
  { includeStorePackages = true, probeOverride = null, hostPlatform = process.platform } = {},
) {
  const launchCfg = readCockpitLaunchConfig(cockpitDir, opts.platform, opts);
  const { spec } = launchCfg;
  const supported = Boolean(
    opts.desktopExe ||
      spec.automationSwitchBehavior !== "cli_only" ||
      launchCfg.configuredAppPath,
  );

  if (!supported) {
    return {
      platform: opts.platform,
      supported: false,
      automationSwitchBehavior: spec.automationSwitchBehavior,
      wasRunningBeforeSwitch: false,
      callerHostProtected: false,
      protectedHostPids: [],
      processProbeError: null,
      configuredAppPath: null,
      defaultLaunchMode: launchCfg.defaultLaunchMode,
      storePackage: null,
      runningInstances: [],
      isolatedMultiInstances: [],
      specifiedApp: { enabled: false, path: null, wasRunning: false, pids: [] },
    };
  }

  const probe =
    typeof probeOverride === "function"
      ? probeOverride(launchCfg, opts, { includeStorePackages })
      : probeOsDesktopProcesses(launchCfg, opts, { includeStorePackages });
  const protectedHostPidSet = new Set();
  let callerHostProtected = Boolean(
    !opts.desktopExe &&
      (opts.platform === "antigravity" || opts.platform === "antigravity_ide") &&
      process.env.ANTIGRAVITY_LS_ADDRESS,
  );

  const specPathNorm = normalizeComparePath(launchCfg.specifiedAppPath);
  const rawSpecifiedAppCandidates = [];
  const rawGuiCandidates = [];

  for (const proc of probe.processes || []) {
    if (!proc?.pid || proc.pid === process.pid) continue;

    // Identify target-platform caller ancestors (including CLI/app-server hosts) BEFORE GUI-only filtering
    if (probe.ancestorPids?.has(proc.pid) && isTargetPlatformHostAncestor(opts.platform, proc, launchCfg, opts)) {
      callerHostProtected = true;
      protectedHostPidSet.add(proc.pid);
      continue;
    }

    if (isHelperOrNodeWorkerCmd(proc.cmd)) continue;

    const procExeNorm = normalizeComparePath(proc.exe || "");
    if (specPathNorm && procExeNorm === specPathNorm) {
      if (probe.ancestorPids?.has(proc.pid)) {
        protectedHostPidSet.add(proc.pid);
      } else {
        rawSpecifiedAppCandidates.push(proc.pid);
      }
    }

    if (isCliOrDaemonProcess(opts.platform, proc, launchCfg, opts, hostPlatform)) continue;

    if (probe.ancestorPids?.has(proc.pid)) {
      callerHostProtected = true;
      protectedHostPidSet.add(proc.pid);
      continue;
    }

    rawGuiCandidates.push(proc);
  }

  // Exclude any sidecar/worker spawned inside the caller host's descendant subtree,
  // and deduplicate child GUI processes whose ancestor is already a matched GUI main process.
  const survivingGuiProcs = rawGuiCandidates.filter(
    (proc) => !hasAncestorInSet(proc.pid, protectedHostPidSet, probe.ppidMap),
  );
  const survivingPidSet = new Set(survivingGuiProcs.map((p) => p.pid));
  const rootGuiProcs = survivingGuiProcs.filter(
    (proc) => !hasAncestorInSet(proc.pid, survivingPidSet, probe.ppidMap),
  );

  const specifiedAppPids = rawSpecifiedAppCandidates.filter(
    (pid) => !hasAncestorInSet(pid, protectedHostPidSet, probe.ppidMap),
  );

  const runningInstances = [];
  const isolatedMultiInstances = [];
  for (const proc of rootGuiProcs) {
    const userDataDir = extractUserDataDirFromCmd(proc.cmd);
    const item = {
      pid: proc.pid,
      name: proc.name || path.basename(proc.exe || ""),
      executablePath: proc.exe || null,
      userDataDir: userDataDir || null,
    };
    if (isDefaultDesktopUserDataDir(opts.platform, userDataDir, launchCfg)) {
      runningInstances.push(item);
    } else {
      isolatedMultiInstances.push(item);
    }
  }

  return {
    platform: opts.platform,
    supported: true,
    automationSwitchBehavior: spec.automationSwitchBehavior,
    wasRunningBeforeSwitch: runningInstances.length > 0,
    callerHostProtected,
    protectedHostPids: [...protectedHostPidSet],
    processProbeError: probe.probeError || null,
    configuredAppPath: launchCfg.configuredAppPath,
    defaultLaunchMode: launchCfg.defaultLaunchMode,
    defaultExtraArgs: launchCfg.defaultExtraArgs,
    storePackage: probe.storePackage,
    runningInstances,
    isolatedMultiInstances,
    specifiedApp: {
      enabled: launchCfg.specifiedAppEnabled,
      path: launchCfg.specifiedAppPath,
      wasRunning: specifiedAppPids.length > 0,
      pids: specifiedAppPids,
    },
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function stopPidsGracefully(pids, timeoutMs = 12_000) {
  const uniquePids = [...new Set(pids.filter((pid) => isPidAlive(pid)))];
  if (uniquePids.length === 0) return { stoppedPids: [], stillAlivePids: [] };

  const gracefulBudgetMs = Math.min(4_500, Math.max(1_000, Math.floor(timeoutMs / 2)));
  if (process.platform === "win32") {
    for (const pid of uniquePids) {
      try {
        execFileSync("taskkill", ["/PID", String(pid)], { stdio: "ignore", timeout: 3_000, windowsHide: true });
      } catch {}
    }
  } else {
    for (const pid of uniquePids) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }

  const gracefulDeadline = Date.now() + gracefulBudgetMs;
  while (Date.now() < gracefulDeadline) {
    if (uniquePids.every((pid) => !isPidAlive(pid))) {
      return { stoppedPids: uniquePids, stillAlivePids: [] };
    }
    await sleepMs(200);
  }

  const remaining = uniquePids.filter((pid) => isPidAlive(pid));
  if (process.platform === "win32") {
    for (const pid of remaining) {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          timeout: 5_000,
          windowsHide: true,
        });
      } catch {}
    }
  } else {
    for (const pid of remaining) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }

  const forceDeadline = Date.now() + Math.max(1_500, timeoutMs - gracefulBudgetMs);
  while (Date.now() < forceDeadline) {
    if (uniquePids.every((pid) => !isPidAlive(pid))) break;
    await sleepMs(200);
  }

  const stillAlivePids = uniquePids.filter((pid) => isPidAlive(pid));
  return {
    stoppedPids: uniquePids.filter((pid) => !stillAlivePids.includes(pid)),
    stillAlivePids,
  };
}

function buildSanitizedGuiEnv(platform) {
  const env = { ...process.env };
  if (platform === "codex") {
    delete env.CODEX_ELECTRON_USER_DATA_PATH;
    delete env.CODEX_CLI_PATH;
    const resolvedHome = resolveCodexHome();
    const standardHome = path.join(os.homedir(), ".codex");
    let sameHome = normalizeComparePath(resolvedHome) === normalizeComparePath(standardHome);
    if (!sameHome) {
      try {
        sameHome =
          normalizeComparePath(fs.realpathSync(resolvedHome)) ===
          normalizeComparePath(fs.realpathSync(standardHome));
      } catch {}
    }
    if (sameHome) {
      delete env.CODEX_HOME;
    } else {
      env.CODEX_HOME = resolvedHome;
    }
  }
  return env;
}

function quoteWinCommandArg(arg) {
  const str = String(arg);
  if (str.length > 0 && !/[\s"]/u.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

async function spawnDetachedGuiProcess(command, args, env) {
  if (process.platform === "win32") {
    // Launch via Start-Process inside an ephemeral PowerShell session so the GUI
    // child never inherits stdout/stderr pipe handles from the calling CLI/agent.
    const escapedFile = String(command).replace(/'/g, "''");
    const joinedArgs = args.map(quoteWinCommandArg).join(" ").replace(/'/g, "''");
    const argClause = joinedArgs ? ` -ArgumentList '${joinedArgs}'` : "";
    const psStart = `
$ErrorActionPreference = 'Stop'
$proc = Start-Process -FilePath '${escapedFile}'${argClause} -PassThru
Write-Output ('COCKPIT_PROBE_JSON:' + (@{ pid = [int]$proc.Id } | ConvertTo-Json -Compress))
`;
    const res = runWindowsPowerShellJson(psStart, 12_000, { errorAction: "Stop", env });
    return res?.pid || null;
  }

  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.once("error", (err) => reject(err));
    child.once("spawn", () => {
      child.unref();
      resolve(child.pid || null);
    });
  });
}

function resolveMacAppBundleRoot(rawPath) {
  if (!rawPath) return null;
  const idx = rawPath.toLowerCase().indexOf(".app");
  if (idx === -1) return null;
  return rawPath.slice(0, idx + 4);
}

function buildDesktopLaunchPlan(cockpitDir, opts, preSwitchSnap) {
  const env = buildSanitizedGuiEnv(opts.platform);
  const extraArgs = Array.isArray(preSwitchSnap.defaultExtraArgs) ? preSwitchSnap.defaultExtraArgs : [];

  // 1. Explicit --desktop-exe override
  if (opts.desktopExe) {
    if (!fs.existsSync(opts.desktopExe)) {
      throw new Error(`APP_PATH_NOT_FOUND:${opts.platform} (--desktop-exe '${opts.desktopExe}' does not exist)`);
    }
    if (process.platform === "win32" && isWindowsAppsPath(opts.desktopExe)) {
      const pkg = resolveStorePackageHintFromPath(opts.desktopExe) || preSwitchSnap.storePackage;
      if (!pkg?.familyName || !pkg?.appId) {
        throw new Error(`APP_PATH_NOT_FOUND:${opts.platform} (unable to resolve MSIX package identity for '${opts.desktopExe}')`);
      }
      return { kind: "windows_store", pkg, extraArgs, env };
    }
    if (process.platform === "darwin" && opts.desktopExe.toLowerCase().endsWith(".app")) {
      return { kind: "macos_bundle", appBundle: opts.desktopExe, extraArgs, env };
    }
    return { kind: "direct_exe", exePath: opts.desktopExe, strategy: "explicit_desktop_exe", extraArgs, env };
  }

  const candidatePaths = [
    preSwitchSnap.configuredAppPath,
    preSwitchSnap.runningInstances?.[0]?.executablePath,
    preSwitchSnap.storePackage?.executable,
  ].filter(Boolean);

  // 2. Windows Store / MSIX registered package route
  if (
    process.platform === "win32" &&
    preSwitchSnap.storePackage?.familyName &&
    preSwitchSnap.storePackage?.appId &&
    (candidatePaths.length === 0 || candidatePaths.some((p) => isWindowsAppsPath(p)))
  ) {
    return { kind: "windows_store", pkg: preSwitchSnap.storePackage, extraArgs, env };
  }

  // 3. macOS .app bundle route (open -n -a)
  if (process.platform === "darwin") {
    const bundleFromPath = candidatePaths.map(resolveMacAppBundleRoot).find((b) => b && fs.existsSync(b));
    const specBundles = (PLATFORM_DESKTOP_SPECS[opts.platform]?.macAppNames || [])
      .map((name) => `/Applications/${name}`)
      .find((b) => fs.existsSync(b));
    const appBundle = bundleFromPath || specBundles;
    if (!appBundle) {
      throw new Error(`APP_PATH_NOT_FOUND:${opts.platform}`);
    }
    return { kind: "macos_bundle", appBundle, extraArgs, env };
  }

  // 4. Direct unpackaged desktop executable (Windows / Linux, including PATH lookup)
  const resolvedCandidates = candidatePaths
    .filter((p) => !isWindowsAppsPath(p))
    .map((p) => (fs.existsSync(p) ? p : resolveExecutableInPath(p)))
    .filter(Boolean);
  if (resolvedCandidates.length === 0 && process.platform === "linux") {
    for (const binName of PLATFORM_DESKTOP_SPECS[opts.platform]?.linuxExeNames || []) {
      const found = resolveExecutableInPath(binName);
      if (found) {
        resolvedCandidates.push(found);
        break;
      }
    }
  }

  const existingExe = resolvedCandidates[0] || null;
  if (!existingExe) {
    throw new Error(
      `APP_PATH_NOT_FOUND:${opts.platform} (no configured or previously running desktop executable found)`,
    );
  }
  return { kind: "direct_exe", exePath: existingExe, strategy: "direct_executable", extraArgs, env };
}

async function executeDesktopLaunchPlan(plan, platform) {
  if (plan.kind === "windows_store") {
    const { pkg, extraArgs, env } = plan;
    const sysRoot = process.env.SystemRoot || process.env.windir || "";
    const explorerExe = sysRoot ? path.join(sysRoot, "explorer.exe") : "explorer.exe";
    const shellTarget = `shell:AppsFolder\\${pkg.familyName}!${pkg.appId}`;
    const hasCustomCodexHome = Boolean(platform === "codex" && env.CODEX_HOME);

    if (!hasCustomCodexHome && extraArgs.length === 0) {
      const launcherPid = await spawnDetachedGuiProcess(explorerExe, [shellTarget], env);
      return {
        strategy: "windows_store_shell_apps_folder",
        target: shellTarget,
        executablePath: pkg.executable || null,
        launcherPid,
      };
    }

    const escapedFamily = pkg.familyName.replace(/'/g, "''");
    const escapedAppId = pkg.appId.replace(/'/g, "''");
    const escapedExe = String(pkg.executable).replace(/'/g, "''");
    const joinedArgs = extraArgs.map(quoteWinCommandArg).join(" ").replace(/'/g, "''");
    const psActivate = `
try {
  Invoke-CommandInDesktopPackage -PackageFamilyName '${escapedFamily}' -AppId '${escapedAppId}' -PreventBreakaway -Command '${escapedExe}'${joinedArgs ? ` -Args '${joinedArgs}'` : ""}
  Write-Output 'COCKPIT_PROBE_JSON:{"ok":true}'
} catch {
  $msg = $_.Exception.Message -replace '[\\r\\n]+', ' '
  Write-Output ('COCKPIT_PROBE_JSON:' + (@{ ok = $false; error = $msg } | ConvertTo-Json -Compress))
}
`;
    const actRes = runWindowsPowerShellJson(psActivate, 15_000, { errorAction: "Stop", env });
    if (actRes?.ok) {
      return {
        strategy: "windows_package_identity",
        target: `${pkg.familyName}!${pkg.appId}`,
        executablePath: pkg.executable || null,
        launcherPid: null,
      };
    }
    // If OS policy blocks Invoke-CommandInDesktopPackage (e.g., Developer Mode disabled) and no extra CLI switches are mandatory, fall back to standard Explorer shell activation
    if (extraArgs.length === 0) {
      const launcherPid = await spawnDetachedGuiProcess(explorerExe, [shellTarget], env);
      return {
        strategy: "windows_store_shell_apps_folder_fallback",
        target: shellTarget,
        executablePath: pkg.executable || null,
        launcherPid,
        warning: `Invoke-CommandInDesktopPackage unavailable (${actRes?.error || "blocked"}); fell back to shell:AppsFolder.`,
      };
    }
    throw new Error(`Windows Store package activation failed: ${actRes?.error || "unknown error"}`);
  }

  if (plan.kind === "macos_bundle") {
    const openArgs = ["-n", "-a", plan.appBundle];
    if (plan.extraArgs.length > 0) openArgs.push("--args", ...plan.extraArgs);
    const launcherPid = await spawnDetachedGuiProcess("open", openArgs, plan.env);
    return {
      strategy: "macos_open_app",
      target: plan.appBundle,
      executablePath: plan.appBundle,
      launcherPid,
    };
  }

  const launcherPid = await spawnDetachedGuiProcess(plan.exePath, plan.extraArgs, plan.env);
  return {
    strategy: plan.strategy,
    target: plan.exePath,
    executablePath: plan.exePath,
    launcherPid,
  };
}

async function reconcileDesktopInstancesAfterSwitch(cockpitDir, opts, preSwitchSnap) {
  const wasRunningBeforeSwitch = Boolean(preSwitchSnap?.wasRunningBeforeSwitch);
  const beforePids = (preSwitchSnap?.runningInstances || []).map((i) => i.pid);
  const beforePidSet = new Set(beforePids);

  if (!opts.restartRunningInstances) {
    return {
      attempted: false,
      restarted: false,
      action: "disabled_by_flag",
      wasRunningBeforeSwitch,
      beforePids,
      afterPids: [],
    };
  }

  if (preSwitchSnap?.callerHostProtected) {
    return {
      attempted: false,
      restarted: false,
      action: "caller_host_protected",
      wasRunningBeforeSwitch,
      beforePids,
      afterPids: preSwitchSnap.protectedHostPids || beforePids,
      warning:
        "Skipped restarting desktop client because the current command is running inside that host process tree.",
    };
  }

  if (!wasRunningBeforeSwitch && !opts.launchClient) {
    return {
      attempted: false,
      restarted: false,
      action: "not_running_before_switch",
      wasRunningBeforeSwitch: false,
      beforePids: [],
      afterPids: [],
    };
  }

  const startedAt = Date.now();
  const expectsCockpitNativeRestart =
    !opts.desktopExe &&
    preSwitchSnap?.automationSwitchBehavior !== "stops_without_relaunch" &&
    preSwitchSnap?.automationSwitchBehavior !== "injects_without_relaunch" &&
    preSwitchSnap?.automationSwitchBehavior !== "cli_only";

  // Check whether Cockpit's native switch handler already restarted (or is right now restarting) the client
  const nativeWaitBudgetMs = expectsCockpitNativeRestart ? 2_000 : 0;
  const nativeWaitDeadline = Date.now() + nativeWaitBudgetMs;
  let lingeringBeforePids = beforePids.filter((pid) => isPidAlive(pid));

  while (true) {
    const postSwitchProbe = snapshotPlatformDesktopInstances(cockpitDir, opts, { includeStorePackages: false });
    const postSwitchPids = postSwitchProbe.runningInstances.map((i) => i.pid);
    lingeringBeforePids = beforePids.filter((pid) => isPidAlive(pid));

    if (lingeringBeforePids.length === 0 && postSwitchPids.some((pid) => !beforePidSet.has(pid))) {
      return {
        attempted: true,
        restarted: true,
        action: "already_restarted_by_cockpit",
        wasRunningBeforeSwitch,
        beforePids,
        afterPids: postSwitchPids,
        elapsedMs: Date.now() - startedAt,
      };
    }
    if (lingeringBeforePids.length > 0 || Date.now() >= nativeWaitDeadline) {
      break;
    }
    await sleepMs(250);
  }

  // Validate launch target BEFORE terminating any lingering pre-switch desktop processes
  let launchPlan = null;
  try {
    launchPlan = buildDesktopLaunchPlan(cockpitDir, opts, preSwitchSnap);
  } catch (err) {
    return {
      attempted: true,
      restarted: false,
      action: "launch_failed",
      wasRunningBeforeSwitch,
      beforePids,
      afterPids: lingeringBeforePids,
      error: redactSensitiveText(err?.message || String(err)),
    };
  }

  // Ensure any lingering pre-switch desktop processes exit cleanly before relaunching
  if (lingeringBeforePids.length > 0) {
    const stopRes = await stopPidsGracefully(lingeringBeforePids, Math.min(12_000, opts.restartTimeoutMs));
    if (stopRes.stillAlivePids.length > 0) {
      return {
        attempted: true,
        restarted: false,
        action: "stop_previous_failed",
        wasRunningBeforeSwitch,
        beforePids,
        afterPids: stopRes.stillAlivePids,
        error: `Failed to close pre-switch desktop process(es): ${stopRes.stillAlivePids.join(", ")}`,
      };
    }
  }

  let dispatchInfo = null;
  try {
    dispatchInfo = await executeDesktopLaunchPlan(launchPlan, opts.platform);
  } catch (err) {
    return {
      attempted: true,
      restarted: false,
      action: "launch_failed",
      wasRunningBeforeSwitch,
      beforePids,
      afterPids: [],
      error: redactSensitiveText(err?.message || String(err)),
    };
  }

  // Confirm new stable desktop main process (mirrors Cockpit wait_for_codex_default_start_pid)
  let stableCandidateKey = "";
  let stableStreak = 0;
  let confirmedInstances = [];
  const confirmDeadline = Date.now() + opts.restartTimeoutMs;

  while (Date.now() < confirmDeadline) {
    await sleepMs(250);
    const snapNow = snapshotPlatformDesktopInstances(cockpitDir, opts, { includeStorePackages: false });
    const fresh = snapNow.runningInstances.filter((item) => !beforePidSet.has(item.pid));
    const oldStillRunning = beforePids.some((pid) => isPidAlive(pid));

    if (!oldStillRunning && fresh.length > 0) {
      const key = fresh
        .map((i) => i.pid)
        .sort((a, b) => a - b)
        .join(",");
      if (key === stableCandidateKey) {
        stableStreak += 1;
      } else {
        stableCandidateKey = key;
        stableStreak = 1;
      }
      if (stableStreak >= 2) {
        confirmedInstances = fresh;
        break;
      }
    } else {
      stableCandidateKey = "";
      stableStreak = 0;
    }
  }

  let specifiedAppRestarted = undefined;
  if (
    opts.platform === "codex" &&
    preSwitchSnap.specifiedApp?.enabled &&
    preSwitchSnap.specifiedApp?.path &&
    (preSwitchSnap.specifiedApp.wasRunning || opts.launchClient) &&
    fs.existsSync(preSwitchSnap.specifiedApp.path)
  ) {
    try {
      if (preSwitchSnap.specifiedApp.pids.length > 0) {
        await stopPidsGracefully(preSwitchSnap.specifiedApp.pids, 8_000);
      }
      const specPath = preSwitchSnap.specifiedApp.path;
      const specEnv = buildSanitizedGuiEnv(opts.platform);
      const macBundle = process.platform === "darwin" ? resolveMacAppBundleRoot(specPath) : null;
      if (macBundle && fs.existsSync(macBundle)) {
        await spawnDetachedGuiProcess("open", ["-n", "-a", macBundle], specEnv);
      } else {
        await spawnDetachedGuiProcess(specPath, [], specEnv);
      }
      specifiedAppRestarted = true;
    } catch {
      specifiedAppRestarted = false;
    }
  }

  if (confirmedInstances.length === 0) {
    return {
      attempted: true,
      restarted: false,
      action: "confirmation_timeout",
      strategy: dispatchInfo.strategy,
      launchTarget: dispatchInfo.target,
      wasRunningBeforeSwitch,
      beforePids,
      afterPids: [],
      specifiedAppRestarted,
      elapsedMs: Date.now() - startedAt,
      error: `Dispatched desktop client (${dispatchInfo.strategy}: ${dispatchInfo.target}), but no stable new main GUI process was confirmed within ${opts.restartTimeoutMs}ms.`,
    };
  }

  return {
    attempted: true,
    restarted: true,
    action: "restarted_by_switcher",
    strategy: dispatchInfo.strategy,
    launchTarget: dispatchInfo.target,
    ...(dispatchInfo.warning ? { warning: dispatchInfo.warning } : {}),
    wasRunningBeforeSwitch,
    beforePids,
    afterPids: confirmedInstances.map((i) => i.pid),
    executablePath: confirmedInstances[0]?.executablePath || dispatchInfo.executablePath || null,
    specifiedAppRestarted,
    elapsedMs: Date.now() - startedAt,
  };
}

function buildPostSwitchSyncHint(platform, instanceRestart = null, { stale = false } = {}) {
  if (instanceRestart?.attempted && !instanceRestart.restarted) {
    return buildCompactSyncHint({ reason: "switched_but_instance_restart_failed" }, false);
  }
  const desktopNote = instanceRestart?.restarted ? "Desktop restarted. " :
    instanceRestart?.wasRunningBeforeSwitch ? "Confirm the desktop reloaded its credentials. " : "";
  if (stale) {
    return desktopNote + "Stale summary. Verify live client identity and periodic quota read-only. " +
      "If still on the old account, reconnect and recheck. Resume only with a unique match and usable included quota.";
  }
  if (platform === "codex") {
    return desktopNote + "Reload Codex credentials if needed. Reconnect a bridge only if still on the old account. " +
      "Check identity and plan quota together with reconciliation enabled. Resume unfinished work only if healthy and still paused.";
  }
  return desktopNote + buildCompactSyncHint({ platform }, false);
}

async function ensureValidLivePlatformIfNeeded(server, opts) {
  if (PLATFORM_SET.has(opts.platform)) return;
  const livePlatforms = await callCockpitAutomation(server, { operation: "platforms" }, opts.timeoutMs);
  if (!Array.isArray(livePlatforms) || !livePlatforms.includes(opts.platform)) {
    failCli(
      `Unsupported --platform '${opts.platform}'.`,
      `Cockpit-Tools (${server.appVersion || "live"}) supports: ${(livePlatforms || PLATFORMS).join(", ")}.`,
    );
  }
}

async function main() {
  const startedAtMs = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  opts.observedAtMs ??= startedAtMs;
  const observedAtIso = new Date(startedAtMs).toISOString();
  GLOBAL_PUBLIC_SAFE = Boolean(opts.publicSafe);
  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.subcommand === "platforms") {
    if (!opts.live) {
      writeBoundedJson({ ok: true, source: "protocol_v1", count: PLATFORMS.length, platforms: PLATFORMS }, opts.maxChars);
      return;
    }
    const server = readServerConfig();
    const livePlatforms = await callCockpitAutomation(server, { operation: "platforms" }, opts.timeoutMs);
    writeBoundedJson(
      { ok: true, source: "cockpit_live", appVersion: server.appVersion, count: livePlatforms.length, platforms: livePlatforms },
      opts.maxChars,
    );
    return;
  }

  if (opts.subcommand === "instances") {
    if (!PLATFORM_SET.has(opts.platform) && !opts.desktopExe) {
      const server = readServerConfig();
      await ensureValidLivePlatformIfNeeded(server, opts);
    }
    const snap = snapshotPlatformDesktopInstances(resolveCockpitDir(), opts);
    writeBoundedJson({ ok: true, ...sanitizeDesktopForOutput(snap) }, opts.maxChars);
    return;
  }

  if (opts.subcommand === "drain-check") {
    if (!PLATFORM_SET.has(opts.platform) && opts.processNames.size === 0) {
      const server = readServerConfig();
      await ensureValidLivePlatformIfNeeded(server, opts);
    }
    const drain = await checkActiveSessions(opts);
    const dir = process.env.COCKPIT_SERVER_JSON ? path.dirname(path.resolve(process.env.COCKPIT_SERVER_JSON)) : resolveCockpitDir();
    const { latestSwitchAtIso } = readPlatformSwitchActivity(dir, opts.platform);
    writeBoundedJson({ ok: drain.clearToSwitch, observedAtIso, latestSwitchAtIso, ...drain }, opts.maxChars, drain.clearToSwitch ? 0 : 3);
    return;
  }

  const server = readServerConfig();
  const startActivity = opts.subcommand === "switch" ? readPlatformSwitchActivity(server.cockpitDir, opts.platform) : null;
  await ensureValidLivePlatformIfNeeded(server, opts);

  if (opts.subcommand === "status") {
    const snap = await loadPlatformStatus(server, opts);
    const desktopInstances = sanitizeDesktopForOutput(
      snapshotPlatformDesktopInstances(server.cockpitDir, opts, {
        includeStorePackages: false,
      }),
    );
    const pagedAccounts = snap.rows.slice(opts.offset, opts.offset + opts.limit);
    writeBoundedJson(
      {
        ok: true,
        observedAtIso,
        latestSwitchAtIso: snap.activity.latestSwitchAtIso,
        nowSec: snap.nowSec,
        platform: snap.platform,
        strategy: snap.strategy,
        cockpitCurrentSource: snap.cockpitCurrentSource,
        localClientIdentity: snap.localClientIdentity,
        externalClientMismatch: snap.externalClientMismatch,
        currentAccount: snap.currentAccount,
        desktopInstances,
        totalAccounts: snap.totalAccounts,
        offset: opts.offset,
        limit: opts.limit,
        returnedAccounts: pagedAccounts.length,
        anyUsable: snap.anyUsable,
        nextEarliestResetAt: snap.nextEarliestResetAt,
        secondsUntilEarliestReset: snap.secondsUntilEarliestReset,
        ...(snap.quotaErrors ? { quotaErrors: snap.quotaErrors } : {}),
        usableCandidates: snap.usableCandidates,
        accounts: pagedAccounts,
      },
      opts.maxChars,
    );
    return;
  }

  if (opts.subcommand === "switch") {
    // Snapshot running desktop instances BEFORE Gate 1; caller-host protection cannot be bypassed by --ignore-running
    const preSwitchDesktop = snapshotPlatformDesktopInstances(server.cockpitDir, opts);
    const preSwitchDesktopOut = sanitizeDesktopForOutput(preSwitchDesktop);
    if (preSwitchDesktop.processProbeError) {
      writeBoundedJson(
        {
          ok: false,
          switched: false,
          platform: opts.platform,
          reason: "desktop_probe_failed",
          remediation:
            "System process enumeration failed, so caller-host self-protection and running desktop state could not be confirmed. Resolve process-probe permissions or environment issues before switching.",
          error: preSwitchDesktop.processProbeError,
          desktopInstances: preSwitchDesktopOut,
        },
        opts.maxChars,
        3,
      );
      return;
    }
    if (preSwitchDesktop.callerHostProtected) {
      writeBoundedJson(
        {
          ok: false,
          switched: false,
          platform: opts.platform,
          reason: "caller_host_session_active",
          remediation:
            "Refusing to switch accounts on the active caller host platform while running inside its process tree, as Cockpit switch would terminate or corrupt the current host session.",
          protectedHostPids: preSwitchDesktop.protectedHostPids,
          desktopInstances: preSwitchDesktopOut,
          runningSessions: (preSwitchDesktop.protectedHostPids || []).map((pid) => ({
            source: "caller_host_process",
            id: String(pid),
            state: "running",
          })),
        },
        opts.maxChars,
        3,
      );
      return;
    }

    // Gate 1: Active-Session Drain Gate (single-account Credit risk check; never mask unknown risk)
    const drainCheck = opts.ignoreRunning ? null : await checkActiveSessions(opts);
    if (drainCheck && !drainCheck.clearToSwitch) {
      await emitDrainBlockedResponse(server, opts, drainCheck);
      return;
    }

    const wouldRestartDesktopInstances = Boolean(
      opts.restartRunningInstances &&
        (preSwitchDesktop.wasRunningBeforeSwitch || opts.launchClient) &&
        !preSwitchDesktop.callerHostProtected,
    );

    // Gate 2: Live Quota & External-Switch Verification
    const snap = await loadPlatformStatus(server, opts);
    const ext = detectExternalSwitch(opts, snap);
    const rawCurrent = resolveActiveRow(snap, ext);
    async function checkActivity(contended = false, targetRow = null) {
      const result = await observeSwitch(server, opts, startActivity, snap, preSwitchDesktopOut, contended, targetRow);
      if (!result) return false;
      writeBoundedJson(result, opts.maxChars, result.ok ? 0 : 1);
      return true;
    }
    const changed = ext.switchedExternally || switchActivitySignals(startActivity, null, opts).size > 0 ||
      switchActivitySignals(snap.activity, startActivity, opts).size > 0;
    if (changed || ext.sourceUnverified || ext.multipleCurrent || (!rawCurrent && (snap.currentAccount || ext.sameIdentityAllCount > 1))) {
      if (await checkActivity()) return;
    }

    const effectiveExhaustedIds = new Set();
    if (opts.currentExhausted) {
      if (ext.fromRowId) effectiveExhaustedIds.add(ext.fromRowId);
      if (rawCurrent?.id) effectiveExhaustedIds.add(rawCurrent.id);
    }
    function effectiveRow(r) {
      if (!effectiveExhaustedIds.has(r.id)) return r;
      const updatedExtra = {
        ...r.extraCredits,
        burnRiskActive: Boolean(r.extraCredits?.autoFallbackRisk),
      };
      return {
        ...r,
        usable: false,
        includedQuotaExhausted: true,
        creditProtectionTriggered: Boolean(updatedExtra.actionable),
        extraCredits: updatedExtra,
      };
    }
    const effectiveCurrentRow = rawCurrent ? effectiveRow(rawCurrent) : null;

    if (!opts.to && !opts.forceCurrent && !opts.currentExhausted && effectiveCurrentRow?.usable) {
      if (await checkActivity()) return;
      writeBoundedJson(
        {
          ok: true,
          switched: false,
          ...(opts.dryRun ? { dryRun: true } : {}),
          platform: opts.platform,
          reason: "current_account_still_usable",
          detail: "All included quota windows show remaining capacity. No switch was made.",
          ...(effectiveCurrentRow.extraCredits?.autoFallbackRisk ? { creditGuardNote: CREDIT_GUARD_NOTE } : {}),
          ...(effectiveCurrentRow.summaryStale ? { staleQuotaNote: STALE_QUOTA_NOTE } : {}),
          currentAccount: effectiveCurrentRow,
          desktopInstances: preSwitchDesktopOut,
        },
        opts.maxChars,
        0,
      );
      return;
    }

    // Gate 3: Target Candidate Resolution
    let target = null;
    if (opts.to) {
      const effectiveRows = snap.rows.map(effectiveRow);
      target = effectiveRows.find((r) => r.id === opts.to) || null;
      if (!target) {
        if (await checkActivity()) return;
        const shownTo = GLOBAL_PUBLIC_SAFE ? `[REDACTED_REF:${shortOpaqueHash(opts.to)}]` : opts.to;
        failCli(
          `Target --to '${shownTo}' not found on platform '${opts.platform}'.`,
          `Run 'node "${scriptInvocationPath()}" status --platform ${opts.platform}' to inspect valid account IDs.`,
        );
      }
      const targetQuotaBroken =
        target.quotaStatus === "failed" || target.quotaStatus === "unavailable" || target.quotaStatus === "unknown";
      const exhaustedSource = effectiveExhaustedIds.has(target.id);
      const targetUnverifiedOrEmpty =
        exhaustedSource || targetQuotaBroken || (!target.usable && !target.extraCredits?.actionable);
      if ((targetUnverifiedOrEmpty || (!target.usable && !opts.forceCurrent)) && (await checkActivity())) return;
      if (targetUnverifiedOrEmpty) {
        writeBoundedJson(
          {
            ok: false,
            switched: false,
            platform: opts.platform,
            reason: "explicit_target_unusable",
            remediation: exhaustedSource
              ? "The explicit target is the exhausted source account. Select another verified plan account."
              : targetQuotaBroken
              ? "Explicit target account quota status is failed/unavailable/unknown; resolve account health before switching."
              : "Explicit target account has neither usable included periodic quota nor actionable Credits; pick another healthy account or wait for its reset window.",
            targetAccount: target,
            nextEarliestResetAt: summarizeQuotas(effectiveRows, snap.nowSec).nextEarliestResetAt,
          },
          opts.maxChars,
          2,
        );
        return;
      }
      if (!target.usable && !opts.forceCurrent) {
        const creditConfirmationRequired = Boolean(target.extraCredits?.actionable);
        writeBoundedJson(
          {
            ok: false,
            switched: false,
            platform: opts.platform,
            reason: "explicit_target_unusable",
            creditConfirmationRequired,
            remediation:
              "Target account has no usable included periodic quota (only Credits/overage/reset cards remain). Obtain explicit user confirmation before consuming Credits or redeeming reset cards.",
            targetAccount: target,
            nextEarliestResetAt: summarizeQuotas(effectiveRows, snap.nowSec).nextEarliestResetAt,
          },
          opts.maxChars,
          2,
        );
        return;
      }
    } else {
      const candidateExcludeSet = new Set([...opts.excludeAccounts, ...effectiveExhaustedIds]);
      if (effectiveCurrentRow?.id) candidateExcludeSet.add(effectiveCurrentRow.id);
      target = await snap.selectCandidate(candidateExcludeSet);
      if (!target) {
        if (await checkActivity()) return;
        const effectiveRows = snap.rows.map(effectiveRow);
        const anyHealthyInPool = effectiveRows.some((r) => r.usable);
        const anyQuotaUnverified = effectiveRows.some(
          (r) =>
            r.quotaStatus === "failed" ||
            r.quotaStatus === "unavailable" ||
            r.quotaStatus === "unknown" ||
            (!r.usable && !r.includedQuotaExhausted && !r.creditOnly),
        );
        const accountsWithCreditsOnly = effectiveRows
          .filter((r) => !r.usable && r.extraCredits?.actionable)
          .map((r) => ({
            id: r.id,
            email: r.email,
            label: r.label,
            plan: r.plan,
            creditOnly: r.creditOnly,
            includedQuotaExhausted: r.includedQuotaExhausted,
            recoveryResetAt: r.recoveryResetAt,
            ...(r.recoveryResetAtIncomplete ? { recoveryResetAtIncomplete: true } : {}),
            extraCredits: r.extraCredits,
          }));

        let reason = "no_usable_accounts";
        let creditConfirmationRequired = accountsWithCreditsOnly.length > 0;
        let remediation =
          "All accounts have exhausted their included periodic quota. Strictly forbidden to autonomously spend paid/AI/overage Credits or redeem reset cards; report nextEarliestResetAt and available Credit balances to the user and wait for explicit confirmation.";

        if (effectiveRows.length === 0) {
          reason = "no_accounts_configured";
          creditConfirmationRequired = false;
          remediation = `No accounts found in Cockpit-Tools for platform '${opts.platform}'.`;
        } else if (anyHealthyInPool) {
          reason = "no_eligible_candidates";
          creditConfirmationRequired = false;
          remediation =
            "Healthy included-quota accounts exist in the pool but were excluded by --exclude-account or current-account filters. Adjust filters instead of treating this as full-pool exhaustion.";
        } else if (anyQuotaUnverified) {
          reason = "quota_status_unverified";
          creditConfirmationRequired = false;
          remediation =
            "One or more accounts could not be verified (quota fetch failed, unavailable, or lacked periodic window evidence). Retry read-only status verification or diagnose connectivity rather than declaring full-pool exhaustion.";
        }

        const nextEarliestResetAtIncomplete = effectiveRows.some((r) => !r.usable && r.recoveryResetAtIncomplete);

        writeBoundedJson(
          {
            ok: false,
            switched: false,
            ...(opts.dryRun ? { dryRun: true } : {}),
            platform: opts.platform,
            reason,
            creditConfirmationRequired,
            remediation,
            ...summarizeQuotas(effectiveRows, snap.nowSec),
            ...(nextEarliestResetAtIncomplete ? { nextEarliestResetAtIncomplete: true } : {}),
            ...(accountsWithCreditsOnly.length > 0 ? { accountsWithCreditsOnly } : {}),
            accounts: effectiveRows,
          },
          opts.maxChars,
          2,
        );
        return;
      }
    }

    const targetCreditGuardNote = target.extraCredits?.autoFallbackRisk ? CREDIT_GUARD_NOTE : undefined;
    const targetStaleQuotaNote = target.summaryStale ? STALE_QUOTA_NOTE : undefined;

    if (opts.dryRun) {
      if (await checkActivity(false, target)) return;
      writeBoundedJson(
        {
          ok: true,
          dryRun: true,
          switched: false,
          platform: opts.platform,
          strategy: opts.to ? "explicit_target" : opts.strategy,
          drainCheck,
          desktopInstances: preSwitchDesktopOut,
          wouldRestartDesktopInstances,
          fromAccount: effectiveCurrentRow,
          wouldSwitchTo: target,
          ...(targetCreditGuardNote ? { creditGuardNote: targetCreditGuardNote } : {}),
          ...(targetStaleQuotaNote ? { staleQuotaNote: targetStaleQuotaNote } : {}),
          onSuccessfulSwitch: `After executing --allow-switch: ${buildPostSwitchSyncHint(opts.platform, null, { stale: Boolean(target.summaryStale) })}`,
        },
        opts.maxChars,
        0,
      );
      return;
    }

    // Serialize the final drain, observation and one-shot write per platform.
    let switchResult;
    const lock = await acquireSwitchLock(server, opts);
    try {
      if (!opts.ignoreRunning) {
        const preWriteDrain = await checkActiveSessions(opts);
        if (!preWriteDrain.clearToSwitch) {
          await emitDrainBlockedResponse(
            server,
            opts,
            preWriteDrain,
            "A new active session started (or drain probe failed) during quota refresh.",
          );
          return;
        }
      }
      if (await checkActivity(lock.contended, target)) return;

      try {
        switchResult = await callCockpitAutomation(
          server,
          {
            operation: "switch",
            platform: opts.platform,
            accountId: target.id,
          },
          Math.max(opts.timeoutMs, 120_000),
        );
      } catch (err) {
        writeBoundedJson(
          {
            ok: false,
            switched: false,
            platform: opts.platform,
            reason: "switch_receipt_unconfirmed",
            remediation: RECEIPT_RECOVERY,
            error: redactSensitiveText(err?.message || String(err)),
          },
          opts.maxChars,
          1,
        );
        return;
      }
      if (!isValidSwitchReceipt(switchResult, opts.platform, target.id)) {
        writeBoundedJson(
          {
            ok: false,
            switched: false,
            platform: opts.platform,
            reason: "switch_receipt_unconfirmed",
            remediation: RECEIPT_RECOVERY,
            cockpitReceipt: sanitizeReceipt(switchResult),
          },
          opts.maxChars,
          1,
        );
        return;
      }
    } finally {
      lock.release();
    }

    let instanceRestart;
    try {
      instanceRestart = await reconcileDesktopInstancesAfterSwitch(
        server.cockpitDir,
        opts,
        preSwitchDesktop,
      );
    } catch (err) {
      instanceRestart = {
        attempted: true,
        restarted: false,
        action: "reconcile_exception",
        wasRunningBeforeSwitch: preSwitchDesktop.wasRunningBeforeSwitch,
        error: redactSensitiveText(err?.message || String(err)),
      };
    }
    const restartFailed = Boolean(instanceRestart.attempted && !instanceRestart.restarted);

    writeBoundedJson(
      {
        ok: !restartFailed,
        switched: true,
        ...(restartFailed
          ? {
              reason: "switched_but_instance_restart_failed",
              remediation:
                "Credentials have already been switched on disk (do NOT re-switch accounts). Relaunch the desktop client manually or check configured app path.",
            }
          : {}),
        platform: opts.platform,
        strategy: opts.to ? "explicit_target" : opts.strategy,
        drainCheck,
        fromAccount: effectiveCurrentRow,
        targetAccount: target,
        ...(targetCreditGuardNote ? { creditGuardNote: targetCreditGuardNote } : {}),
        ...(targetStaleQuotaNote ? { staleQuotaNote: targetStaleQuotaNote } : {}),
        cockpitReceipt: sanitizeReceipt(switchResult),
        instanceRestart,
        postSwitchSyncHint: buildPostSwitchSyncHint(opts.platform, instanceRestart, {
          stale: Boolean(target.summaryStale),
        }),
      },
      opts.maxChars,
      restartFailed ? 4 : 0,
    );
  }
}

export {
  PLATFORMS,
  PLATFORM_DESKTOP_SPECS,
  buildCompactSyncHint,
  buildPostSwitchSyncHint,
  checkActiveSessions,
  detectExternalSwitch,
  evaluatePlatformQuota,
  isCliOrDaemonProcess,
  isValidSwitchReceipt,
  loadPlatformStatus,
  matchingProcessNames,
  observeSwitch,
  peekCurrentAccountRiskForGate1,
  rankCandidates,
  readPlatformSwitchActivity,
  redactSensitiveText,
  resolveRowByLocalCodex,
  sanitizeDesktopForOutput,
  sanitizePayloadForPublic,
  sanitizeReceipt,
  snapshotPlatformDesktopInstances,
};

function cliEntryPath(filePath) {
  try {
    return normalizeComparePath(fs.realpathSync(filePath));
  } catch {
    return normalizeComparePath(path.resolve(filePath));
  }
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  try {
    return cliEntryPath(process.argv[1]) === cliEntryPath(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  main().catch((err) => {
    process.stderr.write(`[ERROR] ${diagnosticText(err?.message || String(err))}\n`);
    process.exit(1);
  });
}
