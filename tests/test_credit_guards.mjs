import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  PLATFORMS,
  PLATFORM_DESKTOP_SPECS,
  evaluatePlatformQuota,
  isCliOrDaemonProcess,
  redactSensitiveText,
  snapshotPlatformDesktopInstances,
} from "../scripts/cockpit_switch.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/cockpit_switch.mjs");

// Synthetic fixture date constants (not tied to real host sessions)
const FIXTURE_DATE_PARTS = ["2099", "01", "15"];
const FIXTURE_ROLLOUT_TS = "2099-01-15T00-00-00";

function makeSyntheticJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function writeLocalCodexAuth(codexHome, { email, planType, userId, workspaceAccountId }) {
  const jwt = makeSyntheticJwt({
    email,
    "https://api.openai.com/auth": {
      chatgpt_plan_type: planType,
      chatgpt_user_id: userId,
      chatgpt_account_id: workspaceAccountId,
    },
  });
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ tokens: { id_token: jwt, account_id: workspaceAccountId } }),
  );
}

function clearLocalCodexAuth(codexHome) {
  const p = path.join(codexHome, "auth.json");
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

function buildIsolatedEnv(extra) {
  const allow = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "SYSTEMROOT",
    "WINDIR",
    "ComSpec",
    "COMSPEC",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
  ];
  const env = {};
  for (const key of allow) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

function createMockCockpitServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.on("clientError", (_err, sock) => sock.destroy());
    srv.on("upgrade", (req, socket) => {
      socket.on("error", () => {});
      const key = req.headers["sec-websocket-key"];
      const accept = crypto
        .createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < offset + maskLen + len) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
          buf = buf.subarray(offset + maskLen + len);
          if (masked) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
          }
          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString("utf8"));
            let respObj;
            try {
              const replyData = handler(msg.payload.command);
              respObj = {
                type: "response.automation",
                payload: {
                  requestId: msg.payload.requestId,
                  status: "ok",
                  data: replyData,
                },
              };
            } catch (err) {
              respObj = {
                type: "response.automation",
                payload: {
                  requestId: msg.payload.requestId,
                  status: "error",
                  code: "mock_error",
                  message: err.message || String(err),
                },
              };
            }
            const out = Buffer.from(JSON.stringify(respObj), "utf8");
            let header;
            if (out.length < 126) {
              header = Buffer.from([0x81, out.length]);
            } else if (out.length < 65536) {
              header = Buffer.alloc(4);
              header[0] = 0x81;
              header[1] = 126;
              header.writeUInt16BE(out.length, 2);
            } else {
              header = Buffer.alloc(10);
              header[0] = 0x81;
              header[1] = 127;
              header.writeBigUInt64BE(BigInt(out.length), 2);
            }
            socket.write(Buffer.concat([header, out]));
          }
        }
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

async function runCli(args, envExtra) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: buildIsolatedEnv(envExtra),
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout, raw: stdout.trim(), json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || "");
    const out = stdout.trim();
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout,
      raw: out,
      json: out ? JSON.parse(out) : null,
      stderr: String(err.stderr || ""),
    };
  }
}

function buildSampleQuotaForPlatform(platform, mode, nowSec) {
  const futureReset = nowSec + 3600;
  if (mode === "empty") return { status: "available", updatedAt: nowSec, data: {} };
  if (mode === "credit_only") {
    if (platform === "codex") return { status: "available", updatedAt: nowSec, data: { providerUsage: { balance: 25 } } };
    if (platform === "claude_manager") return { status: "available", updatedAt: nowSec, data: { extraUsage: { enabled: true, limitCents: 500, usedCents: 0 } } };
    if (platform === "windsurf") return { status: "available", updatedAt: nowSec, data: { flexCredits: { enabled: true, balance: 20 } } };
    if (platform === "cursor") return { status: "available", updatedAt: nowSec, data: { onDemand: { enabled: true, limit: 50, used: 0 } } };
    if (platform === "kiro" || platform.startsWith("qoder")) return { status: "available", updatedAt: nowSec, data: { bonus: 20 } };
    if (platform.startsWith("trae")) return { status: "available", updatedAt: nowSec, data: { payAsYouGoAmount: 20 } };
    if (platform === "minimaxcode") return { status: "available", updatedAt: nowSec, data: { giftedRemaining: 0, purchasedRemaining: 12 } };
    return { status: "available", updatedAt: nowSec, data: { credits: { enabled: true, balance: 20 } } };
  }
  const healthy = mode === "healthy";
  if (platform === "codex") {
    return {
      status: "available",
      updatedAt: nowSec,
      data: { hourly: { remainingPercent: healthy ? 80 : 0, resetAt: futureReset }, weekly: { remainingPercent: 90, resetAt: nowSec + 86400 } },
    };
  }
  if (platform === "antigravity" || platform === "antigravity_ide") {
    return {
      status: "available",
      updatedAt: nowSec,
      data: { models: [{ name: "gemini-5h", remainingPercent: healthy ? 70 : 0, resetAt: futureReset }] },
    };
  }
  if (platform === "claude_manager") {
    return {
      status: "available",
      updatedAt: nowSec,
      data: { fiveHour: { usedPercent: healthy ? 20 : 100, resetAt: futureReset }, sevenDay: { usedPercent: 10, resetAt: nowSec + 86400 } },
    };
  }
  if (platform === "windsurf") {
    return { status: "available", updatedAt: nowSec, data: { plan: { dailyRemainingPercent: healthy ? 60 : 0, dailyResetAt: futureReset } } };
  }
  if (platform === "github-copilot") {
    return { status: "available", updatedAt: nowSec, data: { windows: { chat: { remainingPercent: healthy ? 75 : 0 } }, resetDate: futureReset } };
  }
  if (platform === "cursor") {
    return { status: "available", updatedAt: nowSec, data: { plan: { usedPercent: healthy ? 30 : 100, resetDate: futureReset } } };
  }
  if (platform === "kiro" || platform.startsWith("qoder")) {
    return { status: "available", updatedAt: nowSec, data: { credits: { total: 100, remaining: healthy ? 50 : 0 }, resetAt: futureReset } };
  }
  if (platform === "zcode") {
    return { status: "available", updatedAt: nowSec, data: { total: 100, remaining: healthy ? 50 : 0, resetAt: futureReset } };
  }
  if (platform === "zed") {
    return { status: "available", updatedAt: nowSec, data: { tokenSpend: { limitCents: 1000, remainingCents: healthy ? 500 : 0 }, billingPeriodEndAt: futureReset } };
  }
  if (platform.startsWith("trae")) {
    return { status: "available", updatedAt: nowSec, data: { basic: { total: 100, used: healthy ? 20 : 100 }, planResetAt: futureReset } };
  }
  if (platform.startsWith("codebuddy") || platform.startsWith("workbuddy")) {
    return { status: "available", updatedAt: nowSec, data: { packages: [{ name: "base", total: 100, remaining: healthy ? 50 : 0, resetDate: futureReset }] } };
  }
  if (platform === "minimaxcode") {
    return { status: "available", updatedAt: nowSec, data: { giftedRemaining: healthy ? 50 : 0 } };
  }
  // grok & future generic platforms
  return { status: "available", updatedAt: nowSec, data: { remainingPercent: healthy ? 80 : 0, resetAt: futureReset } };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-switcher-test-"));
const fakeHome = path.join(tmpDir, "home");
const codexHome = path.join(fakeHome, ".codex");
const cockpitHome = path.join(fakeHome, ".cockpit_tools");
const claudeProjectsDir = path.join(fakeHome, ".claude", "projects");
const nestedSessionsDir = path.join(codexHome, "sessions", ...FIXTURE_DATE_PARTS);
fs.mkdirSync(nestedSessionsDir, { recursive: true });
fs.mkdirSync(cockpitHome, { recursive: true });
fs.mkdirSync(claudeProjectsDir, { recursive: true });

let scenario = {};
let commandTrace = [];
const { server, port } = await createMockCockpitServer((cmd) => {
  commandTrace.push(`${cmd.operation}:${cmd.accountId || cmd.platform || ""}`);
  if (typeof scenario.onCommand === "function") scenario.onCommand(cmd);
  if (cmd.operation === "platforms") return scenario.platforms || [...PLATFORMS, "future_ai"];
  if (cmd.operation === "list") return scenario.accounts || [];
  if (cmd.operation === "quota") {
    const q = scenario.quotas[cmd.accountId];
    if (q instanceof Error) throw q;
    return { quota: q };
  }
  if (cmd.operation === "switch") {
    if (scenario.switchError instanceof Error) throw scenario.switchError;
    if (scenario.switchReceipt !== undefined) return scenario.switchReceipt;
    return { effect: "client_credentials_applied", accountId: cmd.accountId };
  }
  return {};
});

fs.writeFileSync(
  path.join(cockpitHome, "server.json"),
  JSON.stringify({ ws_port: port, version: "1.6.0", pid: process.pid, auth_token: "test-tok", automation_version: 1 }),
);

const envBase = {
  HOME: fakeHome,
  USERPROFILE: fakeHome,
  APPDATA: path.join(fakeHome, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(fakeHome, "AppData", "Local"),
  XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
  XDG_DATA_HOME: path.join(fakeHome, ".local", "share"),
  COCKPIT_TOOLS_HOME: cockpitHome,
  COCKPIT_SERVER_JSON: path.join(cockpitHome, "server.json"),
  CODEX_HOME: codexHome,
  CODEX_MCP_LOG_DIR: "",
  COCKPIT_DESKTOP_EXE: "",
  ANTIGRAVITY_LS_ADDRESS: "",
  ANTIGRAVITY_CSRF_TOKEN: "",
};

const now = Math.floor(Date.now() / 1000);
const denyDirsToRestore = [];

try {
  // Test 01: Exhausted included quota with Credits armed switches in 1 step; dry-run uses onSuccessfulSwitch; healthy target clean
  clearLocalCodexAuth(codexHome);
  scenario = {
    accounts: [
      { id: "codex_cur", email: "a@example.com", name: "CurTeam", plan: "team", current: true },
      { id: "codex_next", email: "b@example.com", name: "NextTeam", plan: "team", current: false },
    ],
    quotas: {
      codex_cur: {
        status: "available",
        updatedAt: now,
        data: {
          ordinaryUsageAllowed: true,
          hourly: { remainingPercent: 0, resetAt: now + 3600 },
          weekly: { remainingPercent: 80, resetAt: now + 86400 },
          credits: { hasCredits: true, unlimited: false, balance: "50.00" },
        },
      },
      codex_next: {
        status: "available",
        updatedAt: now,
        data: {
          hourly: { remainingPercent: 100, resetAt: now + 7200 },
          weekly: { remainingPercent: 90, resetAt: now + 86400 },
          resetCreditsAvailable: 1,
          resetCreditsNextExpiresAt: now + 43200,
        },
      },
    },
  };
  let r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_cur", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.fromAccount.usable, false);
  assert.equal(r.json.fromAccount.extraCredits.burnRiskActive, true);
  assert.equal(r.json.wouldSwitchTo.id, "codex_next");
  assert.equal("requiresUserConfirmation" in r.json.wouldSwitchTo.extraCredits, false);
  assert.equal(r.json.postSwitchSyncHint, undefined);
  assert.match(r.json.onSuccessfulSwitch, /After executing --allow-switch/i);

  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_cur", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.targetAccount.id, "codex_next");
  assert.match(r.json.postSwitchSyncHint, /resume/i);
  console.log("PASS Test 01: Exhausted included quota with Credits armed switches in 1 step and keeps healthy targets clean");

  // Test 02: External switch onto credit-only account auto-routes to healthy candidate
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "api", current: true },
      { id: "codex_c", email: "c@example.com", name: "C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 50, resetAt: now + 86400 } } },
      codex_b: { status: "available", updatedAt: now, data: { providerUsage: { balance: 100 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 }, weekly: { remainingPercent: 100, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.externalSwitchLandedOnUnusable, true);
  assert.equal(r.json.wouldSwitchTo.id, "codex_c");
  console.log("PASS Test 02: External switch onto credit-only account auto-routes to healthy candidate");

  // Test 03: --current-exhausted excludes exhausted source from candidates and explicit --to
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 }, weekly: { remainingPercent: 100, resetAt: now + 86400 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 10, resetAt: now + 3600 }, weekly: { remainingPercent: 10, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--strategy", "most-remaining", "--current-exhausted", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.wouldSwitchTo.id, "codex_b");
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--to", "codex_a", "--current-exhausted", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  console.log("PASS Test 03: --current-exhausted excludes exhausted source from candidates and --to");

  // Test 04: Dynamic future platform with credit-only payload never synthesized as usable
  scenario = {
    platforms: [...PLATFORMS, "future_ai"],
    accounts: [{ id: "future_1", email: "f@example.com", name: "F", plan: "pro", current: true }],
    quotas: { future_1: { status: "available", updatedAt: now, data: { credits: 123 } } },
  };
  r = await runCli(["status", "--platform", "future_ai"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.accounts[0].usable, false);
  assert.equal(r.json.accounts[0].creditOnly, true);
  console.log("PASS Test 04: Dynamic credit-only platform never synthesized as usable");

  // Test 05: Gate 1 isolates backup failures and reports unknown risk when Cockpit omits Credits
  const rolloutPath = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-11111111-2222-3333-4444-555555555555.jsonl`);
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  scenario = {
    accounts: [
      { id: "codex_burn", email: "burn@example.com", name: "BurnTeam", plan: "team", current: true },
      { id: "codex_broken", email: "broken@example.com", name: "Broken", plan: "team", current: false },
    ],
    quotas: {
      codex_burn: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 60, resetAt: now + 86400 }, credits: { hasCredits: true, balance: "20" } } },
      codex_broken: new Error("Simulated backup timeout"),
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditBurnWarning, true);
  assert.equal(r.json.creditRiskStatus, "armed");

  scenario.quotas.codex_burn = { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 60, resetAt: now + 86400 } } };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  fs.unlinkSync(rolloutPath);
  console.log("PASS Test 05: Gate 1 isolates backup failures and reports unknown risk when Credits omitted");

  // Test 06: Excluded healthy account returns no_eligible_candidates with zero false Credit confirmation
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 50, resetAt: now + 86400 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 20, resetAt: now + 3600 }, weekly: { remainingPercent: 50, resetAt: now + 86400 }, resetCreditsAvailable: 1 } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--exclude-account", "codex_b", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "no_eligible_candidates");
  assert.equal(r.json.creditConfirmationRequired, false);
  console.log("PASS Test 06: Excluded healthy account returns no_eligible_candidates without false Credit confirmation");

  // Test 07: Independent credit pools detected and depleted overage budget never triggers burn risk
  scenario = {
    accounts: [{ id: "ag1", email: "ag@example.com", name: "AG", plan: "pro", current: true }],
    quotas: { ag1: { status: "available", updatedAt: now, data: { credits: [], aiCredits: 30, models: [{ name: "gemini-5h", percentage: 0, reset_time: new Date((now + 3600) * 1000).toISOString() }] } } },
  };
  r = await runCli(["status", "--platform", "antigravity"], envBase);
  assert.equal(r.json.accounts[0].extraCredits.autoFallbackRisk, true);

  scenario = {
    accounts: [{ id: "cl_dep", email: "c@example.com", name: "C", plan: "max", current: true }],
    quotas: { cl_dep: { status: "available", updatedAt: now, data: { fiveHour: { usedPercent: 100, resetAt: now + 3600 }, sevenDay: { usedPercent: 20, resetAt: now + 86400 }, extraUsage: { enabled: true, limitCents: 200, usedCents: 200, remaining: 0 } } } },
  };
  r = await runCli(["status", "--platform", "claude_manager"], envBase);
  assert.equal(r.json.accounts[0].extraCredits.autoFallbackRisk, false);
  assert.equal(r.json.accounts[0].extraCredits.actionable, false);
  assert.equal(r.json.accounts[0].extraCredits.priorOverageRecorded, true);
  console.log("PASS Test 07: Independent credit pools and depleted overage budget classified accurately");

  // Test 08: Copilot unparsed windows.chat does not shadow limited.chat:0; MiniMaxCode purchased-only is creditOnly
  scenario = {
    accounts: [{ id: "cp1", email: "cp@example.com", name: "CP", plan: "pro", current: true }],
    quotas: { cp1: { status: "available", updatedAt: now, data: { windows: { completions: { remainingPercent: 80 }, chat: { hasQuota: true } }, limited: { chat: 0 } } } },
  };
  r = await runCli(["status", "--platform", "github-copilot"], envBase);
  assert.equal(r.json.accounts[0].usable, false);

  scenario = {
    accounts: [{ id: "mm1", email: "m@example.com", name: "MM", plan: "std", current: true }],
    quotas: { mm1: { status: "available", updatedAt: now, data: { giftedRemaining: 0, purchasedRemaining: 9 } } },
  };
  r = await runCli(["status", "--platform", "minimaxcode"], envBase);
  assert.equal(r.json.accounts[0].usable, false);
  assert.equal(r.json.accounts[0].creditOnly, true);
  console.log("PASS Test 08: Copilot limited fallback and MiniMaxCode creditOnly classification verified");

  // Test 09: --max-chars minimum bound (>=512), Stage 3 preservation, and unrelated account fault isolation
  r = await runCli(["status", "--platform", "codex", "--max-chars", "150"], envBase);
  assert.equal(r.code, 1);
  r = await runCli(["status", "--platform", "codex", "--max-chars", "500"], envBase);
  assert.equal(r.code, 1);

  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_bad", email: "bad@example.com", name: "Bad", plan: "team", current: false },
      { id: "codex_ok", email: "ok@example.com", name: "OK", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 80, resetAt: now + 86400 } } },
      codex_bad: new Error("Bearer sk-syntheticSecret1234567890 upstream error"),
      codex_ok: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 }, weekly: { remainingPercent: 100, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--max-chars", "512", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.ok(r.stdout.length <= 512);
  assert.ok(r.json.postSwitchSyncHint);
  assert.match(r.json.howToRetrieveFull, /Do NOT re-run switch/i);
  console.log("PASS Test 09: --max-chars minimum bound, Stage 3 preservation, and fault isolation verified");

  // Test 10: Missing option value followed by flag cleanly rejected
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "--current-exhausted", "--dry-run"], envBase);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Missing value for --from-account-id/i);
  console.log("PASS Test 10: Missing option value followed by another flag rejected");

  // Test 11: Same email/plan workspace UUID change with unchanged Cockpit index -> external_identity_mismatch
  writeLocalCodexAuth(codexHome, {
    email: "multi@example.com",
    planType: "team",
    userId: "user-same-1",
    workspaceAccountId: "ws-bbbb-2222",
  });
  scenario = {
    accounts: [
      { id: "codex_wa", email: "multi@example.com", name: "TeamA", plan: "team", current: true },
      { id: "codex_wb", email: "multi@example.com", name: "TeamB", plan: "team", current: false },
    ],
    quotas: {
      codex_wa: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 }, weekly: { remainingPercent: 90, resetAt: now + 86400 } } },
      codex_wb: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 50, resetAt: now + 86400 }, credits: { hasCredits: true, balance: "10" } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_wa", "--from-workspace-id", "ws-aaaa-1111", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "ws-aaaa-1111", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");

  // Unchanged Cockpit index (healthy codex_wa) while local client is on exhausted codex_wb, omitting --from-workspace-id:
  // Without UUID mapping -> external_identity_mismatch (exit 1, NEVER current_account_still_usable!)
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_wa", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");

  // With positive UUID mapping only on codex_wb -> detects client is actually on exhausted codex_wb and switches to healthy codex_wa (NEVER current_account_still_usable!)
  scenario.accounts[1].workspaceAccountId = "ws-bbbb-2222";
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_wa", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.targetAccount.id, "codex_wa");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 11: Detect workspace changes and ambiguity with matching email/plan even when Cockpit index unchanged");

  // Test 12: External switch onto credit-only B with --current-exhausted on stale-cached A auto-selects C
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "api", current: true },
      { id: "codex_c", email: "c@example.com", name: "C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 }, weekly: { remainingPercent: 90, resetAt: now + 86400 }, credits: { hasCredits: true, balance: "50" } } },
      codex_b: { status: "available", updatedAt: now, data: { providerUsage: { balance: 100 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 30, resetAt: now + 3600 }, weekly: { remainingPercent: 30, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-email", "a@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.externalSwitchLandedOnUnusable, true);
  assert.equal(r.json.targetAccount.id, "codex_c");
  assert.ok(commandTrace.includes("switch:codex_c") && !commandTrace.includes("switch:codex_a"));

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--to", "codex_a", "--current-exhausted", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 2);
  console.log("PASS Test 12: External switch combined with --current-exhausted selects healthy C and never re-selects A");

  // Test 13: Mixed exhausted + unverified -> quota_status_unverified; empty pool -> no_accounts_configured
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 40, resetAt: now + 86400 }, resetCreditsAvailable: 1 } },
      codex_b: new Error("Request timed out"),
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");
  assert.equal(r.json.creditConfirmationRequired, false);

  scenario.quotas.codex_b = { status: "available", updatedAt: now, data: {} };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");
  assert.equal(r.json.creditConfirmationRequired, false);

  scenario = { accounts: [], quotas: {} };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "no_accounts_configured");
  assert.equal(r.json.creditConfirmationRequired, false);
  console.log("PASS Test 13: Mixed unverified accounts return quota_status_unverified; empty pool returns no_accounts_configured");

  // Test 14: Empty, false, pending switch receipts and dispatch errors -> switch_receipt_unconfirmed
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 80, resetAt: now + 86400 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 }, weekly: { remainingPercent: 100, resetAt: now + 86400 } } },
    },
  };
  for (const badReceipt of [{}, false, { effect: "pending" }]) {
    scenario.switchReceipt = badReceipt;
    r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 1);
    assert.equal(r.json.switched, false);
    assert.equal(r.json.reason, "switch_receipt_unconfirmed");
    assert.equal(r.json.postSwitchSyncHint, undefined);
  }
  scenario.switchReceipt = undefined;
  scenario.switchError = new Error("WS timeout after dispatch");
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  scenario.switchError = undefined;
  console.log("PASS Test 14: Empty, negative, pending receipts and dispatch errors return switch_receipt_unconfirmed");

  // Test 15: Explicit --to enforces identity check; --force-current restricted to verified actionable Credit targets
  writeLocalCodexAuth(codexHome, {
    email: "ghost@example.com",
    planType: "team",
    userId: "user-ghost",
    workspaceAccountId: "ws-ghost",
  });
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_b", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  clearLocalCodexAuth(codexHome);

  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_unavail", email: "u@example.com", name: "U", plan: "team", current: false },
      { id: "codex_zero", email: "z@example.com", name: "Z", plan: "team", current: false },
      { id: "codex_cred", email: "cr@example.com", name: "CR", plan: "api", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_unavail: { status: "unavailable", updatedAt: now, data: null },
      codex_zero: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_cred: { status: "available", updatedAt: now, data: { providerUsage: { balance: 25 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_unavail", "--force-current", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_zero", "--force-current", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_cred", "--force-current", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.wouldSwitchTo.id, "codex_cred");
  console.log("PASS Test 15: Explicit --to enforces identity verification and --force-current limits targets");

  // Test 16: Gate 1 failed/external mismatch returns unknown; pre-write second drain runs Credit risk classification
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  scenario = {
    accounts: [{ id: "codex_f", email: "f@example.com", name: "F", plan: "team", current: true }],
    quotas: { codex_f: { status: "failed", updatedAt: now, data: null } },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");

  writeLocalCodexAuth(codexHome, {
    email: "different@example.com",
    planType: "team",
    userId: "u2",
    workspaceAccountId: "ws2",
  });
  scenario.quotas.codex_f = { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: true, balance: "50" } } };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditBurnWarning, undefined);
  clearLocalCodexAuth(codexHome);
  fs.unlinkSync(rolloutPath);

  let injectedMidRefresh = false;
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: true, balance: "40" } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
    onCommand: (cmd) => {
      if (cmd.operation === "quota" && cmd.accountId === "codex_b" && !injectedMidRefresh) {
        injectedMidRefresh = true;
        fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
      }
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, "sibling_sessions_still_running");
  assert.equal(r.json.creditBurnWarning, true);
  assert.equal(r.json.creditRiskStatus, "armed");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  fs.unlinkSync(rolloutPath);
  console.log("PASS Test 16: Gate 1 and pre-write second drain share tri-state Credit risk classification");

  // Test 17: Unreadable session directories and non-directory MCP log path fail closed (root/CI safe)
  const fakeMcpFile = path.join(tmpDir, "not_a_dir.txt");
  fs.writeFileSync(fakeMcpFile, "synthetic");
  r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", fakeMcpFile], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);
  assert.ok(r.json.probeErrors.length > 0);

  // Deterministic cross-OS ENOTDIR on sessions root (works even as root in containers)
  const enotdirCodexHome = path.join(tmpDir, "codex_enotdir");
  fs.mkdirSync(enotdirCodexHome, { recursive: true });
  fs.writeFileSync(path.join(enotdirCodexHome, "sessions"), "not-a-directory");
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"],
    { ...envBase, CODEX_HOME: enotdirCodexHome },
  );
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, "drain_probe_failed");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  // Optional OS permission deny sub-check (auto-skips cleanly if running as root/elevated where ACL/chmod cannot deny read)
  const lockedSubdir = path.join(codexHome, "sessions", FIXTURE_DATE_PARTS[0], "locked_sub");
  fs.mkdirSync(lockedSubdir, { recursive: true });
  let aclDeniedRead = false;
  try {
    if (process.platform === "win32") {
      execFileSync("icacls", [lockedSubdir, "/deny", `${os.userInfo().username}:(OI)(CI)(R,RD)`], { stdio: "ignore" });
    } else {
      fs.chmodSync(lockedSubdir, 0o000);
    }
    denyDirsToRestore.push(lockedSubdir);
    try {
      fs.readdirSync(lockedSubdir);
    } catch {
      aclDeniedRead = true;
    }
  } catch {
    aclDeniedRead = false;
  }
  if (aclDeniedRead) {
    commandTrace = [];
    r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 3);
    assert.equal(r.json.reason, "drain_probe_failed");
    assert.ok(r.json.drainCheck.probeErrors.length > 0);
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  }
  if (denyDirsToRestore.includes(lockedSubdir)) {
    if (process.platform === "win32") {
      execFileSync("icacls", [lockedSubdir, "/remove:d", os.userInfo().username], { stdio: "ignore" });
    } else {
      fs.chmodSync(lockedSubdir, 0o755);
    }
    denyDirsToRestore.pop();
  }
  fs.rmSync(lockedSubdir, { recursive: true, force: true });
  console.log(`PASS Test 17: Unreadable session directories fail closed (OS ACL check ${aclDeniedRead ? "verified" : "skipped under elevated privileges"})`);

  // Test 18: Fresh summaries outrank stale summaries; useG1Credits:false disables autoFallback; balance:0 not actionable
  scenario = {
    accounts: [
      { id: "ag_cur", email: "cur@example.com", name: "Cur", plan: "pro", current: true },
      { id: "ag_stale", email: "stale@example.com", name: "Stale", plan: "pro", current: false },
      { id: "ag_fresh", email: "fresh@example.com", name: "Fresh", plan: "pro", current: false },
    ],
    quotas: {
      ag_cur: { status: "available", updatedAt: now, data: { useG1Credits: false, g1Credits: 100, models: [{ name: "gemini-5h", percentage: 0, reset_time: new Date((now + 3600) * 1000).toISOString() }] } },
      ag_stale: { status: "available", updatedAt: now, data: { summaryStale: true, models: [{ name: "gemini-5h", percentage: 100, reset_time: new Date((now + 1800) * 1000).toISOString() }] } },
      ag_fresh: { status: "available", updatedAt: now, data: { summaryStale: false, models: [{ name: "gemini-5h", percentage: 60, reset_time: new Date((now + 7200) * 1000).toISOString() }] } },
    },
  };
  r = await runCli(["status", "--platform", "antigravity", "--strategy", "nearest-deadline"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.usableCandidates[0].id, "ag_fresh");
  assert.equal(r.json.currentAccount.extraCredits.autoFallbackRisk, false);
  assert.equal(r.json.currentAccount.extraCredits.actionable, true);

  scenario = {
    accounts: [
      { id: "codex_cur", email: "cur@example.com", name: "Cur", plan: "team", current: true },
      { id: "codex_stale", email: "stale@example.com", name: "Stale", plan: "team", current: false },
      { id: "codex_fresh", email: "fresh@example.com", name: "Fresh", plan: "team", current: false },
    ],
    quotas: {
      codex_cur: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_stale: { status: "stale", updatedAt: now - 3600, data: { hourly: { remainingPercent: 100, resetAt: now + 1800 } } },
      codex_fresh: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 50, resetAt: now + 7200 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--strategy", "nearest-deadline", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.wouldSwitchTo.id, "codex_fresh");

  scenario = {
    accounts: [{ id: "codex_dep", email: "dep@example.com", name: "Dep", plan: "team", current: true }],
    quotas: { codex_dep: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { enabled: true, hasCredits: true, balance: 0 } } } },
  };
  r = await runCli(["status", "--platform", "codex"], envBase);
  assert.equal(r.json.accounts[0].extraCredits.actionable, false);
  assert.equal(r.json.accounts[0].extraCredits.autoFallbackRisk, false);
  console.log("PASS Test 18: Fresh-first ranking, useG1Credits:false, and zero-balance Credits verified");

  // Test 19: already_switched_externally under --dry-run keeps preview semantics under tight --max-chars
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: true },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--max-chars", "512", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.reason, "already_switched_externally");
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.postSwitchSyncHint, undefined);
  assert.ok(r.stdout.length <= 512);
  console.log("PASS Test 19: External-switch dry-run preserves preview semantics at 512 chars");

  // Test 20: Deeply nested receipts (>5 levels) omitted and JSON error secrets redacted
  const deepReceipt = {
    effect: "client_credentials_applied",
    accountId: "codex_b",
    l1: { l2: { l3: { l4: { l5: { l6: { hiddenSecret: "DEEP_SECRET_NEVER_LEAK_999" } } } } } },
  };
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
      { id: "codex_err", email: "e@example.com", name: "E", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
      codex_err: new Error('HTTP 401 {"client_secret":"JSON_SECRET_AAA","access_token":"TOK_BBB","apiKey":"KEY_CCC"}'),
    },
    switchReceipt: deepReceipt,
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.raw.includes("DEEP_SECRET_NEVER_LEAK_999"));
  assert.ok(r.raw.includes("[OMITTED_MAX_DEPTH]"));
  r = await runCli(["status", "--platform", "codex"], envBase);
  assert.ok(!r.raw.includes("JSON_SECRET_AAA") && !r.raw.includes("TOK_BBB") && !r.raw.includes("KEY_CCC"));
  scenario.switchReceipt = undefined;
  console.log("PASS Test 20: Deeply nested receipts truncated and JSON error secrets redacted");

  // Test 21: recoveryResetAtIncomplete preserved across full, accountsWithCreditsOnly, and bounded projection
  scenario = {
    accounts: [{ id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true }],
    quotas: {
      codex_a: {
        status: "available",
        updatedAt: now,
        data: {
          hourly: { remainingPercent: 0, resetAt: now + 3600 },
          weekly: { remainingPercent: 0 },
          resetCreditsAvailable: 1,
        },
      },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "no_usable_accounts");
  assert.equal(r.json.accounts[0].recoveryResetAtIncomplete, true);
  assert.equal(r.json.accountsWithCreditsOnly[0].recoveryResetAtIncomplete, true);

  r = await runCli(["switch", "--platform", "codex", "--max-chars", "1200", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.truncated, true);
  assert.equal(r.json.accountsWithCreditsOnly[0].recoveryResetAtIncomplete, true);
  console.log("PASS Test 21: recoveryResetAtIncomplete preserved across full and bounded projections");

  // Test 22: Reverse identity conflict applies effectiveExhaustedIds before Gate 2 external-switch decision
  writeLocalCodexAuth(codexHome, {
    email: "a@example.com",
    planType: "team",
    userId: "user-a",
    workspaceAccountId: "ws-a",
  });
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "api", current: true },
      { id: "codex_c", email: "c@example.com", name: "C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 }, weekly: { remainingPercent: 90, resetAt: now + 86400 }, credits: { hasCredits: true, balance: "50" } } },
      codex_b: { status: "available", updatedAt: now, data: { providerUsage: { balance: 100 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 30, resetAt: now + 3600 }, weekly: { remainingPercent: 30, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-a", "--from-email", "a@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.targetAccount.id, "codex_c");
  assert.ok(commandTrace.includes("switch:codex_c") && !commandTrace.includes("switch:codex_a"));

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-a", "--from-email", "a@example.com", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 22: Reverse identity conflict enforces effectiveExhaustedIds before Gate 2");

  // Test 23: Pre-write local identity disappearance, field loss, or sudden appearance all fail closed
  for (const mode of ["disappear", "lose_fields", "appear_from_null"]) {
    commandTrace = [];
    if (mode === "appear_from_null") {
      clearLocalCodexAuth(codexHome);
    } else {
      writeLocalCodexAuth(codexHome, {
        email: "a@example.com",
        planType: "team",
        userId: "user-a",
        workspaceAccountId: "ws-a",
      });
    }
    let mutated = false;
    scenario = {
      accounts: [
        { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
        { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
      ],
      quotas: {
        codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
        codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
      },
      onCommand: (cmd) => {
        if (cmd.operation === "quota" && cmd.accountId === "codex_b" && !mutated) {
          mutated = true;
          if (mode === "disappear") clearLocalCodexAuth(codexHome);
          else if (mode === "lose_fields") fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ tokens: {} }));
          else writeLocalCodexAuth(codexHome, { email: "new@example.com", planType: "team", userId: "u-new", workspaceAccountId: "ws-new" });
        }
      },
    };
    r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 1);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  }
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 23: Pre-write identity disappearance, field loss, and sudden appearance fail closed");

  // Test 24: Conflicting receipt accountId and unconfirmed non-Codex receipts rejected
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
    switchReceipt: { effect: "client_credentials_applied", accountId: "codex_a" },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  scenario = {
    accounts: [
      { id: "cl_a", email: "a@example.com", name: "A", plan: "max", current: true },
      { id: "cl_b", email: "b@example.com", name: "B", plan: "max", current: false },
    ],
    quotas: {
      cl_a: { status: "available", updatedAt: now, data: { fiveHour: { usedPercent: 100, resetAt: now + 3600 } } },
      cl_b: { status: "available", updatedAt: now, data: { fiveHour: { usedPercent: 10, resetAt: now + 3600 } } },
    },
    switchReceipt: { accountId: "cl_b" },
  };
  r = await runCli(["switch", "--platform", "claude_manager", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  scenario.switchReceipt = { effect: "queued", accountId: "cl_b" };
  r = await runCli(["switch", "--platform", "claude_manager", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  scenario.switchReceipt = undefined;
  console.log("PASS Test 24: Conflicting receipt accountId and unconfirmed non-Codex receipts rejected");

  // Test 25: quotaStatus:unknown blocked consistently; stale external switch emits staleQuotaNote + creditGuardNote
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_unk", email: "u@example.com", name: "U", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_unk: { status: "unknown", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");

  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: true },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "stale", updatedAt: now - 3600, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 }, credits: { hasCredits: true, balance: "30" } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.reason, "already_switched_externally");
  assert.ok(r.json.staleQuotaNote);
  assert.ok(r.json.creditGuardNote);
  assert.match(r.json.postSwitchSyncHint, /verify live client identity/i);
  console.log("PASS Test 25: quotaStatus:unknown unified and stale external switch carries live-verify and Credit notes");

  // Test 26: Antigravity useG1Credits:true with explicit balance:0 produces zero false burn risk or actionable Credits
  scenario = {
    accounts: [
      { id: "ag_cur", email: "cur@example.com", name: "Cur", plan: "pro", current: true },
      { id: "ag_zero", email: "z@example.com", name: "Zero", plan: "pro", current: false },
    ],
    quotas: {
      ag_cur: { status: "available", updatedAt: now, data: { models: [{ name: "gemini-5h", remainingPercent: 0 }], useG1Credits: true, g1Credits: { balance: 0, unlimited: false } } },
      ag_zero: { status: "available", updatedAt: now, data: { models: [{ name: "gemini-5h", remainingPercent: 0 }], useG1Credits: true, g1Credits: { balance: 0, unlimited: false } } },
    },
  };
  r = await runCli(["status", "--platform", "antigravity"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.currentAccount.extraCredits.autoFallbackRisk, false);
  assert.equal(r.json.currentAccount.extraCredits.actionable, false);
  assert.equal(r.json.currentAccount.extraCredits.burnRiskActive, false);
  console.log("PASS Test 26: Antigravity useG1Credits:true with balance:0 yields zero false burn risk");

  // Test 27: --max-chars 512 preserves complete executable hints across success, exit-4, and stale dry-run
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--max-chars", "512", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.length <= 512);
  assert.match(r.json.postSwitchSyncHint, /Reload Codex credentials.*resume/i);

  r = await runCli(
    ["switch", "--platform", "codex", "--launch-client", "--desktop-exe", path.join(tmpDir, "missing_desktop.exe"), "--max-chars", "512", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 4);
  assert.ok(r.stdout.length <= 512);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.reason, "switched_but_instance_restart_failed");
  assert.match(r.json.postSwitchSyncHint, /do NOT re-switch.*reload credentials.*resume/i);

  scenario.quotas.codex_b = { status: "stale", updatedAt: now - 3600, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } };
  r = await runCli(["switch", "--platform", "codex", "--max-chars", "512", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.length <= 512);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.summaryStale, true);
  assert.match(r.json.onSuccessfulSwitch, /verify live Codex quota first.*resume/i);
  console.log("PASS Test 27: --max-chars 512 preserves complete executable hints across success, exit-4, and stale dry-run");

  // Test 28: Local rollout quota errors containing synthetic secrets redacted across all subcommands
  const secretRolloutPath = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl`);
  fs.writeFileSync(
    secretRolloutPath,
    JSON.stringify({
      type: "event_msg",
      payload: {
        type: "error",
        message: 'usageLimitExceeded upstream {"access_token":"ROLLOUT_SECRET_999"} sk-rolloutSecretKey1234567890',
      },
    }) + "\n",
  );
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  for (const args of [
    ["drain-check", "--platform", "codex"],
    ["switch", "--platform", "codex", "--dry-run"],
    ["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"],
  ]) {
    r = await runCli(args, envBase);
    assert.equal(r.code, 0);
    assert.ok(!r.raw.includes("ROLLOUT_SECRET_999"));
    assert.ok(!r.raw.includes("sk-rolloutSecretKey1234567890"));
  }
  fs.unlinkSync(secretRolloutPath);
  console.log("PASS Test 28: Rollout error secrets redacted across drain-check, dry-run, and switch");

  // Test 29: Two same-identity workspaces (WA vs WB) diverge cleanly on reverse conflict vs verified switch
  commandTrace = [];
  writeLocalCodexAuth(codexHome, {
    email: "same@example.com",
    planType: "team",
    userId: "user-same-99",
    workspaceAccountId: "ws-wa",
  });
  scenario = {
    accounts: [
      { id: "codex_a", email: "same@example.com", name: "WS-A", plan: "team", current: false },
      { id: "codex_b", email: "same@example.com", name: "WS-B", plan: "team", current: true },
      { id: "codex_c", email: "c@example.com", name: "C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: true, balance: "50" } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 7200 }, weekly: { remainingPercent: 90, resetAt: now + 86400 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 1800 }, weekly: { remainingPercent: 80, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "same@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.notEqual(r.json.targetAccount.id, "codex_a");
  assert.ok(commandTrace.some((c) => c.startsWith("switch:") && c !== "switch:codex_a"));

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "same@example.com", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");

  writeLocalCodexAuth(codexHome, {
    email: "same@example.com",
    planType: "team",
    userId: "user-same-99",
    workspaceAccountId: "ws-wb",
  });
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "same@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "already_switched_externally");
  assert.equal(r.json.currentAccount.id, "codex_b");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 29: Two same-identity workspaces distinguish active WA from switched WB");

  // Test 30: Reverse identity conflict without --current-exhausted fails closed even when A is synced 0%
  commandTrace = [];
  writeLocalCodexAuth(codexHome, {
    email: "a@example.com",
    planType: "team",
    userId: "user-a",
    workspaceAccountId: "ws-a",
  });
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "api", current: true },
      { id: "codex_c", email: "c@example.com", name: "C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { providerUsage: { balance: 100 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-a", "--from-email", "a@example.com", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 30: Reverse conflict without --current-exhausted returns external_identity_mismatch");

  // Test 31: Early-return branches re-verify local identity after quota refresh
  for (const branch of ["already_switched_externally", "current_account_still_usable"]) {
    let flipped = false;
    if (branch === "already_switched_externally") {
      writeLocalCodexAuth(codexHome, { email: "b@example.com", planType: "team", userId: "u-b", workspaceAccountId: "ws-b" });
      scenario = {
        accounts: [
          { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: false },
          { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: true },
        ],
        quotas: {
          codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
          codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
        },
        onCommand: (cmd) => {
          if (cmd.operation === "quota" && cmd.accountId === "codex_b" && !flipped) {
            flipped = true;
            writeLocalCodexAuth(codexHome, { email: "a@example.com", planType: "team", userId: "u-a", workspaceAccountId: "ws-a" });
          }
        },
      };
    } else {
      writeLocalCodexAuth(codexHome, { email: "a@example.com", planType: "team", userId: "u-a", workspaceAccountId: "ws-a" });
      scenario = {
        accounts: [
          { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
          { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
        ],
        quotas: {
          codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
          codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
        },
        onCommand: (cmd) => {
          if (cmd.operation === "quota" && cmd.accountId === "codex_b" && !flipped) {
            flipped = true;
            writeLocalCodexAuth(codexHome, { email: "b@example.com", planType: "team", userId: "u-b", workspaceAccountId: "ws-b" });
          }
        },
      };
    }
    r = await runCli(["switch", "--platform", "codex", "--from-account-id", "codex_a", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 1);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.equal(r.json.postSwitchSyncHint, undefined);
  }
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 31: Early-return branches re-verify local identity after quota refresh");

  // Test 32: Conflicting multi-field switch receipts rejected; consistent multi-field receipt accepted
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  for (const conflictReceipt of [
    { effect: "client_credentials_applied", accountId: "codex_b", targetAccountId: "codex_a" },
    { effect: "client_credentials_applied", accountId: "", account_id: "codex_a" },
  ]) {
    scenario.switchReceipt = conflictReceipt;
    r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 1);
    assert.equal(r.json.reason, "switch_receipt_unconfirmed");
    assert.equal(r.json.postSwitchSyncHint, undefined);
  }
  scenario.switchReceipt = { effect: "client_credentials_applied", accountId: "codex_b", targetAccountId: "codex_b" };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  scenario.switchReceipt = undefined;
  console.log("PASS Test 32: Multi-field receipt conflicts rejected and consistent receipts accepted");

  // Test 33: summaryStale + exit 4 desktop restart failure + --max-chars 512 preserves full recovery order
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_b", email: "b@example.com", name: "B", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "stale", updatedAt: now - 3600, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--launch-client", "--desktop-exe", path.join(tmpDir, "missing_desktop.exe"), "--max-chars", "512", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 4);
  assert.ok(r.stdout.length <= 512);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.summaryStale, true);
  assert.match(r.json.postSwitchSyncHint, /do NOT re-switch.*Verify live quota first.*reload credentials.*resume/i);
  console.log("PASS Test 33: Stale target with exit-4 desktop failure preserves complete 512-char recovery order");

  // Test 34: Multi-token HTTP Authorization, Proxy-Authorization, Cookie (including braces), Set-Cookie, and CSRF header redaction
  const headerSamples = [
    { input: "Authorization: Basic SYNTHETIC_BASIC_CRED", forbidden: ["SYNTHETIC_BASIC_CRED"] },
    { input: "Proxy-Authorization: Digest username=u, response=SYNTHETIC_DIGEST_CRED", forbidden: ["SYNTHETIC_DIGEST_CRED"] },
    { input: "Cookie: first=SYNTHETIC_ONE; second=SYNTHETIC_TWO", forbidden: ["SYNTHETIC_ONE", "SYNTHETIC_TWO"] },
    { input: "Cookie: prefs={}; sid=SYNTHETIC_BRACE_SECRET", forbidden: ["SYNTHETIC_BRACE_SECRET"] },
    { input: "Set-Cookie: sid=SYNTHETIC_SID; HttpOnly; Path=/", forbidden: ["SYNTHETIC_SID"] },
    { input: "x-antigravity-csrf-token: SYNTHETIC_CSRF_999", forbidden: ["SYNTHETIC_CSRF_999"] },
  ];
  for (const sample of headerSamples) {
    const cleaned = redactSensitiveText(sample.input);
    for (const secret of sample.forbidden) {
      assert.ok(!cleaned.includes(secret), `Secret '${secret}' remained in '${cleaned}'`);
    }
  }
  console.log("PASS Test 34: Full HTTP Authorization, Cookie (with braces), Set-Cookie, and CSRF headers redacted");

  // Test 35: Antigravity CSRF drain probe rejects HTTP redirects to another local mock server with zero target hits
  let redirectHits = 0;
  let redirectTargetHits = 0;
  const targetSrv = http.createServer((_req, res) => {
    redirectTargetHits++;
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
  const targetPort = targetSrv.address().port;
  const redirectSrv = http.createServer((_req, res) => {
    redirectHits++;
    res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/unexpected-target` });
    res.end();
  });
  await new Promise((resolve) => redirectSrv.listen(0, "127.0.0.1", resolve));
  try {
    const redirPort = redirectSrv.address().port;
    r = await runCli(["drain-check", "--platform", "antigravity"], {
      ...envBase,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${redirPort}`,
      ANTIGRAVITY_CSRF_TOKEN: "synthetic-csrf-token",
    });
    assert.equal(r.code, 3);
    assert.equal(r.json.clearToSwitch, false);
    assert.ok(r.json.probeErrors.length > 0);
    assert.ok(redirectHits >= 1);
    assert.equal(redirectTargetHits, 0, "Redirect target server must receive zero requests");
  } finally {
    redirectSrv.close();
    targetSrv.close();
  }
  console.log("PASS Test 35: Antigravity CSRF drain probe blocks HTTP redirects with zero target hits");

  // Test 36: --public-safe masks emails, paths, IDs, rollout filenames, and CLI errors; Antigravity omits chat titles
  writeLocalCodexAuth(codexHome, {
    email: "alice.personal@example.com",
    planType: "team",
    userId: "user-personal-777",
    workspaceAccountId: "11111111-2222-3333-4444-555555555555",
  });
  scenario = {
    accounts: [{ id: "codex_personal_acct", email: "alice.personal@example.com", name: "AlicePersonalLabel", plan: "team", current: true }],
    quotas: { codex_personal_acct: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } } },
  };
  r = await runCli(["status", "--platform", "codex", "--public-safe"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.raw.includes("alice.personal@example.com"));
  assert.ok(!r.raw.includes("user-personal-777"));
  assert.ok(!r.raw.includes("codex_personal_acct"));
  assert.ok(!r.raw.includes("AlicePersonalLabel"));
  assert.ok(!r.raw.includes("11111111-2222-3333-4444-555555555555"));
  assert.ok(!r.raw.includes(fakeHome));
  clearLocalCodexAuth(codexHome);

  // Verify drain-check --public-safe masks rollout filename UUID and non-UUID session IDs, and failCli scrubs email/UUID
  const pubRollout = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-custom-nonuuid-session.jsonl`);
  fs.writeFileSync(pubRollout, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  r = await runCli(["drain-check", "--platform", "codex", "--public-safe"], envBase);
  assert.equal(r.code, 3);
  assert.ok(!r.raw.includes("custom-nonuuid-session"));
  assert.ok(!r.raw.includes("rollout-2099"));
  fs.unlinkSync(pubRollout);

  r = await runCli(["switch", "--platform", "codex", "--from-email", "alice.personal@example.com", "--public-safe"], envBase);
  assert.equal(r.code, 1);
  assert.ok(!r.stderr.includes("alice.personal@example.com"));

  // Verify failCli masks non-UUID --to account ID in --public-safe mode
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_secret_target_42", "--dry-run", "--public-safe"], envBase);
  assert.equal(r.code, 1);
  assert.ok(!r.stderr.includes("codex_secret_target_42"));

  // Verify --public-safe scrubs free-text detail account IDs AND all compatible receipt account fields
  scenario = {
    accounts: [
      { id: "codex_alpha_id", email: "a@example.com", name: "Alpha", plan: "team", current: false },
      { id: "codex_beta_id", email: "b@example.com", name: "Beta", plan: "team", current: true },
    ],
    quotas: {
      codex_alpha_id: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_beta_id: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
    },
  };
  writeLocalCodexAuth(codexHome, {
    email: "ghost@example.com",
    planType: "team",
    userId: "u-ghost",
    workspaceAccountId: "ws-ghost",
  });
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_alpha_id", "--dry-run", "--public-safe"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.ok(!r.raw.includes("codex_alpha_id"), "detail must not leak from-account-id under --public-safe");
  assert.ok(!r.raw.includes("codex_beta_id"), "detail must not leak current account ID under --public-safe");
  clearLocalCodexAuth(codexHome);

  // Compatible receipt fields (account_id, targetAccountId, switchedAccountId) all masked under --public-safe
  scenario = {
    accounts: [
      { id: "codex_src_id", email: "a@example.com", name: "Src", plan: "team", current: true },
      { id: "codex_dst_id", email: "b@example.com", name: "Dst", plan: "team", current: false },
    ],
    quotas: {
      codex_src_id: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_dst_id: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
    switchReceipt: {
      effect: "client_credentials_applied",
      accountId: "codex_dst_id",
      account_id: "codex_dst_id",
      targetAccountId: "codex_dst_id",
      target_account_id: "codex_dst_id",
      switchedAccountId: "codex_dst_id",
      switched_account_id: "codex_dst_id",
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch", "--public-safe"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.raw.includes("codex_dst_id"), "compatible receipt account ID fields must all be masked under --public-safe");
  assert.ok(!r.raw.includes("codex_src_id"));

  // Numeric identity/receipt ID fields (accepted by isValidSwitchReceipt via String coercion) must also be masked under --public-safe
  scenario = {
    accounts: [
      { id: "970013651", email: "a@example.com", name: "SrcNum", plan: "team", current: true },
      { id: "970013652", email: "b@example.com", name: "DstNum", plan: "team", current: false },
    ],
    quotas: {
      "970013651": { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      "970013652": { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
    switchReceipt: {
      effect: "client_credentials_applied",
      accountId: 970013652,
      account_id: 970013652,
      targetAccountId: 970013652,
      target_account_id: 970013652,
      switchedAccountId: 970013652,
      switched_account_id: 970013652,
      userId: 880012345,
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch", "--public-safe"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.raw.includes("970013652"), "numeric receipt account IDs must be masked under --public-safe");
  assert.ok(!r.raw.includes("970013651"), "numeric source account ID must be masked under --public-safe");
  assert.ok(!r.raw.includes("880012345"), "numeric userId in receipt must be masked under --public-safe");
  scenario.switchReceipt = undefined;

  // Verify Antigravity drain-check omits raw conversation summary title
  const agSrv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        trajectorySummaries: {
          "conv-1": { status: "CASCADE_RUN_STATUS_RUNNING", summary: "PRIVATE_CONVERSATION_TITLE_XYZ" },
        },
      }),
    );
  });
  await new Promise((resolve) => agSrv.listen(0, "127.0.0.1", resolve));
  try {
    r = await runCli(["drain-check", "--platform", "antigravity"], {
      ...envBase,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${agSrv.address().port}`,
      ANTIGRAVITY_CSRF_TOKEN: "synthetic-csrf-token",
    });
    assert.equal(r.code, 3);
    assert.equal(r.json.runningSessions.length, 1);
    assert.ok(!r.raw.includes("PRIVATE_CONVERSATION_TITLE_XYZ"));
  } finally {
    agSrv.close();
  }
  console.log("PASS Test 36: --public-safe masks PII/paths and Antigravity drain-check omits chat titles");

  // Test 37: Three same-identity workspaces (A=0%, Cockpit=B=90%, Client=C=0%) fail closed without positive UUID mapping
  writeLocalCodexAuth(codexHome, {
    email: "trio@example.com",
    planType: "team",
    userId: "user-trio-1",
    workspaceAccountId: "ws-wc",
  });
  scenario = {
    accounts: [
      { id: "codex_a", email: "trio@example.com", name: "WS-A", plan: "team", current: false },
      { id: "codex_b", email: "trio@example.com", name: "WS-B", plan: "team", current: true },
      { id: "codex_c", email: "trio@example.com", name: "WS-C", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 } } },
      codex_c: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "trio@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  // Even when omitting --from-workspace-id (e.g. README minimal command with only --from-account-id), 3 same-identity workspaces MUST fail closed!
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  // When Cockpit exposes explicit workspaceAccountId mapping, ws-wc resolves positively to exhausted C and switches to healthy B
  scenario.accounts[0].workspaceAccountId = "ws-wa";
  scenario.accounts[1].workspaceAccountId = "ws-wb";
  scenario.accounts[2].workspaceAccountId = "ws-wc";
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "trio@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.targetAccount.id, "codex_b");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 37: Three same-identity workspaces fail closed without UUID mapping and switch cleanly with mapping");

  // Test 38: Unprobed platform returns drain_unverified; CLI host ancestor & process probe errors fail closed; scan depth > 6 reported
  r = await runCli(["drain-check", "--platform", "cursor"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.probeSupported, false);
  assert.equal(r.json.drainState, "unverified");
  assert.equal(r.json.clearToSwitch, false);
  assert.equal(r.json.manualDrainCheckRecommended, true);

  scenario = {
    accounts: [
      { id: "cur_a", email: "a@example.com", name: "A", plan: "pro", current: true },
      { id: "cur_b", email: "b@example.com", name: "B", plan: "pro", current: false },
    ],
    quotas: {
      cur_a: { status: "available", updatedAt: now, data: { plan: { usedPercent: 100, resetDate: now + 3600 } } },
      cur_b: { status: "available", updatedAt: now, data: { plan: { usedPercent: 10, resetDate: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "cursor", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, "drain_unverified");

  // Programmatic host ancestor protection for CLI app-server + processProbeError propagation
  const cliAncestorSnap = snapshotPlatformDesktopInstances(
    cockpitHome,
    { platform: "codex", desktopExe: "" },
    {
      includeStorePackages: false,
      hostPlatform: "linux",
      probeOverride: () => ({
        ppidMap: new Map([[9999, 5000], [5000, 1]]),
        ancestorPids: new Set([process.pid, 5000]),
        processes: [{ pid: 5000, ppid: 1, name: "codex", exe: "/usr/local/bin/codex", cmd: "codex app-server" }],
        storePackage: null,
        probeError: null,
      }),
    },
  );
  assert.equal(cliAncestorSnap.callerHostProtected, true);
  assert.deepEqual(cliAncestorSnap.protectedHostPids, [5000]);

  const errProbeSnap = snapshotPlatformDesktopInstances(
    cockpitHome,
    { platform: "codex", desktopExe: "" },
    {
      includeStorePackages: false,
      probeOverride: () => ({
        ppidMap: new Map(),
        ancestorPids: new Set([process.pid]),
        processes: [],
        storePackage: null,
        probeError: "Simulated process enumeration failure",
      }),
    },
  );
  assert.equal(errProbeSnap.processProbeError, "Simulated process enumeration failure");

  // Missing Codex sessions directory must NOT report confirmed_clear
  const emptyCodexHome = path.join(tmpDir, "codex_no_sessions");
  fs.mkdirSync(emptyCodexHome, { recursive: true });
  r = await runCli(["drain-check", "--platform", "codex"], { ...envBase, CODEX_HOME: emptyCodexHome });
  assert.equal(r.code, 3);
  assert.equal(r.json.drainState, "unverified");
  assert.equal(r.json.clearToSwitch, false);

  // Directory depth > 6 inside sessions directory triggers incomplete drain error
  const deepDir = path.join(codexHome, "sessions", "d1", "d2", "d3", "d4", "d5", "d6", "d7");
  fs.mkdirSync(deepDir, { recursive: true });
  r = await runCli(["drain-check", "--platform", "codex"], envBase);
  assert.equal(r.code, 3);
  assert.ok(r.json.probeErrors.some((e) => /max depth/i.test(e)));
  fs.rmSync(path.join(codexHome, "sessions", "d1"), { recursive: true, force: true });
  console.log("PASS Test 38: Unprobed drain_unverified, CLI ancestor protection, probe errors, and max-depth limit verified");

  // Test 39: macOS .app bundle matching when --desktop-exe points to /Applications/Codex.app
  const macLaunchCfg = { spec: PLATFORM_DESKTOP_SPECS.codex, configuredAppPath: null };
  const macProc = {
    pid: 4242,
    ppid: 1,
    name: "Codex",
    exe: "/Applications/Codex.app/Contents/MacOS/Codex",
    cmd: "/Applications/Codex.app/Contents/MacOS/Codex",
  };
  assert.equal(
    isCliOrDaemonProcess("codex", macProc, macLaunchCfg, { desktopExe: "/Applications/Codex.app" }, "darwin"),
    false,
  );
  console.log("PASS Test 39: macOS .app bundle path matches inner Contents/MacOS executable");

  // Test 40: Full 23-platform matrix (healthy, exhausted, credit-only, empty) + Grok fail-closed + numeric string window parsing
  assert.equal(PLATFORMS.length, 23);
  for (const p of PLATFORMS) {
    const healthyEval = evaluatePlatformQuota(p, buildSampleQuotaForPlatform(p, "healthy", now), now);
    assert.equal(healthyEval.usable, true, `Platform ${p} healthy payload must be usable`);

    const exhaustedEval = evaluatePlatformQuota(p, buildSampleQuotaForPlatform(p, "exhausted", now), now);
    assert.equal(exhaustedEval.usable, false, `Platform ${p} exhausted payload must not be usable`);
    assert.equal(exhaustedEval.includedQuotaExhausted, true, `Platform ${p} exhausted payload must flag includedQuotaExhausted`);

    const creditOnlyEval = evaluatePlatformQuota(p, buildSampleQuotaForPlatform(p, "credit_only", now), now);
    assert.equal(creditOnlyEval.usable, false, `Platform ${p} credit-only payload must not be usable`);
    assert.equal(creditOnlyEval.creditOnly, true, `Platform ${p} credit-only payload must set creditOnly:true`);

    const emptyEval = evaluatePlatformQuota(p, buildSampleQuotaForPlatform(p, "empty", now), now);
    assert.equal(emptyEval.usable, false, `Platform ${p} empty payload must fail closed (never synthesize 100%)`);
  }
  // Verify numeric string "0" and malformed string windows fail closed
  const strZeroEval = evaluatePlatformQuota(
    "codex",
    { status: "available", updatedAt: now, data: { hourly: { remainingPercent: "0", resetAt: now + 3600 }, weekly: { remainingPercent: 60, resetAt: now + 86400 } } },
    now,
  );
  assert.equal(strZeroEval.usable, false);
  assert.equal(strZeroEval.includedQuotaExhausted, true);

  const malformedEval = evaluatePlatformQuota(
    "codex",
    { status: "available", updatedAt: now, data: { hourly: { remainingPercent: "not-a-number" }, weekly: { remainingPercent: 60 } } },
    now,
  );
  assert.equal(malformedEval.usable, false);

  // Malformed primary field must NOT be masked by a valid fallback field (Antigravity & MiniMaxCode)
  const agMalformedEval = evaluatePlatformQuota(
    "antigravity",
    { status: "available", updatedAt: now, data: { models: [{ name: "gemini-5h", remainingPercent: "invalid", percentage: 85 }] } },
    now,
  );
  assert.equal(agMalformedEval.usable, false);

  const mmMalformedEval = evaluatePlatformQuota(
    "minimaxcode",
    { status: "available", updatedAt: now, data: { giftedRemaining: "invalid", remaining: 50, purchasedRemaining: 10 } },
    now,
  );
  assert.equal(mmMalformedEval.usable, false);

  // Spot-check CLI status execution across representative previously untested built-in platforms (grok, zed, trae, kiro, cursor, windsurf)
  for (const p of ["grok", "zed", "trae", "kiro", "cursor", "windsurf"]) {
    scenario = {
      accounts: [{ id: `${p}_1`, email: "u@example.com", name: p, plan: "pro", current: true }],
      quotas: { [`${p}_1`]: buildSampleQuotaForPlatform(p, "empty", now) },
    };
    r = await runCli(["status", "--platform", p], envBase);
    assert.equal(r.code, 0);
    assert.equal(r.json.accounts[0].usable, false, `CLI status for ${p} empty payload must fail closed`);
  }
  console.log("PASS Test 40: All 23 built-in platforms matrix, Grok fail-closed, and string window parsing verified");

  console.log("\nAll 40 regression tests passed.");
} finally {
  for (const dir of denyDirsToRestore) {
    try {
      if (process.platform === "win32") {
        execFileSync("icacls", [dir, "/remove:d", os.userInfo().username], { stdio: "ignore" });
      } else {
        fs.chmodSync(dir, 0o755);
      }
    } catch {}
  }
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
