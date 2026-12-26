import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CockpitAutomationError,
  PLATFORMS,
  PLATFORM_DESKTOP_SPECS,
  buildCompactSyncHint,
  buildPlatformCommand,
  collectWindowsProbeExeNames,
  detectExternalSwitch,
  evaluatePlatformQuota,
  executeSwitchWithRecovery,
  extractPosixExecutableFromCmd,
  formatBoundedJson,
  isCliOrDaemonProcess,
  isCodexRenewal,
  isTargetPlatformHostAncestor,
  isValidSwitchReceipt,
  loadPlatformStatus,
  matchingProcessNames,
  observeSwitch,
  peekCurrentAccountRiskForGate1,
  readPlatformSwitchActivity,
  redactSensitiveText,
  resolveMacAppBundleRoot,
  sanitizePayloadForPublic,
  snapshotPlatformDesktopInstances,
  verifyNoWriteSince,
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

const transport = {};
function createMockCockpitServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    let occupied = 0;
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
      const rejectBusy = () => {
        transport.rejections++;
        socket.end(Buffer.from([0x88, 2, 0x03, 0xf5])); // 1013 Try Again Later
      };
      if (transport.singleSlot && occupied) {
        rejectBusy();
        return;
      }
      occupied++;
      socket.once("close", () => occupied--);
      let buf = Buffer.alloc(0);
      socket.on("data", async (chunk) => {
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
            if (transport.closeDelay) await delay(transport.closeDelay);
            socket.end();
            return;
          }
          if (opcode === 0x1) {
            const msg = JSON.parse(payload.toString("utf8"));
            if (transport.rejectRead?.(msg.payload.command)) {
              rejectBusy();
              return;
            }
            let respObj;
            try {
              const replyData = await handler(msg.payload.command);
              if (transport.rejectWrite && msg.payload.command.operation === "switch") {
                rejectBusy();
                return;
              }
              respObj = {
                type: "response.automation",
                payload: {
                  requestId: msg.payload.requestId,
                  status: "ok",
                  data: replyData,
                },
              };
            } catch (err) {
              const errPayload = {
                requestId: msg.payload.requestId,
                code: typeof err?.code === "string" && err.code ? err.code : "mock_error",
                message: err.message || String(err),
              };
              if (!Object.prototype.hasOwnProperty.call(err || {}, "rawStatus")) {
                errPayload.status = "error";
              } else if (err.rawStatus !== undefined) {
                errPayload.status = err.rawStatus;
              }
              respObj = {
                type: "response.automation",
                payload: errPayload,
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

// A Codex-hosted runner must first demonstrate that the real CLI blocks it.
// Only the isolated mock server's quota/switch fixtures need a separate desktop.
let codexDesktopFixture = [];
async function checkTestHost() {
  const instances = await runCli(["instances", "--platform", "codex", "--public-safe"], envBase);
  assert.equal(instances.code, 0, instances.stderr);
  assert.ok(!instances.json.processProbeError, instances.json.processProbeError);
  if (!instances.json.callerHostProtected) return;
  commandTrace = [];
  const blocked = await runCli(["switch", "--platform", "codex", "--ignore-running", "--dry-run"], envBase);
  assert.equal(blocked.code, 3);
  assert.equal(blocked.json.reason, "caller_host_session_active");
  assert.deepEqual(commandTrace, []);
  // Model an idle desktop only for the initial inventory. Leave settlement,
  // named process probes and the dynamic-platform ancestor test on the real OS.
  const idleDesktop = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const exec = childProcess.execFileSync;
    childProcess.execFileSync = (file, args, options) => {
      if (process.platform === "win32" && args.includes("-EncodedCommand")) {
        const body = Buffer.from(args.at(-1), "base64").toString("utf16le");
        if (body.includes("$ppids = @(Get-CimInstance Win32_Process")) {
          return 'COCKPIT_PROBE_JSON:{"ppids":[],"processes":[],"storePackage":null}';
        }
      }
      if (file === "ps" && ["pid=,ppid=,args=", "pid=,comm="].includes(args.at(-1))) return "";
      return exec(file, args, options);
    };
    syncBuiltinESMExports();
  `;
  codexDesktopFixture = ["--import", "data:text/javascript," + encodeURIComponent(idleDesktop)];
  console.log("Verified native Codex host rejection with zero requests. Using isolated desktop data for mock Codex switches.");
}

async function runCli(args, envExtra, nodeArgs = []) {
  if (codexDesktopFixture.length && args[0] === "switch" && args[args.indexOf("--platform") + 1] === "codex") {
    assert.equal(envExtra.COCKPIT_SERVER_JSON, path.join(cockpitHome, "server.json"));
    assert.equal(envExtra.COCKPIT_TOOLS_HOME, cockpitHome);
    assert.equal(JSON.parse(fs.readFileSync(envExtra.COCKPIT_SERVER_JSON, "utf8")).ws_port, port);
    nodeArgs = [...codexDesktopFixture, ...nodeArgs];
  }
  try {
    const { stdout } = await execFileAsync(process.execPath, [...nodeArgs, SCRIPT, ...args], {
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
    if (platform === "gemini_desktop") return { status: "available", updatedAt: nowSec, data: { overageCreditsRemaining: 12.5 } };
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
  if (platform === "gemini_desktop") {
    return {
      status: "available",
      updatedAt: nowSec,
      data: {
        fiveHour: { usedPercent: healthy ? 25 : 100, resetAt: futureReset },
        weekly: { usedPercent: 10, resetAt: nowSec + 86400 },
      },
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
  if (platform === "zcode" || platform === "t3code") {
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
const { server, port } = await createMockCockpitServer(async (cmd) => {
  commandTrace.push(`${cmd.operation}:${cmd.accountId || cmd.platform || ""}`);
  if (typeof scenario.onCommand === "function") await scenario.onCommand(cmd);
  if (cmd.operation === "platforms") return scenario.platforms || [...PLATFORMS, "future_ai"];
  if (cmd.operation === "list" && cmd.platform === "codebuddy_cn_cli") {
    const err = new Error("invalid platform for generic list");
    err.code = "invalid_platform";
    throw err;
  }
  if (cmd.operation === "quota" && cmd.platform === "codebuddy_cn_cli") {
    const err = new Error("invalid platform for generic quota");
    err.code = "invalid_platform";
    throw err;
  }
  if (cmd.operation === "switch" && cmd.platform === "codebuddy_cn_cli") {
    const err = new Error("invalid platform for generic switch");
    err.code = "invalid_platform";
    throw err;
  }
  if (cmd.operation === "list" || cmd.operation === "list_codebuddy_cn_cli") return scenario.accounts || [];
  if (cmd.operation === "quota" || cmd.operation === "codebuddy_cn_cli_quota") {
    const q = (cmd.refresh ? scenario.liveQuotas?.[cmd.accountId] : undefined) ?? scenario.quotas[cmd.accountId];
    if (q instanceof Error) throw q;
    if (q && typeof q === "object" && "quota" in q) return q;
    return { quota: q };
  }
  if (cmd.operation === "switch" || cmd.operation === "launch_codebuddy_cn_cli") {
    if (typeof scenario.onSwitch === "function") return await scenario.onSwitch(cmd);
    if (scenario.switchError instanceof Error) throw scenario.switchError;
    if (scenario.switchReceipt !== undefined) return scenario.switchReceipt;
    if (cmd.operation === "launch_codebuddy_cn_cli") {
      return { platform: "codebuddy_cn_cli", accountId: cmd.accountId, effect: "cli_launch_dispatched", warnings: [] };
    }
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

async function testCreditGuards() {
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
  assert.equal(r.code, 0, r.json?.reason);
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

  // Test 02: Preserve an external switch onto a credit-only account.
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
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_switch_detected");
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.currentAccount.creditOnly, true);
  assert.equal(r.json.wouldSwitchTo, undefined);
  console.log("PASS Test 02: External credit-only account stops automatic selection");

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
  assert.equal(r.json.creditRiskError, "cockpit_omits_client_credit_flags");
  assert.match(r.json.remediation, /wait non-blockingly.*rather than halting immediately/i);
  assert.match(r.json.remediation, /cannot be confirmed either, pause and report/i);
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

  // Positive UUID mapping identifies the exhausted client without writing back to the indexed account.
  scenario.accounts[1].workspaceAccountId = "ws-bbbb-2222";
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_wa", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_switch_detected");
  assert.equal(r.json.currentAccount.id, "codex_wb");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 11: Detect workspace changes and ambiguity with matching email/plan even when Cockpit index unchanged");

  // Test 12: Neither --current-exhausted nor --to overrides an external switch.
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
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_switch_detected");
  assert.equal(r.json.currentAccount.id, "codex_b");
  assert.equal(r.json.currentAccount.creditOnly, true);
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--to", "codex_a", "--current-exhausted", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_switch_detected");
  console.log("PASS Test 12: External switches take precedence over --current-exhausted and --to");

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
  assert.match(r.json.remediation, /otherwise pause and report/i);
  assert.doesNotMatch(r.json.remediation, /rather than halting immediately/i);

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
  assert.match(r.json.remediation, /otherwise pause and report/i);
  assert.doesNotMatch(r.json.remediation, /rather than halting immediately/i);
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

  // Test 22: Reverse identity conflict blocks even with --current-exhausted.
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
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-a", "--from-email", "a@example.com", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 22: Reverse identity conflict prevents overwriting external changes");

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
  assert.match(r.json.postSwitchSyncHint, /do NOT re-switch.*verify live identity and quota.*reload credentials.*resume/i);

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
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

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
    const onB = branch === "current_account_still_usable";
    assert.equal(r.code, onB ? 0 : 1);
    assert.equal(r.json.reason, onB ? "already_switched_externally" : "external_switch_detected");
    assert.equal(r.json.currentAccount.id, onB ? "codex_b" : "codex_a");
    assert.equal(r.json.switched, false);
    assert.ok(r.json.switchDetected.signals.includes("client_identity"));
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
  assert.match(r.json.postSwitchSyncHint, /do NOT re-switch.*verify live identity and quota.*reload credentials.*resume/i);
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
      { id: "100000001", email: "a@example.com", name: "SrcNum", plan: "team", current: true },
      { id: "100000002", email: "b@example.com", name: "DstNum", plan: "team", current: false },
    ],
    quotas: {
      "100000001": { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      "100000002": { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } },
    },
    switchReceipt: {
      effect: "client_credentials_applied",
      accountId: 100000002,
      account_id: 100000002,
      targetAccountId: 100000002,
      target_account_id: 100000002,
      switchedAccountId: 100000002,
      switched_account_id: 100000002,
      userId: 200000001,
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch", "--public-safe"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.raw.includes("100000002"), "numeric receipt account IDs must be masked under --public-safe");
  assert.ok(!r.raw.includes("100000001"), "numeric source account ID must be masked under --public-safe");
  assert.ok(!r.raw.includes("200000001"), "numeric userId in receipt must be masked under --public-safe");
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

  // Even when omitting --from-workspace-id, 3 same-identity workspaces MUST fail closed!
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  // A positive workspace mapping identifies the exhausted C without replacing it.
  scenario.accounts[0].workspaceAccountId = "ws-wa";
  scenario.accounts[1].workspaceAccountId = "ws-wb";
  scenario.accounts[2].workspaceAccountId = "ws-wc";
  const workspaceRefreshes = [];
  scenario.onCommand = (cmd) => {
    if (cmd.operation === "quota" && cmd.refresh) workspaceRefreshes.push(cmd.accountId);
  };
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "trio@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.equal(r.json.switched, false);
  assert.equal(r.json.reason, "external_switch_detected");
  assert.equal(r.json.currentAccount.id, "codex_c");
  assert.deepEqual(workspaceRefreshes.sort(), ["codex_a", "codex_b", "codex_c"]);
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 37: Three workspaces fail closed without mapping and report live quota with mapping");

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

  // Test 40: Full 25-platform matrix (healthy, exhausted, credit-only, empty) + Grok fail-closed + numeric string window parsing
  assert.equal(PLATFORMS.length, 25);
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
  console.log("PASS Test 40: All 25 built-in platforms matrix, Grok fail-closed, and string window parsing verified");
}

async function testCliTransport() {
  // Test 41: Node resolves the main module to its real path but keeps the linked argv entry.
  const linkedScripts = path.join(tmpDir, "linked scripts");
  fs.symlinkSync(path.dirname(SCRIPT), linkedScripts, process.platform === "win32" ? "junction" : "dir");
  try {
    const linkedScript = path.join(linkedScripts, path.basename(SCRIPT));
    const { stdout } = await execFileAsync(process.execPath, [linkedScript, "platforms"], {
      env: buildIsolatedEnv(envBase),
    });
    assert.ok(stdout.trim(), "CLI invoked through a directory link exited silently");
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.deepEqual(result.platforms, PLATFORMS);
  } finally {
    fs.unlinkSync(linkedScripts);
  }
  console.log("PASS Test 41: CLI returns JSON through a directory junction or symlink");

  // Test 42: Hold one failure until the pool has refilled to force out-of-order replies.
  const poolAccounts = Array.from({ length: 13 }, (_, i) => ({ id: `pool_${i}`, current: i === 0 }));
  const poolIds = poolAccounts.map((a) => a.id);
  const failedIds = ["pool_1", "pool_4"];
  const poolQuotas = Object.fromEntries(poolIds.map((id, i) => {
    if (failedIds.includes(id)) return [id, new Error(`${id} Bearer syntheticSecret12345`)];
    const quota = buildSampleQuotaForPlatform("codex", "healthy", now);
    quota.data.hourly.remainingPercent = i;
    return [id, quota];
  }));
  const requests = [];
  const completed = [];
  const firstSix = Promise.withResolvers();
  const refill = Promise.withResolvers();
  let inFlight = 0;
  let peak = 0;
  scenario = {
    accounts: poolAccounts,
    quotas: poolQuotas,
    async onCommand(cmd) {
      if (cmd.operation !== "quota") return;
      requests.push(cmd);
      inFlight++;
      peak = Math.max(peak, inFlight);
      if (requests.length === 6) firstSix.resolve();
      if (cmd.accountId === "pool_6") refill.resolve();
      await firstSix.promise;
      if (cmd.accountId === "pool_1") await refill.promise;
      await delay(20);
      completed.push(cmd.accountId);
      inFlight--;
    },
  };
  const poolArgs = ["status", "--platform", "codex", "--refresh", "--max-chars", "100000", "--timeout-ms", "3000"];
  const parallel = await runCli(poolArgs, envBase);
  assert.equal(parallel.code, 0);
  assert.equal(peak, 6);
  assert.deepEqual(completed.filter((id) => failedIds.includes(id)), ["pool_4", "pool_1"]);
  assert.ok(requests.every((cmd) => cmd.refresh === true));
  assert.deepEqual(requests.map((cmd) => cmd.accountId).sort(), [...poolIds].sort());
  assert.doesNotMatch(parallel.raw, /syntheticSecret/);
  assert.deepEqual(parallel.json.accounts.map((a) => a.id), poolIds);
  assert.deepEqual(parallel.json.quotaErrors, failedIds.map((accountId) => ({
    accountId, error: `mock_error: ${accountId} Bearer [REDACTED]`,
  })));
  for (const [index, row] of parallel.json.accounts.entries()) {
    const failed = failedIds.includes(row.id);
    assert.equal(row.quotaStatus, failed ? "failed" : "available");
    assert.equal(row.primaryRemainingPercent, failed ? null : index);
    assert.equal(row.usable, !failed && !row.current);
  }
  assert.equal(parallel.json.currentAccount.includedQuotaExhausted, true);
  console.log("PASS Test 42: Six concurrent quota requests preserve list and error order and isolate failures");

  // Test 43: A loopback service accepting only one connection must still return the full pool.
  const previousMax = server.maxConnections;
  server.maxConnections = 1;
  commandTrace = [];
  scenario = { accounts: poolAccounts, quotas: poolQuotas };
  try {
    const single = await runCli(poolArgs, envBase);
    assert.equal(single.code, 0);
    assert.deepEqual(single.json.accounts.map((a) => a.id), poolIds);
    assert.deepEqual(single.json.quotaErrors, parallel.json.quotaErrors);
    assert.deepEqual(single.json.accounts.map((a) => a.usable), parallel.json.accounts.map((a) => a.usable));
    assert.deepEqual(commandTrace.sort(), ["list:codex", ...poolIds.map((id) => `quota:${id}`)].sort());
  } finally {
    server.maxConnections = previousMax;
  }
  console.log("PASS Test 43: Quota refresh supports a single-connection server");
}

async function testSwitchRefresh() {
  // A CLI-only platform and an idle synthetic pool exercise the real switch path without a desktop.
  const now = Math.floor(Date.now() / 1000);
  const quota = (remainingPercent, resetAt = now + 3600) => ({
    status: "available", updatedAt: now, data: { remainingPercent, resetAt },
  });
  async function runSwitch(quotas, liveQuotas, args = []) {
    const ids = Object.keys(quotas);
    const commands = [];
    scenario = {
      accounts: ids.map((id) => ({ id, current: id === "current" })),
      quotas,
      liveQuotas,
      onCommand: (cmd) => commands.push(cmd),
    };
    const result = await runCli([
      "switch", "--platform", "grok", "--ignore-running", "--no-restart-instances",
      "--max-chars", "100000", ...args, ...(args.includes("--dry-run") ? [] : ["--allow-switch"]),
    ], envBase);
    const cached = commands.slice(1, 1 + ids.length);
    assert.equal(commands[0]?.operation, "list", result.json?.reason);
    assert.ok(cached.every((cmd) => cmd.operation === "quota" && cmd.refresh === false));
    assert.deepEqual(cached.map((cmd) => cmd.accountId).sort(), [...ids].sort());
    const live = commands.slice(1 + ids.length);
    if (result.json?.switched) {
      const write = live.pop();
      assert.equal(write.operation, "switch");
      assert.equal(write.accountId, result.json.targetAccount.id);
      assert.ok(live.some((cmd) => cmd.accountId === write.accountId), "target must have a live response");
    }
    assert.equal(live.pop()?.operation, "list", "recheck switch activity before deciding or writing");
    assert.ok(live.every((cmd) => cmd.operation === "quota" && cmd.refresh === true));
    const refreshed = live.map((cmd) => cmd.accountId).sort();
    assert.equal(new Set(refreshed).size, refreshed.length, "no duplicate live query");
    return { ...result, refreshed };
  }

  // Test 44: The top two cached candidates and the source suffice for a normal switch.
  const pool = { current: quota(0), low: quota(20), first: quota(98), second: quota(90), third: quota(80) };
  for (let i = 0; i < 8; i++) pool[`spent_${i}`] = quota(0);
  const most = ["--strategy", "most-remaining"];
  const previousMax = server.maxConnections;
  try {
    for (const limit of [previousMax, 1]) {
      server.maxConnections = limit;
      const fast = await runSwitch(pool, { first: quota(94) }, most);
      assert.equal(fast.code, 0);
      assert.equal(fast.json.switched, true);
      assert.equal(fast.json.targetAccount.id, "first");
      assert.equal(fast.json.targetAccount.primaryRemainingPercent, 94);
      assert.deepEqual(fast.refreshed, ["current", "first", "second"]);
    }
  } finally {
    server.maxConnections = previousMax;
  }
  console.log("PASS Test 44: Switch verifies only 3 of 13 accounts when the top candidate holds");

  // Test 45: Re-rank after every batch, including when both leaders fail or a live leader slips.
  const creditOnly = buildSampleQuotaForPlatform("grok", "credit_only", now);
  for (const first of [quota(0), quota(45), new Error("live query failed"), creditOnly]) {
    const fallback = await runSwitch(pool, { first, second: quota(0), third: quota(76) }, most);
    assert.equal(fallback.code, 0);
    assert.equal(fallback.json.targetAccount.id, "third");
    assert.ok(fallback.refreshed.includes("third"));
    assert.ok(!fallback.refreshed.includes("spent_0"));
  }
  console.log("PASS Test 45: Inflated, demoted and failed leaders yield to verified challengers");

  // Test 46: A reset, incomplete recovery evidence or a bad cache can hide a better account.
  const uncertain = {
    current: quota(0), due: quota(0, now - 1), missing: quota(0, null), broken: new Error("cache error"),
    stale: { ...quota(10), status: "stale" }, healthy: quota(95, now + 500), later: quota(0),
  };
  for (const strategy of ["nearest-deadline", "earliest-reset"]) {
    const reset = await runSwitch(uncertain, {
      due: quota(100, now + 100), missing: quota(0), broken: quota(0), stale: quota(0),
    }, ["--strategy", strategy, "--dry-run"]);
    assert.equal(reset.code, 0);
    assert.equal(reset.json.wouldSwitchTo.id, "due");
    assert.equal(reset.json.wouldSwitchTo.primaryRemainingPercent, 100);
    assert.deepEqual(reset.refreshed, ["broken", "current", "due", "missing", "stale"]);
  }
  console.log("PASS Test 46: Due resets, missing reset times, stale and failed caches are rechecked");

  // Test 47: Never report exhaustion from cached zeroes. Use live diagnostics in original order.
  const zeroes = { current: quota(0), a: quota(0), b: quota(0), c: quota(0) };
  const exhausted = await runSwitch(zeroes, { b: quota(0, now + 120) });
  assert.equal(exhausted.code, 2);
  assert.equal(exhausted.json.reason, "no_usable_accounts");
  assert.equal(exhausted.json.nextEarliestResetAt, now + 120);
  assert.deepEqual(exhausted.refreshed, Object.keys(zeroes).sort());
  const repaired = await runSwitch({ ...zeroes, a: new Error("cache unavailable") }, { a: quota(0) });
  assert.equal(repaired.json.reason, "no_usable_accounts");
  assert.equal(repaired.json.quotaErrors, undefined);
  assert.ok(repaired.json.accounts.every((row) => !row.quotaError));
  const recovered = await runSwitch(zeroes, { c: quota(60) });
  assert.equal(recovered.json.targetAccount.id, "c");
  const early = await runSwitch(zeroes, { a: quota(60) });
  assert.equal(early.json.targetAccount.id, "a");
  assert.ok(!early.refreshed.includes("c"));
  const unverified = await runSwitch(zeroes, { a: new Error("offline"), c: new Error("offline") });
  assert.equal(unverified.json.reason, "quota_status_unverified");
  assert.deepEqual(unverified.json.quotaErrors.map((e) => e.accountId), ["a", "c"]);
  const excluded = await runSwitch(zeroes, { b: quota(80) }, ["--exclude-account", "b"]);
  assert.equal(excluded.json.reason, "no_eligible_candidates");
  console.log("PASS Test 47: Full live fallback distinguishes exhaustion, recovery, errors and exclusions");

  // Test 48: Explicit targets and external switches must use live identity rows, never the cache.
  const explicit = await runSwitch(uncertain, { healthy: quota(0) }, ["--from-account-id", "later", "--to", "healthy"]);
  assert.equal(explicit.json.reason, "external_switch_detected");
  assert.deepEqual(explicit.refreshed, ["current", "healthy", "later"]);
  const invalid = await runSwitch(uncertain, { healthy: quota(0) }, ["--to", "healthy"]);
  assert.equal(invalid.json.reason, "explicit_target_unusable");
  assert.deepEqual(invalid.refreshed, ["current", "healthy"]);
  const external = await runSwitch(pool, { current: quota(70) }, ["--from-account-id", "spent_0"]);
  assert.equal(external.json.reason, "already_switched_externally");
  assert.deepEqual(external.refreshed, ["current", "spent_0"]);
  const restored = await runSwitch(pool, { current: quota(75) });
  assert.equal(restored.json.reason, "current_account_still_usable");
  assert.deepEqual(restored.refreshed, ["current"]);
  const forced = await runSwitch(pool, { current: quota(100), spent_0: quota(100) }, [
    ...most, "--from-account-id", "spent_0", "--current-exhausted",
  ]);
  assert.equal(forced.json.reason, "already_switched_externally");
  assert.deepEqual(forced.refreshed, ["current", "spent_0"]);
  const replaced = await runSwitch(pool, { current: creditOnly, spent_0: quota(100) }, [
    ...most, "--from-account-id", "spent_0", "--current-exhausted",
  ]);
  assert.equal(replaced.json.reason, "external_switch_detected");
  assert.equal(replaced.json.switched, false);
  assert.equal(replaced.json.currentAccount.creditOnly, true);
  console.log("PASS Test 48: Explicit and external decisions verify current, source and target only");
}

async function testSwitchGuards() {
  const quota = (remainingPercent, resetAt = Math.floor(Date.now() / 1000) + 3600) => ({
    status: "available", data: { remainingPercent, resetAt },
  });
  const run = (...args) => runCli([
    "switch", "--platform", "grok", "--ignore-running", "--no-restart-instances",
    "--allow-switch", "--timeout-ms", "5000", "--max-chars", "100000", ...args,
  ], envBase);
  const status = ["status", "--platform", "grok"];
  const lock = path.join(cockpitHome, ".cockpit_switch_grok.lock");
  const reset = () => {
    commandTrace = [];
    scenario = {
      accounts: [{ id: "a", current: true }, { id: "b" }, { id: "c" }],
      quotas: { a: quota(0), b: quota(90), c: quota(50) },
    };
  };
  const assertObserved = (result, reason, id) => {
    assert.equal(result.code, reason === "already_switched_externally" ? 0 : 1, result.stderr);
    assert.equal(result.json.reason, reason);
    assert.equal(result.json.switched, false);
    assert.equal(result.json.currentAccount.id, id);
    assert.ok(result.json.switchDetected.signals.length);
    assert.ok(result.json.desktopInstances);
    assert.ok(!commandTrace.some((cmd) => cmd.startsWith("switch:")));
    assert.ok(!fs.existsSync(lock));
  };

  // Test 49: Unique workspace/email source proof works without a Cockpit ID or current marker.
  for (const source of [["--from-workspace-id", "WS-A"], ["--from-email", "a@example.com"]]) {
    reset();
    scenario.accounts[0] = { id: "a", workspaceAccountId: "ws-a", email: "a@example.com" };
    scenario.quotas.a = quota(100);
    const args = [...source, "--current-exhausted", "--strategy", "most-remaining"];
    const automatic = await run(...args);
    assert.equal(automatic.json.targetAccount.id, "b");
    const explicit = await run(...args, "--to", "a");
    assert.equal(explicit.json.reason, "explicit_target_unusable");
    assert.equal(explicit.json.targetAccount.usable, false);
    scenario.quotas.a = buildSampleQuotaForPlatform("grok", "credit_only", now);
    const forced = await run(...args, "--to", "a", "--force-current");
    assert.equal(forced.json.reason, "explicit_target_unusable");
    assert.ok(!commandTrace.includes("switch:a"));
  }
  assert.equal(detectExternalSwitch({ fromEmail: "same@example.com" }, {
    rows: ["a", "b"].map((id) => ({ id, email: "same@example.com" })),
  }).fromRowId, null);
  for (const summaryStale of [true, false]) {
    const hint = buildCompactSyncHint({
      platform: "codex", reason: "switched_but_instance_restart_failed", targetAccount: { summaryStale },
    }, false);
    assert.match(hint, /do NOT re-switch.*verify live identity and quota.*resume/i);
  }
  console.log("PASS Test 49: Inferred sources excluded on both paths and compact exit-4 hints aligned");

  // Test 50: A server may retain the only slot for longer than 100 ms after each response.
  reset();
  const previousMax = server.maxConnections;
  try {
    transport.closeDelay = 230;
    server.maxConnections = 1;
    const slow = await runCli([...status, "--refresh"], envBase);
    assert.equal(slow.code, 0);
    assert.equal(slow.json.quotaErrors, undefined);
    assert.equal(slow.json.accounts.length, 3);
    assert.equal(slow.json.accounts[1].primaryRemainingPercent, 90);
  } finally {
    server.maxConnections = previousMax;
    delete transport.closeDelay;
  }
  console.log("PASS Test 50: Single-slot refresh tolerates a 230 ms close delay");

  // Test 51: Refuse after upgrade, retry reads, and never replay a dispatched switch.
  reset();
  try {
    let rejectFirstList = true;
    transport.rejections = 0;
    transport.singleSlot = true;
    transport.rejectRead = (cmd) => {
      if (cmd.operation !== "list" || !rejectFirstList) return false;
      rejectFirstList = false;
      return true;
    };
    scenario.onCommand = async (cmd) => { if (cmd.operation === "quota") await delay(35); };
    const busy = await runCli([...status, "--refresh"], envBase);
    assert.equal(busy.code, 0);
    assert.ok(transport.rejections >= 2);
    assert.equal(busy.json.quotaErrors, undefined);
    assert.equal(busy.json.accounts[1].primaryRemainingPercent, 90);
    transport.rejectWrite = true;
    const rejected = await run("--to", "b");
    assert.equal(rejected.json.reason, "switch_receipt_unconfirmed");
    assert.equal(commandTrace.filter((cmd) => cmd === "switch:b").length, 1);
    assert.ok(!fs.existsSync(lock));
  } finally {
    for (const key of Object.keys(transport)) delete transport[key];
  }
  console.log("PASS Test 51: 1013 reads recover and an unconfirmed write is never replayed");

  // Test 52: Cross a real second boundary during cache collection or the leading live batch.
  for (const phase of ["cache", "live"]) {
    reset();
    let resetAt;
    scenario.onCommand = async (cmd) => {
      if (cmd.operation === "list" && !resetAt) {
        resetAt = Math.floor(Date.now() / 1000) + 2;
        scenario.quotas.c = quota(0, resetAt);
      }
      if (cmd.accountId === "b" && cmd.refresh === (phase === "live")) {
        await delay(Math.max(0, resetAt * 1000 - Date.now() + 25));
      }
    };
    scenario.liveQuotas = { c: quota(100) };
    const due = await run("--strategy", "most-remaining");
    assert.equal(due.json.targetAccount.id, "c");
    assert.equal(commandTrace.filter((cmd) => cmd === "quota:c").length, 2);
  }
  console.log("PASS Test 52: Newly due zeroes are refreshed after the cache and before early selection");

  // Test 53: Read-start timestamps, second precision, List variants, and same-ID round trips.
  reset();
  const observed = Math.floor(Date.now() / 1000) - 10;
  const baseline = observed * 1000 + 600;
  const iso = new Date(baseline).toISOString();
  scenario.accounts[0].last_used = observed;
  const snapshot = await runCli(status, envBase);
  assert.ok(Date.parse(snapshot.json.observedAtIso));
  assert.equal(Date.parse(snapshot.json.latestSwitchAtIso), observed * 1000);
  const sameSecond = await run("--observed-at", iso);
  assert.equal(sameSecond.json.switched, true);
  reset();
  scenario.accounts[0].last_used = observed + 1;
  const compact = await runCli([...status, "--max-chars", "512"], envBase);
  assert.ok(compact.stdout.length <= 512);
  assert.ok(Date.parse(compact.json.observedAtIso));
  assert.equal(Date.parse(compact.json.latestSwitchAtIso), (observed + 1) * 1000);
  const preview = await runCli([
    "switch", "--platform", "grok", "--ignore-running", "--observed-at", iso,
    "--dry-run", "--max-chars", "512", "--public-safe",
  ], envBase);
  assert.equal(preview.json.reason, "external_switch_detected");
  assert.ok(preview.stdout.length <= 512);
  assert.ok(preview.json.switchDetected.signals.includes("list.last_used"));
  for (const [field, stamp, arg] of [
    ["last_used", observed + 1, String(observed)],
    ["lastUsed", baseline + 1, String(baseline)],
    ["switchedAt", new Date(baseline + 10).toISOString(), iso],
  ]) {
    reset();
    scenario.accounts[1][field] = stamp;
    scenario.liveQuotas = { a: quota(0) };
    scenario.quotas.a = quota(99);
    const seen = await run("--observed-at", arg, "--to", "c");
    assertObserved(seen, "external_switch_detected", "a");
    assert.equal(seen.json.currentAccount.primaryRemainingPercent, 0);
    assert.ok(seen.json.switchDetected.signals.includes("list." + field));
    assert.equal(commandTrace.filter((cmd) => cmd === "quota:a").length, 2);
  }
  const invalid = await run("--observed-at", "not-an-instant");
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /--observed-at/);
  console.log("PASS Test 53: Read timestamps, same-second precision and all List timestamp forms");

  // Test 54: Platform SQLite and scoped history detect A -> B -> A even with an unchanged current_id.
  reset();
  const dbPath = path.join(cockpitHome, "grok_accounts.sqlite");
  const historyPath = path.join(cockpitHome, "switch_history.sqlite");
  const db = new DatabaseSync(dbPath);
  const history = new DatabaseSync(historyPath);
  try {
    db.exec("CREATE TABLE summaries (account_id TEXT, last_used INTEGER); CREATE TABLE account_index_state (singleton INTEGER, state TEXT)");
    db.prepare("INSERT INTO account_index_state VALUES (1, ?)").run(JSON.stringify({ current_id: "a" }));
    db.prepare("INSERT INTO summaries VALUES ('a', ?), ('b', ?)").run(observed + 2, observed + 1);
    history.exec("CREATE TABLE history(scope TEXT, timestamp INTEGER)");
    const addHistory = history.prepare("INSERT INTO history VALUES (?, ?)");
    addHistory.run("codex", baseline + 5000);
    const drain = await runCli(["drain-check", "--platform", "grok"], envBase);
    assert.ok(Date.parse(drain.json.observedAtIso));
    assert.equal(Date.parse(drain.json.latestSwitchAtIso), (observed + 2) * 1000);
    const roundTrip = await run("--observed-at", iso, "--from-account-id", "a", "--current-exhausted");
    assertObserved(roundTrip, "external_switch_detected", "a");
    assert.deepEqual(roundTrip.json.switchDetected.signals, ["summaries.last_used"]);
    db.prepare("UPDATE summaries SET last_used = ?").run(observed);
    scenario.liveQuotas = { a: quota(77) };
    for (const when of [observed + 1, baseline + 2]) {
      history.exec("DELETE FROM history WHERE scope = 'grok'");
      addHistory.run("grok", when);
      const changed = await run("--observed-at", iso, "--to", "b");
      assertObserved(changed, "already_switched_externally", "a");
      assert.deepEqual(changed.json.switchDetected.signals, ["history.timestamp"]);
      assert.equal(changed.json.currentAccount.primaryRemainingPercent, 77);
      assert.ok(changed.json.postSwitchSyncHint);
    }
  } finally {
    history.close();
    db.close();
    fs.unlinkSync(historyPath);
    fs.unlinkSync(dbPath);
  }
  console.log("PASS Test 54: SQLite last_used, scoped history seconds/milliseconds, and A -> B -> A");

  // Test 55: Run the actual read-only Codex observation layer without touching the caller-host gate.
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    reset();
    const client = { cockpitDir: cockpitHome, wsPort: port, authToken: "test-tok" };
    const opts = {
      platform: "codex", subcommand: "switch", observedAtMs: baseline,
      strategy: "nearest-deadline", timeoutMs: 3000, fromWorkspaceId: "ws-a",
    };
    scenario.accounts = [
      { id: "a", current: true, email: "same@example.com", workspaceAccountId: "ws-a" },
      { id: "b", email: "same@example.com", workspaceAccountId: "ws-b" },
    ];
    scenario.quotas = {
      a: buildSampleQuotaForPlatform("codex", "exhausted", now),
      b: buildSampleQuotaForPlatform("codex", "healthy", now),
    };
    const identity = { email: "same@example.com", planType: "team", userId: "test-user", workspaceAccountId: "ws-a" };
    writeLocalCodexAuth(codexHome, identity);
    const authPath = path.join(codexHome, "auth.json");
    fs.utimesSync(authPath, observed + 1, observed + 1);
    const statusResult = await runCli(["status", "--platform", "codex", "--public-safe"], envBase);
    assert.equal(Date.parse(statusResult.json.latestSwitchAtIso), (observed + 1) * 1000);
    assert.doesNotMatch(statusResult.raw, /same@example\.com|ws-a|test-user/);
    commandTrace = [];
    const start = readPlatformSwitchActivity(cockpitHome, "codex");
    const snap = await loadPlatformStatus(client, opts);
    const observedAuth = await observeSwitch(client, opts, start, snap, {});
    assert.equal(observedAuth.reason, "external_switch_detected");
    assert.ok(observedAuth.switchDetected.signals.includes("auth.mtimeMs"));
    assert.equal(observedAuth.currentAccount.id, "a");
    writeLocalCodexAuth(codexHome, { ...identity, workspaceAccountId: "ws-b" });
    const moved = await observeSwitch(client, opts, start, snap, {});
    assert.equal(moved.reason, "already_switched_externally");
    assert.equal(moved.currentAccount.id, "b");
    assert.equal(moved.currentAccount.primaryRemainingPercent, 80);
    assert.equal(moved.localClientIdentity.workspaceAccountId, "ws-b");
    assert.ok(moved.switchDetected.signals.includes("client_identity"));
    assert.equal(commandTrace.filter((cmd) => cmd === "quota:b").length, 2);
    clearLocalCodexAuth(codexHome);
    const missing = await observeSwitch(client, opts, start, snap, {});
    assert.equal(missing.reason, "external_identity_mismatch");
    assert.equal(missing.currentAccount.id, "a");
    assert.equal(missing.switched, false);
  } finally {
    clearLocalCodexAuth(codexHome);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
  console.log("PASS Test 55: Codex auth mtime, positive workspace change and identity loss stop writes");

  // Test 56: Two CLI processes see the same pool, but only the lock winner can dispatch a write.
  reset();
  const bothReady = Promise.withResolvers();
  const releaseBarrier = setTimeout(bothReady.resolve, 3500);
  let readers = 0;
  let writes = 0;
  let lockedDuringWrite = false;
  scenario.onCommand = async (cmd) => {
    if (cmd.operation === "quota" && cmd.accountId === "a" && cmd.refresh) {
      if (++readers === 2) bothReady.resolve();
      await bothReady.promise;
    }
    if (cmd.operation === "switch") {
      writes++;
      lockedDuringWrite = fs.existsSync(lock);
      await delay(250);
      scenario.accounts[0].current = false;
      scenario.accounts[1].current = true;
    }
  };
  try {
    const results = await Promise.all([run("--to", "b"), run("--to", "b")]);
    assert.equal(readers, 2);
    assert.equal(writes, 1);
    assert.ok(lockedDuringWrite);
    assert.equal(results.filter((r) => r.json?.switched).length, 1);
    const follower = results.find((r) => r.json?.switched === false);
    assert.equal(follower.code, 0);
    assert.equal(follower.json.reason, "already_switched_externally");
    assert.equal(follower.json.currentAccount.id, "b");
    assert.ok(follower.json.switchDetected.signals.includes("list.current"));
    assert.ok(!fs.existsSync(lock));
  } finally {
    clearTimeout(releaseBarrier);
  }
  console.log("PASS Test 56: Concurrent switch processes issue exactly one write and return the new account");

  // Test 57: Recheck under the lock even when the index changes without updating List.
  reset();
  const index = new DatabaseSync(dbPath);
  try {
    index.exec("CREATE TABLE account_index_state (singleton INTEGER, state TEXT)");
    index.prepare("INSERT INTO account_index_state VALUES (1, ?)").run(JSON.stringify({ current_id: "a" }));
    scenario.onCommand = (cmd) => {
      if (cmd.operation === "quota" && cmd.refresh && cmd.accountId === "b") {
        index.prepare("UPDATE account_index_state SET state = ?").run(JSON.stringify({ current_id: "c" }));
      }
    };
    scenario.liveQuotas = { c: quota(0) };
    const changed = await run("--to", "b");
    // Index moved to c while List still claims a is current -> fail closed as mismatch without writing.
    assertObserved(changed, "external_identity_mismatch", "c");
    assert.equal(changed.json.currentAccount.primaryRemainingPercent, 0);
    assert.ok(changed.json.switchDetected.signals.includes("current_id"));
    assert.ok(changed.json.switchDetected.signals.includes("identity_unverified"));
    assert.equal(commandTrace.filter((cmd) => cmd === "quota:c").length, 2);

    // Without a conflicting List current marker, an index-only move to exhausted c reports external_switch_detected.
    reset();
    delete scenario.accounts[0].current;
    index.prepare("UPDATE account_index_state SET state = ?").run(JSON.stringify({ current_id: "a" }));
    scenario.onCommand = (cmd) => {
      if (cmd.operation === "quota" && cmd.refresh && cmd.accountId === "b") {
        index.prepare("UPDATE account_index_state SET state = ?").run(JSON.stringify({ current_id: "c" }));
      }
    };
    scenario.liveQuotas = { c: quota(0) };
    const indexOnly = await run("--to", "b");
    assertObserved(indexOnly, "external_switch_detected", "c");
    assert.ok(indexOnly.json.switchDetected.signals.includes("current_id"));
  } finally {
    index.close();
    fs.unlinkSync(dbPath);
  }
  for (const owner of [{ pid: 2147483647, createdAtMs: Date.now() }, { pid: process.pid, createdAtMs: Date.now() - 3600000 }]) {
    reset();
    fs.writeFileSync(lock, JSON.stringify(owner), { flag: "wx" });
    const recovered = await run("--to", "b");
    assert.equal(recovered.json.switched, true);
    assert.ok(!fs.existsSync(lock));
  }
  console.log("PASS Test 57: Index-only change, newly active live refresh, dead and expired lock cleanup");

  // Test 58: Same-second history round-trip re-queries live quota, lock-only contention pauses, and lock errors hide paths
  reset();
  const hdb = new DatabaseSync(historyPath);
  try {
    const sameSec = Math.floor(Date.now() / 1000) - 5;
    hdb.exec("CREATE TABLE history (sequence INTEGER PRIMARY KEY, scope TEXT NOT NULL, timestamp INTEGER NOT NULL)");
    hdb.prepare("INSERT INTO history (sequence, scope, timestamp) VALUES (1, 'grok', ?)").run(sameSec);
    scenario.quotas = { a: quota(80), b: quota(90), c: quota(80) };
    scenario.liveQuotas = { a: quota(80), b: quota(90), c: quota(80) };
    let liveARefreshes = 0;
    scenario.onCommand = (cmd) => {
      if (cmd.operation === "quota" && cmd.refresh && cmd.accountId === "a") {
        liveARefreshes++;
        if (liveARefreshes === 1) {
          // Simulate a same-second A->B->A switch history append right after initial live read of A, after which A is now 0%
          hdb.prepare("INSERT INTO history (sequence, scope, timestamp) VALUES (2, 'grok', ?)").run(sameSec);
          hdb.prepare("INSERT INTO history (sequence, scope, timestamp) VALUES (3, 'grok', ?)").run(sameSec);
          scenario.liveQuotas.a = quota(0);
        }
      }
    };
    const r1 = await run("--force-current", "--to", "b");
    assertObserved(r1, "external_switch_detected", "a");
    assert.ok(r1.json.switchDetected.signals.includes("history.sequence"));
    assert.equal(r1.json.currentAccount.usable, false);
    assert.ok(liveARefreshes >= 2, "must re-query active account after post-snapshot switch signal");
  } finally {
    hdb.close();
    fs.rmSync(historyPath, { force: true });
  }

  // Lock contention alone (holder releases lock without changing accounts) MUST pause with external_switch_detected (exit 1)
  reset();
  scenario.quotas = { a: quota(80), b: quota(90), c: quota(80) };
  scenario.liveQuotas = { a: quota(80), b: quota(90), c: quota(80) };
  let releaseContend = null;
  let contendArmed = false;
  scenario.onCommand = (cmd) => {
    if (!contendArmed && cmd.operation === "quota") {
      contendArmed = true;
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), token: "other" }), { flag: "wx" });
      releaseContend = setTimeout(() => { try { fs.unlinkSync(lock); } catch {} }, 180);
    }
  };
  try {
    const r2 = await run("--force-current", "--to", "b");
    assertObserved(r2, "external_switch_detected", "a");
    assert.deepEqual(r2.json.switchDetected.signals, ["platform_lock"]);
  } finally {
    if (releaseContend) clearTimeout(releaseContend);
    fs.rmSync(lock, { force: true });
  }

  // Lock error in a non-home directory must never leak directory path in default or --public-safe stderr
  {
    const secretDir = fs.mkdtempSync(path.join(tmpDir, "secret-lock-dir-xyz-"));
    const secretSrv = path.join(secretDir, "server.json");
    fs.writeFileSync(secretSrv, JSON.stringify({ automation_version: 1, ws_port: server.address().port, auth_token: "test-token" }));
    fs.mkdirSync(path.join(secretDir, ".cockpit_switch_grok.lock"));
    const envSecret = { ...envBase, COCKPIT_TOOLS_HOME: secretDir, COCKPIT_SERVER_JSON: secretSrv };
    reset();
    for (const extra of [[], ["--public-safe"]]) {
      const r3 = await runCli(
        ["switch", "--platform", "grok", "--ignore-running", "--force-current", "--to", "b", "--allow-switch", ...extra],
        envSecret,
      );
      assert.equal(r3.code, 1);
      assert.ok(!r3.stderr.includes("secret-lock-dir-xyz"), "lock error stderr must never leak directory path");
    }
  }
  console.log("PASS Test 58: Same-second history re-queries live quota, lock-only contention pauses, and lock errors hide paths");
}

// Exercise the real WebSocket command order and SQLite writeback. The transport
// suite uses a CLI-only platform so it never has to bypass the Codex host guard.
async function testQuotaIndexWrites(platform) {
  const dbPath = path.join(cockpitHome, `${platform}_accounts.sqlite`);
  const db = new DatabaseSync(dbPath);
  const ids = Array.from({ length: 8 }, (_, i) => `${platform}_${i}`);
  const old = now - 10 * 3600 - 1800;
  const live = [];
  try {
    db.exec(`
      CREATE TABLE account_index_state (singleton INTEGER PRIMARY KEY, state TEXT);
      CREATE TABLE summaries (account_id TEXT PRIMARY KEY, last_used INTEGER, plan_type TEXT, provider_user_id TEXT);
    `);
    db.prepare("INSERT INTO account_index_state VALUES (1, ?)").run(JSON.stringify({ current_id: ids[0], revision: 10 }));
    for (const id of ids) db.prepare("INSERT INTO summaries VALUES (?, ?, 'team', NULL)").run(id, old);
    const update = db.prepare("UPDATE account_index_state SET state = json_set(state, '$.revision', json_extract(state, '$.revision') + 1)");
    commandTrace = [];
    scenario = {
      accounts: ids.map((id) => ({ id, plan: "team" })),
      quotas: Object.fromEntries(ids.map((id, i) => [id, buildSampleQuotaForPlatform(platform, i ? "healthy" : "exhausted", now)])),
      onCommand(cmd) {
        if (cmd.operation === "quota" && cmd.refresh === true) {
          live.push(cmd.accountId);
          update.run();
        }
      },
    };
    const result = await runCli([
      "switch", "--platform", platform, "--from-account-id", ids[0], "--observed-at", String(now - 10),
      "--allow-switch", "--no-restart-instances", ...(platform === "codex" ? [] : ["--ignore-running"]),
    ], envBase);
    assert.equal(result.code, 0, result.json?.reason || result.stderr);
    assert.equal(result.json.switched, true);
    assert.equal(result.json.switchDetected, undefined);
    assert.equal(result.json.targetAccount.usable, true);
    assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), [`switch:${result.json.targetAccount.id}`]);
    assert.equal(live.length, 3);
    assert.ok(live.includes(ids[0]) && live.includes(result.json.targetAccount.id));
    assert.equal(JSON.parse(db.prepare("SELECT state FROM account_index_state").get().state).revision, 13);
  } finally {
    db.close();
    fs.unlinkSync(dbPath);
  }
}

async function testCodexRenewals() {
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  const dbPath = path.join(cockpitHome, "codex_accounts.sqlite");
  const db = new DatabaseSync(dbPath);
  const authPath = path.join(codexHome, "auth.json");
  const client = { cockpitDir: cockpitHome, wsPort: port, authToken: "test-tok" };
  const t = now - 60;
  const opts = {
    platform: "codex", subcommand: "switch", strategy: "nearest-deadline", timeoutMs: 3000,
    observedAtMs: t * 1000 + 400, fromWorkspaceId: "ws-a", fromEmail: "a@example.com", currentExhausted: true,
  };
  const save = (data, when) => {
    fs.writeFileSync(authPath, JSON.stringify(data));
    fs.utimesSync(authPath, when, when);
  };
  const idToken = (sid, auth_time = t - 3600) => makeSyntheticJwt({
    email: opts.fromEmail, sid, auth_time,
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "team", chatgpt_user_id: "test-user", chatgpt_account_id: "ws-a",
    },
  });
  const original = {
    auth_mode: "chatgpt", last_refresh: new Date((t - 600) * 1000).toISOString(),
    tokens: {
      id_token: idToken("session-one"), account_id: "ws-a",
      access_token: "synthetic-access", refresh_token: "synthetic-refresh",
    },
  };
  const refreshed = { ...original, last_refresh: new Date((t + 1) * 1000).toISOString() };
  const readStart = () => readPlatformSwitchActivity(cockpitHome, "codex");
  try {
    db.exec(`
      CREATE TABLE account_index_state (singleton INTEGER PRIMARY KEY, state TEXT);
      INSERT INTO account_index_state VALUES (1, '{"current_id":"a","revision":1}');
      CREATE TABLE summaries (account_id TEXT, plan_type TEXT, provider_user_id TEXT, last_used INTEGER);
      INSERT INTO summaries VALUES ('a', 'team', 'test-user', 0), ('b', 'team', NULL, NULL);
    `);
    const advance = db.prepare("UPDATE account_index_state SET state = json_set(state, '$.revision', json_extract(state, '$.revision') + 1)");
    let onList, onRefresh;
    scenario = {
      accounts: [
        { id: "a", workspaceAccountId: "ws-a", email: opts.fromEmail },
        { id: "b", workspaceAccountId: "ws-b", email: opts.fromEmail },
      ],
      quotas: {
        a: buildSampleQuotaForPlatform("codex", "exhausted", now),
        b: buildSampleQuotaForPlatform("codex", "healthy", now),
      },
      onCommand(cmd) {
        if (cmd.operation === "list") onList?.();
        if (cmd.operation === "quota" && cmd.refresh) {
          advance.run();
          onRefresh?.(cmd.accountId);
        }
      },
    };
    // No Codex CLI write in a Codex host. Exercise both live batches and the final observation.
    for (const phase of ["revision", "before", "list", "source", "candidate"]) {
      save(phase === "before" ? refreshed : original, phase === "before" ? t + 1 : t - 600);
      const start = readStart();
      onList = phase === "list" ? () => save(refreshed, t + 1) : null;
      onRefresh = (id) => {
        if (phase === "source" && id === "a") {
          save({ ...original, tokens: { ...original.tokens, refresh_token: "rotated-refresh" } }, t + 2);
        }
        if (phase === "candidate" && id === "b") {
          const access_token = makeSyntheticJwt({ iat: t + 2, "https://api.openai.com/auth": { chatgpt_user_id: "test-user" } });
          save({ ...refreshed, tokens: { ...refreshed.tokens, access_token } }, t + 2);
        }
      };
      const snap = await loadPlatformStatus(client, opts);
      assert.equal((await snap.selectCandidate(new Set(["a"]))).id, "b");
      assert.equal(await observeSwitch(client, opts, start, snap, {}), null, phase);
    }
    assert.equal(JSON.parse(db.prepare("SELECT state FROM account_index_state").get().state).revision, 11);
    console.log("PASS Test 60: Codex quota writebacks and same-session renewals before startup, List and both live batches");

    onList = onRefresh = null;
    for (const phase of ["login", "new-session", "rewrite", "round-trip", "loss", "token-loss"]) {
      scenario.liveQuotas = phase === "rewrite" ? { a: buildSampleQuotaForPlatform("codex", "healthy", now) } : {};
      const login = { ...refreshed, tokens: { ...original.tokens, id_token: idToken("new-session", t + 1) } };
      save(phase === "login" ? login : original, phase === "login" ? t + 1 : t - 600);
      const start = readStart();
      const snap = await loadPlatformStatus(client, opts);
      if (phase === "new-session") {
        save({ ...refreshed, tokens: { ...original.tokens, id_token: idToken("session-two") } }, t - 600);
      }
      if (phase === "rewrite") save(original, t + 1);
      if (phase === "round-trip") {
        save(refreshed, t + 2);
        db.prepare("UPDATE summaries SET last_used = ?").run(t);
      }
      if (phase === "loss") save({ ...refreshed, tokens: {} }, t + 1);
      if (phase === "token-loss") save({ ...refreshed, tokens: { ...original.tokens, access_token: "" } }, t + 1);
      const seen = await observeSwitch(client, opts, start, snap, {});
      assert.equal(seen?.reason, phase.endsWith("loss") ? "external_identity_mismatch" : "external_switch_detected", phase);
      const signal = { "new-session": "auth.session", "round-trip": "summaries.last_used", loss: "client_identity" }[phase];
      assert.ok(seen.switchDetected.signals.includes(signal || "auth.mtimeMs"), phase);
      if (phase === "rewrite") {
        assert.equal(seen.currentAccount.usable, true);
        assert.equal(seen.ok, false, "mtime alone cannot confirm a healthy external switch");
      }
      if (phase === "round-trip") {
        assert.deepEqual(seen.switchDetected.signals, ["summaries.last_used"]);
        assert.equal(Date.parse(seen.switchDetected.latestSwitchAtIso), t * 1000);
      }
      assert.doesNotMatch(JSON.stringify(seen), /synthetic-access|synthetic-refresh|session-one|session-two|new-session|[a-f0-9]{64}/);
      db.exec("UPDATE summaries SET last_used = 0");
    }
    // A second-resolution auth_time at T cannot prove that the login
    // predates the read at T+400 ms. The file was written at T+751 ms.
    const sameSecond = new Date(t * 1000 + 751).toISOString();
    for (const authTime of [t - 1, t]) {
      save({ ...original, last_refresh: sameSecond, tokens: { ...original.tokens, id_token: idToken("session-one", authTime) } }, t + 0.751);
      const start = readStart();
      const seen = await observeSwitch(client, opts, start, await loadPlatformStatus(client, opts), {});
      if (authTime < t) {
        assert.equal(seen, null);
      } else {
        assert.equal(seen?.reason, "external_switch_detected");
        assert.deepEqual(seen.switchDetected.signals, ["auth.mtimeMs"]);
      }
    }
    clearLocalCodexAuth(codexHome);
    const noAuth = readStart();
    assert.equal(await observeSwitch(client, opts, noAuth, await loadPlatformStatus(client, opts), {}), null);
    console.log("PASS Test 61: Same-second re-login blocks, earlier sessions and absent local auth remain supported");

    // Keep all four identity fields available from the access token alone.
    const accessToken = (sid) => makeSyntheticJwt({
      iat: t + 2, auth_time: t - 3600, sid,
      "https://api.openai.com/profile": { email: opts.fromEmail },
      "https://api.openai.com/auth": {
        chatgpt_plan_type: "team", chatgpt_user_id: "test-user", chatgpt_account_id: "ws-a",
      },
    });
    for (const change of ["repeat-sid", "other-sid", "remove-id", "rollback", "rollback-same-mtime"]) {
      save(original, t - 600);
      const start = readStart();
      const snap = await loadPlatformStatus(client, opts);
      const tokens = { ...original.tokens, access_token: accessToken(change === "other-sid" ? "session-two" : "session-one") };
      if (change === "remove-id") delete tokens.id_token;
      const last_refresh = change.startsWith("rollback") || change === "other-sid"
        ? new Date((t - 601) * 1000).toISOString() : refreshed.last_refresh;
      save({ ...original, last_refresh, tokens }, change === "rollback-same-mtime" ? t - 600 : t + 2);
      assert.deepEqual(readStart().local, start.local, change);
      const seen = await observeSwitch(client, opts, start, snap, {});
      if (change === "repeat-sid") {
        assert.equal(seen, null, "a repeated session claim is a renewal");
      } else if (change === "other-sid") {
        assert.equal(seen?.reason, "external_switch_detected");
        assert.ok(seen.switchDetected.signals.includes("auth.session"));
      } else {
        assert.equal(seen?.reason, "external_identity_mismatch", change);
        assert.ok(seen.switchDetected.signals.includes("identity_unverified"));
        assert.ok(!seen.switchDetected.signals.includes("auth.session"));
      }
    }
    console.log("PASS Test 62: Duplicate sid is harmless, different sid, lost ID token and last_refresh rollback block");
  } finally {
    db.close();
    fs.unlinkSync(dbPath);
    clearLocalCodexAuth(codexHome);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
}

async function testActivityComparisons() {
  const observed = now - 30;
  const before = observed - 3600;
  const run = (...args) => {
    commandTrace = [];
    return runCli([
      "switch", "--platform", "grok", "--ignore-running", "--no-restart-instances", "--allow-switch",
      "--observed-at", String(observed * 1000 + 750), ...args,
    ], envBase);
  };
  const quota = (remainingPercent) => ({ status: "available", data: { remainingPercent, resetAt: now + 3600 } });
  const file = path.join(cockpitHome, "grok_accounts.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE account_index_state (singleton INTEGER, state TEXT);
      INSERT INTO account_index_state VALUES (1, '{"current_id":1}');
      CREATE TABLE summaries (account_id INTEGER, last_used TEXT);
      INSERT INTO summaries VALUES (1, NULL), (2, '0');
    `);
    scenario = {
      accounts: [{ id: 1, isCurrent: "1", last_used: String(before) }, { id: "2", current: "false", lastUsed: null }],
      quotas: { 1: quota(0), 2: quota(90) },
      onCommand(cmd) {
        if (cmd.operation === "list") {
          db.prepare("UPDATE summaries SET last_used = ? WHERE account_id = 1").run(before);
        } else if (cmd.refresh && cmd.accountId === "2") {
          db.exec(`UPDATE account_index_state SET state = '{"currentAccountId":" 1 "}';`);
          db.prepare("UPDATE summaries SET last_used = ? WHERE account_id = 2").run(before * 1000);
          scenario.accounts = [
            { id: "2", current: "0", switchedAt: new Date(before * 1000).toISOString() },
            { id: "1", lastUsed: before * 1000 },
          ];
        }
      },
    };
    const synced = await run("--from-account-id", "1");
    assert.equal(synced.code, 0, synced.json?.reason || synced.stderr);
    assert.equal(synced.json.fromAccount.id, "1");
    assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), ["switch:2"]);
    for (const when of [observed - 1, observed]) {
      scenario.onCommand = (cmd) => {
        if (cmd.refresh && cmd.accountId === "2") db.prepare("UPDATE summaries SET last_used = ?").run(when);
      };
      const advanced = await run();
      assert.deepEqual(advanced.json.switchDetected.signals, ["summaries.last_used"]);
      assert.equal(advanced.code, 1);
      assert.ok(!commandTrace.includes("switch:2"));
    }
  } finally {
    db.close();
    fs.unlinkSync(file);
  }
  scenario = {
    accounts: [{ id: 2, current: "false" }, { id: 1, current: "true", last_used: observed }],
    quotas: { 1: quota(0), 2: quota(90) },
    onCommand(cmd) {
      if (cmd.refresh) scenario.accounts = [{ id: "1", isCurrent: 1, lastUsed: observed * 1000 }, { id: "2", current: "0" }];
    },
  };
  const listOnly = await run();
  assert.equal(listOnly.json.targetAccount.id, "2");
  console.log("PASS Test 63: Historic backfills and equivalent List/index representations pass, same-second advances block");

  const historyPath = path.join(cockpitHome, "switch_history.sqlite");
  const history = new DatabaseSync(historyPath);
  try {
    history.exec("CREATE TABLE history (sequence TEXT, scope TEXT, timestamp)");
    const add = history.prepare("INSERT INTO history VALUES (?, ?, ?)");
    add.run("8", "grok", String(before));
    add.run("9", "grok", String(before * 1000));
    add.run("10", "codex", String(now));
    scenario.onCommand = (cmd) => {
      if (cmd.refresh && cmd.accountId === "2") history.exec("UPDATE history SET sequence = '10' WHERE sequence = '8'");
    };
    const advanced = await run();
    assert.equal(advanced.code, 1);
    assert.deepEqual(advanced.json.switchDetected.signals, ["history.sequence"]);
    assert.ok(!commandTrace.includes("switch:2"));
    scenario.onCommand = null;
    add.run("11", "GROK", null);
    add.run("12", "grok", before);
    add.run("13", "grok", before * 1000);
    add.run("14", "grok", new Date(before * 1000).toISOString());
    const iso = new Date(observed * 1000 + 751).toISOString();
    const sqlDate = new Date((observed + 1) * 1000).toISOString().replace("T", " ").slice(0, 19);
    // Only one row is newer in each mixed history. The count, sequence and
    // current ID stay fixed, so no secondary signal can mask a parser failure.
    for (const [stamp, expected] of [
      [iso, observed * 1000 + 751], [iso.toLowerCase(), observed * 1000 + 751],
      [iso.replace("T", "t"), observed * 1000 + 751], [sqlDate, (observed + 1) * 1000],
      [iso.replace("T", " ").replace("Z", "+00:00"), observed * 1000 + 751],
      [observed + 1, (observed + 1) * 1000], [String(observed + 1), (observed + 1) * 1000],
      [observed * 1000 + 751, observed * 1000 + 751], [String(observed * 1000 + 751), observed * 1000 + 751],
    ]) {
      history.prepare("UPDATE history SET timestamp = ? WHERE sequence = '11'").run(stamp);
      const newer = await run();
      assert.equal(newer.code, 1, String(stamp));
      assert.deepEqual(newer.json.switchDetected.signals, ["history.timestamp"]);
      assert.equal(Date.parse(newer.json.switchDetected.latestSwitchAtIso), expected);
      assert.ok(!commandTrace.includes("switch:2"));
    }
  } finally {
    history.close();
    fs.unlinkSync(historyPath);
  }
  console.log("PASS Test 64: Scoped sequence rollover and mixed epoch, ISO and SQLite UTC histories detect round trips");

  scenario = {
    accounts: [
      { id: "a", email: "a@example.com", workspaceAccountId: "shared" },
      { id: "b", email: "b@example.com", workspace_account_id: "shared" },
      { id: "c", email: "a@example.com", workspaceAccountId: "other" },
    ],
    quotas: { a: quota(100), b: quota(90), c: quota(0) },
  };
  const source = ["--from-workspace-id", "SHARED", "--from-email", "a@example.com", "--current-exhausted"];
  const automatic = await run(...source, "--strategy", "most-remaining");
  assert.equal(automatic.json.targetAccount.id, "b");
  const explicit = await run(...source, "--to", "a");
  assert.equal(explicit.json.reason, "explicit_target_unusable");
  assert.ok(!commandTrace.includes("switch:a"));
  const unknown = await run("--from-email", "a@example.com", "--current-exhausted");
  assert.equal(unknown.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  // Only A matches both source identifiers. A missing field on B or C is not an exact match.
  scenario.accounts = [
    { id: "b", workspaceAccountId: "shared" },
    { id: "c", email: "a@example.com" },
    { id: "a", workspaceAccountId: "shared", email: "a@example.com" },
  ];
  scenario.quotas.c = quota(95);
  const partial = await run(...source, "--strategy", "most-remaining");
  assert.equal(partial.code, 0);
  assert.equal(partial.json.targetAccount.id, "c");
  assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), ["switch:c"]);
  const exhausted = await run(...source, "--to", "a");
  assert.equal(exhausted.code, 2);
  assert.equal(exhausted.json.reason, "explicit_target_unusable");
  assert.equal(exhausted.json.targetAccount.usable, false);
  assert.ok(!commandTrace.includes("switch:a"));
  scenario.accounts.push({ ...scenario.accounts[2], id: "d" });
  scenario.quotas.d = quota(0);
  const duplicate = await run(...source);
  assert.equal(duplicate.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  // Duplicate exact source matches MUST still block even when another row C carries a stale current:true flag (both auto and --to)
  scenario.accounts[1].current = true;
  const dupWithCurrentAuto = await run(...source, "--strategy", "most-remaining");
  assert.equal(dupWithCurrentAuto.code, 1);
  assert.equal(dupWithCurrentAuto.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  const dupWithCurrentTo = await run(...source, "--to", "a");
  assert.equal(dupWithCurrentTo.code, 1);
  assert.equal(dupWithCurrentTo.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  console.log("PASS Test 65: Exact workspace and email take precedence over partial mappings, ties stop writes");

  for (const [leading, lagging] of [["last_used", "lastUsed"], ["lastUsed", "last_used"]]) {
    const current = { id: "a", current: true, [leading]: before, [lagging]: before - 60 };
    scenario = {
      accounts: [current, { id: "b" }],
      quotas: { a: quota(100), b: quota(90) },
      onCommand(cmd) {
        if (cmd.refresh) current[lagging] = String(before * 1000);
      },
    };
    const backfill = await run("--to", "b");
    assert.equal(backfill.code, 0);
    assert.equal(backfill.json.switched, true, backfill.json.reason);
    assert.equal(backfill.json.switchDetected, undefined);
    assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), ["switch:b"]);
    scenario.onCommand = (cmd) => { if (cmd.refresh) current[lagging] = observed + 1; };
    const moved = await run("--to", "b");
    assert.equal(moved.json.reason, "already_switched_externally");
    assert.deepEqual(moved.json.switchDetected.signals, ["list." + lagging]);
    assert.ok(!commandTrace.includes("switch:b"));
  }
  console.log("PASS Test 66: Dual List aliases share a maximum, only a real advance signals an external switch");
}

async function testDrainProcesses() {
  const names = new Set(["node", "tasklist", "ps"]);
  for (const windows of [true, false]) {
    const row = (pid, name) => windows ? `"${name}.exe","${pid}","Console","1","256 K"\r\n` : `  ${pid} ${name}\n`;
    const probe = { pid: process.pid + 1, status: 0, stdout: row(process.pid, "node") + row(process.pid + 1, windows ? "tasklist" : "ps") };
    assert.deepEqual(matchingProcessNames(probe, names, windows), []);
    probe.stdout += row(process.pid + 2, "node");
    assert.deepEqual(matchingProcessNames(probe, names, windows), [windows ? "node.exe" : "node"]);
    assert.throws(() => matchingProcessNames({ ...probe, status: 1 }, names, windows));
    assert.throws(() => matchingProcessNames({ ...probe, stdout: "" }, names, windows));
  }
  const actual = await runCli(["drain-check", "--platform", "grok", "--process-names", "cockpit-fixture-idle"], envBase);
  if (actual.code === 3) {
    // A sandbox can deny process enumeration. Independently confirm that denial.
    const windows = process.platform === "win32";
    assert.throws(() => execFileSync(windows ? "tasklist" : "ps", windows ? ["/FO", "CSV", "/NH"] : ["-eo", "pid=,comm="],
      { stdio: "ignore", timeout: 5000 }));
    assert.equal(actual.json.drainState, "unverified");
    assert.equal(actual.json.clearToSwitch, false);
    assert.match(actual.json.probeErrors[0], /Process enumeration failed/);
  } else {
    assert.equal(actual.code, 0, actual.stderr);
    assert.equal(actual.json.drainState, "confirmed_clear");
  }
  console.log("PASS Test 67: Named process drain ignores only its own PIDs and still detects other instances and errors");
}

async function testPublicPaths() {
  const paths = [
    "Q:\\fixture-private\\directory with spaces\\probe.json",
    "Q:\\fixture-private\\Members' Files\\probe.json",
    "z:/fixture-private/folder/probe.json",
    "\\\\fixture-private\\share\\probe.json",
    "\\\\?\\Q:\\fixture-private\\probe.json",
    "/srv/fixture-private/directory with spaces/probe.json",
    "/srv/fixture-private/Members' Files/probe.json",
    "file:///opt/fixture-private/probe.json",
  ];
  for (const file of paths) {
    const detail = sanitizePayloadForPublic({
      message: `EACCES: permission denied, lstat '${file}' (denied)`,
      error: `quota path=${file}`,
      embeddedJsonError: JSON.stringify({ error: `lstat '${file}'`, ok: false }),
      path: file,
      extra: [file, JSON.stringify({ location: file })],
    });
    assert.doesNotMatch(JSON.stringify(detail), /fixture-private|probe\.json|directory with spaces|Members' Files|Files/);
    assert.match(detail.message, /EACCES.*lstat.*REDACTED_PATH.*denied\)/);
    assert.match(detail.embeddedJsonError, /"error":"lstat '\[REDACTED_PATH\]'","ok":false/);
  }
  const url = "See https://example.com/help or ws://127.0.0.1:1234 for status";
  assert.equal(sanitizePayloadForPublic(url), url);

  scenario = {
    accounts: [{ id: "a", current: true }, { id: "b" }],
    quotas: { a: new Error(`EACCES: lstat '${paths[1]}'`), b: new Error(`open '${paths[6]}'`) },
  };
  const status = ["status", "--platform", "grok", "--refresh"];
  const local = await runCli(status, envBase);
  assert.equal(local.code, 0);
  assert.ok(local.json.accounts[0].quotaError.includes(paths[1]));
  assert.ok(local.json.quotaErrors[1].error.includes(paths[6]));
  const safe = await runCli([...status, "--public-safe"], envBase);
  assert.equal(safe.code, 0);
  assert.doesNotMatch(safe.raw, /fixture-private|probe\.json|Members' Files|Files/);
  assert.equal(safe.json.quotaErrors.length, 2);
  assert.ok(safe.json.quotaErrors.every((q) => q.error.includes("REDACTED_PATH")));

  const outside = path.join(tmpDir, "fixture-private outside home");
  const missing = { ...envBase, COCKPIT_TOOLS_HOME: outside, COCKPIT_SERVER_JSON: "" };
  const localError = await runCli(status, missing);
  assert.match(localError.stderr, /fixture-private/);
  const publicError = await runCli([...status, "--public-safe"], missing);
  assert.equal(publicError.code, 1);
  assert.match(publicError.stderr, /server\.json not found.*REDACTED_PATH/);
  assert.doesNotMatch(publicError.stderr, /fixture-private|outside home/);
  const invalid = await runCli(["status", "--platform", paths[6], "--redact-pii"], envBase);
  assert.equal(invalid.code, 1);
  assert.doesNotMatch(invalid.stderr, /fixture-private|probe\.json|Members' Files|Files/);

  // Trigger the top-level lstat error deterministically, without changing ACLs.
  const denyAuthStat = `
    import fs from "node:fs";
    import path from "node:path";
    const lstat = fs.lstatSync;
    fs.lstatSync = (file, ...args) => {
      if (file === path.join(process.env.CODEX_HOME, "auth.json")) {
        throw new Error("EACCES: permission denied, lstat '" + file + "'");
      }
      return lstat(file, ...args);
    };
  `;
  const preload = ["--import", "data:text/javascript," + encodeURIComponent(denyAuthStat)];
  for (const codexDir of [outside, path.join(tmpDir, "fixture-private Members' Files")]) {
    const denied = await runCli(["drain-check", "--platform", "codex", "--public-safe"],
      { ...envBase, CODEX_HOME: codexDir }, preload);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /EACCES.*lstat.*REDACTED_PATH/);
    assert.doesNotMatch(denied.stderr, /fixture-private|outside home|Members' Files|Files|auth\.json/);
  }
  console.log("PASS Test 68: Public JSON, quota errors and stderr mask absolute paths outside home, default diagnostics remain intact");
}

// Test 69: A dual-plan source may be ambiguous even when the active account is unique.
async function testDualPlanAndCrossEmailSwitch(includeCodexCli) {
  const previousHome = process.env.CODEX_HOME;
  const authPath = path.join(codexHome, "auth.json");
  const observed = now - 30;
  const client = { cockpitDir: cockpitHome, wsPort: port, authToken: "test-tok" };
  const base = {
    platform: "codex", subcommand: "switch", observedAtMs: observed * 1000,
    strategy: "nearest-deadline", timeoutMs: 3000, currentExhausted: true,
    fromEmail: "DuAl@example.com", fromWorkspaceId: "WS-PLUS",
  };
  const plus = { email: "dual@example.com", planType: "Plus", userId: "user-dual", workspaceAccountId: "ws-plus" };
  const other = { email: "OTHER@example.com", planType: "team", userId: "user-other", workspaceAccountId: "ws-other" };
  const setAuth = (identity, when = observed - 60) => {
    writeLocalCodexAuth(codexHome, identity);
    fs.utimesSync(authPath, when, when);
  };
  const quota = (kind, platform = "codex") => buildSampleQuotaForPlatform(platform, kind, now);
  const reset = (platform = "codex") => {
    commandTrace = [];
    scenario = {
      accounts: [
        { id: "dual_team", email: "dual@example.com", plan: "TEAM", current: false },
        { id: "dual_plus", email: "DUAL@example.com", plan: " plus ", current: false },
        { id: "other", email: "other@example.com", plan: "team", current: true },
      ],
      quotas: {
        dual_team: quota("healthy", platform),
        dual_plus: quota("exhausted", platform),
        other: quota("healthy", platform),
      },
    };
    return scenario.accounts;
  };
  const observe = async (extra = {}, afterRefresh) => {
    const opts = { ...base, ...extra };
    const start = readPlatformSwitchActivity(cockpitHome, "codex");
    const snap = await loadPlatformStatus(client, opts);
    afterRefresh?.(snap);
    const result = await observeSwitch(client, opts, start, snap, {});
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
    return result;
  };
  const mismatch = async (extra) => {
    const result = await observe(extra);
    assert.equal(result?.reason, "external_identity_mismatch", JSON.stringify(extra));
    assert.equal(result.ok, false);
    assert.ok(result.switchDetected.signals.includes("identity_unverified"));
    assert.match(result.remediation, /read-only.*continue/i);
    assert.equal(result.postSwitchSyncHint, undefined);
    return result;
  };
  process.env.CODEX_HOME = codexHome;
  try {
    const [team, source, active] = reset();
    setAuth(other, observed + 5);
    const cross = await observe();
    assert.equal(cross.reason, "already_switched_externally");
    assert.equal(cross.currentAccount.id, "other");
    assert.ok(!cross.switchDetected.signals.includes("identity_unverified"));
    assert.equal((await observe({ fromAccountId: "DUAL_PLUS" })).ok, true);
    for (const fromAccountId of ["other", "USER-OTHER", "ws-other"]) await mismatch({ fromAccountId });

    // Use the live response, including stale flags. Armed fallback alone does not consume Credits.
    for (const kind of ["exhausted", "credit_only", "empty"]) {
      scenario.liveQuotas = { other: quota(kind) };
      const blocked = await observe();
      assert.equal(blocked.reason, "external_switch_detected", kind);
      assert.equal(blocked.currentAccount.usable, false);
      assert.match(blocked.remediation, /read-only.*continue.*Credits/i);
    }
    const healthy = quota("healthy");
    healthy.data.credits = { hasCredits: true, balance: "20" };
    healthy.data.summaryStale = true;
    scenario.liveQuotas = { other: healthy };
    const stale = await observe();
    assert.equal(stale.reason, "already_switched_externally");
    assert.equal(stale.currentAccount.extraCredits.autoFallbackRisk, true);
    assert.equal(stale.currentAccount.extraCredits.burnRiskActive, false);
    assert.ok(stale.staleQuotaNote && stale.creditGuardNote);
    assert.match(stale.postSwitchSyncHint, /verify live client identity.*read-only/i);
    delete scenario.liveQuotas;

    // The new identity must be unique, marked current, and consistent with auth.
    const second = { ...active, id: "other_2", current: false };
    scenario.accounts.push(second);
    scenario.quotas.other_2 = quota("exhausted");
    for (const plan of ["Team", null, "  "]) {
      second.plan = plan;
      await mismatch();
    }
    second.plan = "plus";
    assert.equal((await observe()).reason, "already_switched_externally");
    active.plan = null;
    await mismatch(); // A different known plan cannot identify a row with a missing plan.
    active.plan = "team";
    scenario.accounts.pop();
    active.current = false;
    assert.equal((await mismatch()).currentAccount.current, false);
    await mismatch({ fromAccountId: "dual_plus", fromWorkspaceId: undefined });
    team.current = true;
    assert.equal((await mismatch()).currentAccount.id, "other", "report localMatchedRow for diagnostics");
    await mismatch({ fromPlan: "plus" });
    await mismatch({ fromAccountId: "dual_plus" });
    active.current = true;
    active.workspaceAccountId = "ws-other";
    await mismatch(); // Even a positive UUID cannot override multiple current markers.
    team.current = false;
    delete active.workspaceAccountId;
    for (const workspaceAccountId of [undefined, "ws-plus"]) {
      setAuth({ ...other, workspaceAccountId });
      await mismatch();
      await mismatch({ fromPlan: "plus" });
    }
    clearLocalCodexAuth(codexHome);
    await mismatch();
    setAuth(other);
    team.workspaceAccountId = source.workspaceAccountId = "ws-plus";
    await mismatch({ fromPlan: "plus" });
    delete team.workspaceAccountId;
    delete source.workspaceAccountId;

    // Same-email moves require proof of the old plan. Never borrow the destination plan.
    active.current = false;
    team.current = true;
    setAuth({ ...plus, planType: "team", workspaceAccountId: "ws-team" });
    const same = await observe({ fromPlan: "pLuS" });
    assert.equal(same.reason, "already_switched_externally");
    assert.equal(same.currentAccount.id, "dual_team");
    await mismatch();
    await mismatch({ fromPlan: "unknown-plan" });
    setAuth({ ...plus, planType: "team", workspaceAccountId: undefined });
    await mismatch({ fromPlan: "plus" });

    team.current = false;
    source.current = true;
    setAuth(plus);
    assert.equal(await observe(), null, "matching workspace and email allow the local plan fallback");
    await mismatch({ fromWorkspaceId: undefined });
    await mismatch({ fromPlan: "team" });
    await mismatch({ fromAccountId: "dual_plus", fromPlan: "team" });
    for (const plan of [null, "", "   ", "PLUS"]) {
      team.plan = plan;
      await mismatch({ fromPlan: "plus" });
    }
    team.plan = "team";
    source.plan = null;
    await mismatch({ fromPlan: "plus" }); // A lone unknown plan is not a positive match.
    source.plan = "plus";

    // Change during refresh, then return to A. Neither leg may trigger a write or reuse B's quota.
    const moved = await observe({}, () => {
      source.current = false;
      active.current = true;
      setAuth(other);
    });
    assert.equal(moved.reason, "already_switched_externally");
    assert.equal(moved.currentAccount.id, "other");
    const back = await observe({}, () => {
      active.current = false;
      source.current = true;
      setAuth(plus);
    });
    assert.equal(back.ok, false);
    assert.equal(back.currentAccount.id, "dual_plus");
    assert.equal(back.currentAccount.usable, false);
    assert.ok(back.switchDetected.signals.includes("client_identity"));

    // A -> B -> A in a single observation. B's live quota returns after the switch back.
    const bounced = await observe({}, () => {
      source.current = false;
      active.current = true;
      setAuth(other);
      scenario.onCommand = (cmd) => {
        if (cmd.refresh && cmd.accountId === active.id) {
          active.current = false;
          source.current = true;
          setAuth(plus);
        }
      };
    });
    delete scenario.onCommand;
    assert.equal(bounced.reason, "external_identity_mismatch");
    assert.equal(bounced.localClientIdentity.workspaceAccountId, plus.workspaceAccountId);
    assert.equal(bounced.currentAccount, null, "no verified quota for the final identity");
    assert.equal(bounced.postSwitchSyncHint, undefined);

    // Startup renewal must corroborate an explicitly observed plan, including when claims are missing.
    for (const planType of ["pLuS", "team", undefined]) {
      setAuth({ ...plus, planType }, observed + 2);
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8"));
      auth.last_refresh = new Date((observed + 2) * 1000).toISOString();
      fs.writeFileSync(authPath, JSON.stringify(auth));
      fs.utimesSync(authPath, observed + 2, observed + 2);
      const renewal = await observe({ fromPlan: "PLUS" });
      if (planType === "pLuS") assert.equal(renewal, null);
      else assert.ok(renewal.switchDetected.signals.includes("auth.mtimeMs"));
    }

    // Mid-run same-session OAuth renewal on the newly switched account must not be rejected by old --from-plan.
    reset();
    const makeJwt = (payload) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const writeOauth = (accessTag, mtimeSec, identity = other) => {
      const claims = {
        email: identity.email, auth_time: observed - 600, sid: "sid-other-1",
        "https://api.openai.com/auth": {
          chatgpt_account_id: identity.workspaceAccountId,
          chatgpt_user_id: identity.userId,
          chatgpt_plan_type: identity.planType,
        },
      };
      fs.writeFileSync(authPath, JSON.stringify({
        auth_mode: "chatgpt",
        last_refresh: new Date(mtimeSec * 1000).toISOString(),
        tokens: {
          id_token: makeJwt(claims),
          access_token: makeJwt({ ...claims, jti: accessTag, iat: mtimeSec }),
          refresh_token: "rt-other-1",
          account_id: identity.workspaceAccountId,
        },
      }));
      fs.utimesSync(authPath, mtimeSec, mtimeSec);
    };
    writeOauth("tok-1", observed - 10);
    let rotated = false;
    const midRenewal = await observe({ fromPlan: "plus" }, (snap) => {
      snap.liveQuotas.delete("other");
      scenario.onCommand = (cmd) => {
        if (cmd.refresh && cmd.accountId === "other" && !rotated) {
          rotated = true;
          writeOauth("tok-2", observed + 3);
        }
      };
    });
    assert.equal(rotated, true);
    assert.equal(midRenewal.ok, true);
    assert.equal(midRenewal.reason, "already_switched_externally");

    // Same-email local match without UUID mapping cannot pass when Cockpit marks a third account current.
    reset();
    setAuth({ email: "dual@example.com", planType: "team", userId: "user-dual", workspaceAccountId: "ws-team" }, observed + 4);
    const sameEmailThirdCurrent = await observe({ fromPlan: "plus" });
    assert.equal(sameEmailThirdCurrent.ok, false);
    assert.equal(sameEmailThirdCurrent.reason, "external_identity_mismatch");
    assert.equal(sameEmailThirdCurrent.currentAccount?.id, "dual_team");

    // Even with a single remaining row for the observed email, a plan mismatch against --from-plan
    // must still fail closed when Cockpit marks another account current.
    scenario.accounts = scenario.accounts.filter((a) => a.id !== "dual_plus");
    const sameEmailPlanOnly = await observe({ fromPlan: "plus" });
    assert.equal(sameEmailPlanOnly.ok, false);
    assert.equal(sameEmailPlanOnly.reason, "external_identity_mismatch");

    // Exact (workspace, email) conflict or duplicate with a different plan must block fallback to an unmapped row.
    for (const duplicate of [false, true]) {
      const [, , otherRow] = reset();
      if (duplicate) otherRow.workspaceAccountId = other.workspaceAccountId;
      scenario.accounts.push({
        id: "other_conflict", email: other.email, plan: "plus",
        workspaceAccountId: other.workspaceAccountId, current: false,
      });
      scenario.quotas.other_conflict = quota("exhausted");
      setAuth(other, observed + 4);
      const exactConflict = await observe();
      assert.equal(exactConflict.ok, false, String(duplicate));
      assert.equal(exactConflict.reason, "external_identity_mismatch", String(duplicate));
    }

    // Platforms without local auth can rely on a sole, unambiguous Cockpit current marker.
    const [gTeam, gPlus, gOther] = reset("grok");
    const grok = (...args) => runCli([
      "switch", "--platform", "grok", "--ignore-running", "--from-email", base.fromEmail,
      "--current-exhausted", "--public-safe", "--max-chars", "512", ...args,
    ], envBase);
    const external = await grok("--allow-switch");
    assert.equal(external.code, 0, external.raw);
    assert.equal(external.json.reason, "already_switched_externally");
    assert.equal(external.json.switched, false);
    assert.ok(external.json.postSwitchSyncHint && external.stdout.length <= 512);
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
    scenario.quotas.other.status = "stale";
    const preview = await grok("--dry-run");
    assert.equal(preview.code, 0, preview.raw);
    assert.equal(preview.json.reason, "already_switched_externally");
    assert.equal(preview.json.summaryStale, true);
    assert.match(preview.json.onSuccessfulSwitch, /external switch.*read-only/i);
    assert.doesNotMatch(preview.json.onSuccessfulSwitch, /--allow-switch/);
    assert.ok(preview.stdout.length <= 512);
    gTeam.current = true;
    const multi = await grok("--allow-switch");
    assert.equal(multi.json.reason, "external_identity_mismatch");
    assert.ok(multi.stdout.length <= 512);
    assert.match(multi.json.remediation, /read-only.*continue.*do not re-switch/i);
    gTeam.current = false;
    scenario.quotas.other = quota("exhausted", "grok");
    const spent = await grok("--allow-switch");
    assert.equal(spent.json.reason, "external_switch_detected");
    assert.ok(spent.stdout.length <= 512);
    assert.match(spent.json.remediation, /read-only.*continue.*Credits/i);

    // With no current marker, refresh and exclude the plan-identified source on both paths.
    // Give dual_plus a strictly earlier reset so it would win if exclusion were dropped.
    gOther.current = false;
    scenario.quotas.dual_plus = { status: "available", updatedAt: now, data: { remainingPercent: 80, resetAt: now + 60 } };
    const refreshed = [];
    scenario.onCommand = (cmd) => { if (cmd.refresh) refreshed.push(cmd.accountId); };
    const explicit = await grok("--from-plan=PLUS", "--to", gPlus.id, "--allow-switch");
    assert.equal(explicit.json.reason, "explicit_target_unusable");
    const auto = await grok("--from-plan", " Plus ", "--dry-run");
    assert.equal(auto.json.targetId, sanitizePayloadForPublic({ id: gTeam.id }).id);
    assert.doesNotMatch(auto.raw, /dual_team|dual_plus|@example/i);
    assert.equal(refreshed.filter((id) => id === gPlus.id).length, 2);
    const invalid = await grok("--from-plan", "private-plan", "--allow-switch");
    assert.equal(invalid.json.reason, "external_identity_mismatch");
    assert.doesNotMatch(invalid.raw, /private-plan|dual@example/i);
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

    for (const args of [["--from-plan", "   "], ["--from-plan="], ["--from-plan", "--from-email=hidden-id"]]) {
      const bad = await grok(...args, "--dry-run");
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /(Empty|Missing) value for --from-plan/);
      assert.doesNotMatch(bad.stderr, /hidden-id/);
    }
    assert.doesNotMatch(sanitizePayloadForPublic(
      "Active plan 'private-a' differs from --from-plan 'private-b'. Account 'private-c'."
    ), /private-/);
    // Closing quote followed by CJK punctuation, CJK text, '!', or double quotes must still redact,
    // while keeping embedded apostrophes intact and not swallowing adjacent quoted identifiers.
    const scrubbedCjk = sanitizePayloadForPublic(
      "account 'codex_priv_1'，请重试；account 'codex_priv_2'! workspace 'Owner's PrivSpace'，workspace=\"Double Priv\"；account 'codex_priv_3'请重试 account 'priv_a' and account 'priv_b'"
    );
    assert.doesNotMatch(scrubbedCjk, /codex_priv_|PrivSpace|Double Priv|priv_a|priv_b/);
    assert.match(scrubbedCjk, /，请重试；.*! .*'，workspace="\[REDACTED_REF:[0-9a-f]+\]"；.*请重试 .* and account '\[REDACTED_REF:[0-9a-f]+\]'/);
    // Possessives, embedded apostrophes, plural possessives, and multiline quoted IDs must redact.
    const poss = sanitizePayloadForPublic("account 'codex_priv_1's quota");
    assert.doesNotMatch(poss, /codex_priv_1/);
    assert.match(poss, /\[REDACTED_REF:[0-9a-f]+\]'s quota/);
    const pluralPoss = sanitizePayloadForPublic("workspace 'Designers' Private Project'");
    assert.doesNotMatch(pluralPoss, /Designers|Private Project/);
    const multiApos = sanitizePayloadForPublic("workspace 'Alice's Bob's Secret'");
    assert.doesNotMatch(multiApos, /Alice|Bob|Secret/);
    const multiline = sanitizePayloadForPublic("Target --to 'priv_line_1\npriv_line_2' not found on platform 'codex'.");
    assert.doesNotMatch(multiline, /priv_line_1|priv_line_2/);
    assert.match(multiline, /not found on platform 'codex'\./);
    const cliMultiline = await grok("--to", "priv_cli_1\npriv_cli_2", "--dry-run");
    assert.equal(cliMultiline.code, 1);
    assert.doesNotMatch(cliMultiline.stderr, /priv_cli_1|priv_cli_2/);
    // Nested quote containing a keyword prefix and plural possessive followed by contraction ("isn't").
    const nestedKeyword = sanitizePayloadForPublic("workspace 'Team Plan \"Plus\" for Alice' not found.");
    assert.doesNotMatch(nestedKeyword, /Team Plan|for Alice/);
    assert.match(nestedKeyword, /not found\.$/);
    const pluralContraction = sanitizePayloadForPublic("workspace 'Designers' Private Project' isn't available.");
    assert.doesNotMatch(pluralContraction, /Designers|Private Project/);
    assert.match(pluralContraction, /isn't available\.$/);
    const doublePlural = sanitizePayloadForPublic("workspace 'Designers' and Engineers' Private Project'");
    assert.doesNotMatch(doublePlural, /Designers|Engineers|Private Project/);
    const escapedDouble = sanitizePayloadForPublic('workspace "Team\\"Secret\\"Name" not found.');
    assert.doesNotMatch(escapedDouble, /Secret|Name/);
    assert.match(escapedDouble, /^workspace "\[REDACTED_REF:[0-9a-f]+\]" not found\.$/);
    const unterminatedPair = sanitizePayloadForPublic("account 'priv_1' and account 'priv_2");
    assert.doesNotMatch(unterminatedPair, /priv_1|priv_2/);
    // Adjacent quoted fields starting with opening brackets or punctuation must not be mistaken for closing quotes.
    for (const sample of [
      "account 'codex_priv_1' cannot read workspace '[Acme] Finance's quota.",
      "account 'codex_priv_1' cannot read workspace '(Acme) Finance's quota.",
      "account 'codex_priv_1' cannot read workspace '，Acme Finance's quota.",
      "account 'codex_priv_1' cannot read workspace '[Acme] Finance' ok.",
    ]) {
      const cleaned = sanitizePayloadForPublic(sample);
      assert.doesNotMatch(cleaned, /codex_priv_1|Acme|Finance/, sample);
    }

    // A GUI switch can still be in progress. A rejected automation request is never replayed.
    scenario.switchError = new Error("operation_failed " + "x".repeat(600));
    const rejected = await grok("--from-plan", "plus", "--allow-switch");
    assert.equal(rejected.code, 1);
    assert.equal(rejected.json.reason, "switch_receipt_unconfirmed");
    assert.ok(rejected.stdout.length <= 512);
    assert.match(rejected.json.remediation, /do not retry.*write outcome.*read-only/i);
    assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), ["switch:dual_team"]);

    // priorQuota must not be reused when the same Cockpit ID changes plan/email/workspace between snap and latest.
    {
      const [, , grokOther] = reset("grok");
      clearLocalCodexAuth(codexHome);
      const gOpts = {
        platform: "grok", subcommand: "switch", observedAtMs: observed * 1000,
        strategy: "nearest-deadline", timeoutMs: 3000, fromEmail: base.fromEmail, currentExhausted: true,
      };
      const start = readPlatformSwitchActivity(cockpitHome, "grok");
      const snap = await loadPlatformStatus(client, gOpts);
      const beforeRequery = commandTrace.filter((c) => c === "quota:other").length;
      grokOther.plan = "plus";
      scenario.quotas.other = quota("exhausted", "grok");
      const requery = await observeSwitch(client, gOpts, start, snap, {});
      assert.equal(requery.ok, false);
      assert.equal(requery.reason, "external_identity_mismatch");
      assert.ok(requery.switchDetected.signals.includes("identity_unverified"));
      assert.equal(requery.currentAccount.usable, false);
      assert.equal(commandTrace.filter((c) => c === "quota:other").length, beforeRequery + 1);

      // Distinct emails on every row so emailSourceAmbiguous cannot mask mutation.
      commandTrace = [];
      scenario = {
        accounts: [
          { id: "src_row", email: "src@example.com", plan: "plus", current: true },
          { id: "tgt_row", email: "tgt@example.com", plan: "team", current: false },
          { id: "idle_row", email: "idle@example.com", plan: "free", current: false },
        ],
        quotas: {
          src_row: quota("healthy", "grok"),
          tgt_row: quota("healthy", "grok"),
          idle_row: quota("exhausted", "grok"),
        },
      };
      const sameOpts = {
        platform: "grok", subcommand: "switch", observedAtMs: observed * 1000,
        strategy: "nearest-deadline", timeoutMs: 3000, fromEmail: "src@example.com",
      };
      const sameStart = readPlatformSwitchActivity(cockpitHome, "grok");
      const sameSnap = await loadPlatformStatus(client, sameOpts);
      // Control: unchanged row identity returns null (allowed to proceed).
      assert.equal(await observeSwitch(client, sameOpts, sameStart, sameSnap, {}, false, scenario.accounts[1]), null);
      // Mutate current row plan without any other signal -> mismatch + fresh quota re-query.
      const beforeSame = commandTrace.filter((c) => c === "quota:src_row").length;
      scenario.accounts[0].plan = "team";
      const sameMutated = await observeSwitch(client, sameOpts, sameStart, sameSnap, {});
      assert.ok(sameMutated, "same-ID plan change without other signals must not return null");
      assert.equal(sameMutated.ok, false);
      assert.equal(sameMutated.reason, "external_identity_mismatch");
      assert.ok(sameMutated.switchDetected.signals.includes("source_identity"));
      assert.ok(sameMutated.switchDetected.signals.includes("identity_unverified"));
      assert.equal(commandTrace.filter((c) => c === "quota:src_row").length, beforeSame + 1);

      // Mutate target row plan to an independent plan ('pro') while current row stays unchanged.
      // Verify both --dry-run and pre-write --allow-switch block, signal source_identity, re-query current quota, and issue 0 writes.
      for (const modeFlag of ["--dry-run", "--allow-switch"]) {
        commandTrace = [];
        let listCalls = 0;
        let srcQuotaCalls = 0;
        scenario = {
          accounts: [
            { id: "src_row", email: "src@example.com", plan: "plus", current: true },
            { id: "tgt_row", email: "tgt@example.com", plan: "team", current: false },
          ],
          quotas: {
            src_row: quota("exhausted", "grok"),
            tgt_row: quota("healthy", "grok"),
          },
          onCommand(cmd) {
            if (cmd.operation === "list") {
              listCalls++;
              if (listCalls >= 2) scenario.accounts[1].plan = "pro";
            }
            if (cmd.operation === "quota" && cmd.refresh && cmd.accountId === "src_row") srcQuotaCalls++;
          },
        };
        const targetMutated = await runCli([
          "switch", "--platform", "grok", "--ignore-running", "--from-email", "src@example.com",
          "--from-plan", "plus", "--current-exhausted", modeFlag,
        ], envBase);
        assert.equal(targetMutated.code, 1, modeFlag);
        assert.equal(targetMutated.json.reason, "external_identity_mismatch", modeFlag);
        assert.ok(targetMutated.json.switchDetected.signals.includes("source_identity"), modeFlag);
        assert.ok(srcQuotaCalls >= 2, `target identity change must re-query current row quota (${modeFlag})`);
        assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), modeFlag);
      }

      // Active row located via local auth (no current marker) loses its email on recheck -> must block.
      commandTrace = [];
      scenario = {
        accounts: [
          { id: "act_a", email: "acta@example.com", plan: "plus", current: false },
          { id: "act_b", email: "actb@example.com", plan: "team", current: false },
        ],
        quotas: { act_a: quota("exhausted"), act_b: quota("healthy") },
      };
      setAuth({ email: "acta@example.com", planType: "plus", userId: "u-acta", workspaceAccountId: "ws-acta" });
      const lostOpts = {
        platform: "codex", subcommand: "switch", observedAtMs: observed * 1000,
        strategy: "nearest-deadline", timeoutMs: 3000,
        fromAccountId: "act_a", fromEmail: "acta@example.com", fromWorkspaceId: "ws-acta", fromPlan: "plus",
      };
      const lostStart = readPlatformSwitchActivity(cockpitHome, "codex");
      const lostSnap = await loadPlatformStatus(client, lostOpts);
      assert.equal(await observeSwitch(client, lostOpts, lostStart, lostSnap, {}), null);
      scenario.accounts[0].email = null;
      const lostObs = await observeSwitch(client, lostOpts, lostStart, lostSnap, {});
      assert.ok(lostObs, "losing email mapping on previously located active row must not return null");
      assert.equal(lostObs.ok, false);
      assert.equal(lostObs.reason, "external_identity_mismatch");
      assert.ok(lostObs.switchDetected.signals.includes("identity_unverified"));

      // Source row (no local auth, no current marker) loses its workspaceAccountId while --from-plan keeps same ID.
      clearLocalCodexAuth(codexHome);
      commandTrace = [];
      scenario = {
        accounts: [
          { id: "src_a", email: "same@example.com", plan: "plus", workspaceAccountId: "ws-w", current: false },
          { id: "src_b", email: "same@example.com", plan: "team", current: false },
        ],
        quotas: { src_a: quota("exhausted"), src_b: quota("healthy") },
      };
      const wsLossOpts = {
        platform: "codex", subcommand: "switch", observedAtMs: observed * 1000,
        strategy: "nearest-deadline", timeoutMs: 3000,
        fromEmail: "same@example.com", fromWorkspaceId: "ws-w", fromPlan: "plus", currentExhausted: true,
      };
      const wsLossStart = readPlatformSwitchActivity(cockpitHome, "codex");
      const wsLossSnap = await loadPlatformStatus(client, wsLossOpts);
      assert.equal(await observeSwitch(client, wsLossOpts, wsLossStart, wsLossSnap, {}), null);
      delete scenario.accounts[0].workspaceAccountId;
      const wsLossObs = await observeSwitch(client, wsLossOpts, wsLossStart, wsLossSnap, {});
      assert.ok(wsLossObs, "source row losing UUID mapping under --from-plan must not return null");
      assert.equal(wsLossObs.ok, false);
      assert.equal(wsLossObs.reason, "external_identity_mismatch");
      assert.ok(wsLossObs.switchDetected.signals.includes("source_identity"));
      assert.ok(wsLossObs.switchDetected.signals.includes("identity_unverified"));
    }

    // Gate 1 cannot attribute Credit risk to a different plan, even with a populated index.
    const index = path.join(cockpitHome, "codex_accounts.sqlite");
    const db = new DatabaseSync(index);
    try {
      db.exec(`CREATE TABLE account_index_state(singleton INTEGER, state TEXT);
        INSERT INTO account_index_state VALUES (1, '{"current_id":"other"}');`);
      reset();
      clearLocalCodexAuth(codexHome);
      scenario.quotas.other = quota("credit_only");
      for (const [plan, risk] of [["TEAM", "armed"], ["plus", "unknown"]]) {
        const gate = await peekCurrentAccountRiskForGate1(client, { platform: "codex", fromPlan: plan, timeoutMs: 3000 });
        assert.equal(gate.status, risk);
      }
      assert.deepEqual(commandTrace.filter((c) => c.startsWith("quota:")), ["quota:other"]);

      // Static disagreement between SQLite index and List current marker blocks writes and returns Gate 1 unknown.
      db.exec(`UPDATE account_index_state SET state = '{"current_id":"dual_plus"}';`);
      const [tRow, pRow, oRow] = reset();
      tRow.current = true;
      pRow.current = false;
      oRow.current = false;
      setAuth(plus);
      const conflictObs = await observe();
      assert.ok(conflictObs, "index vs List current conflict must not return null");
      assert.equal(conflictObs.ok, false);
      assert.equal(conflictObs.reason, "external_identity_mismatch");
      commandTrace = [];
      const conflictGate = await peekCurrentAccountRiskForGate1(client, { platform: "codex", timeoutMs: 3000 });
      assert.equal(conflictGate.status, "unknown");
      assert.equal(commandTrace.filter((c) => c.startsWith("quota:")).length, 0);

      // Unified provider_current_accounts.sqlite disagreeing with platform account_index_state also blocks.
      const unified = path.join(cockpitHome, "provider_current_accounts.sqlite");
      const udb = new DatabaseSync(unified);
      const indexJsonDir = path.join(cockpitHome, "codex_accounts");
      try {
        udb.exec(`CREATE TABLE current_refs(platform TEXT, account_id TEXT);
          INSERT INTO current_refs VALUES ('codex', 'dual_team');`);
        tRow.current = false;
        const unifiedObs = await observe();
        assert.ok(unifiedObs);
        assert.equal(unifiedObs.ok, false);
        assert.equal(unifiedObs.reason, "external_identity_mismatch");

        // Unified SQLite vs platform index.json conflict when platform SQLite has no current_id.
        udb.exec(`UPDATE current_refs SET account_id = 'dual_plus';`);
        db.exec(`UPDATE account_index_state SET state = '{}';`);
        fs.mkdirSync(indexJsonDir, { recursive: true });
        fs.writeFileSync(path.join(indexJsonDir, "index.json"), JSON.stringify({ current_id: "dual_team" }));
        pRow.current = true;
        const jsonConflict = await observe();
        assert.ok(jsonConflict, "unified SQLite vs index.json conflict must block");
        assert.equal(jsonConflict.ok, false);
        assert.equal(jsonConflict.reason, "external_identity_mismatch");
        const jsonGate = await peekCurrentAccountRiskForGate1(client, { platform: "codex", timeoutMs: 3000 });
        assert.equal(jsonGate.status, "unknown");
      } finally {
        fs.rmSync(indexJsonDir, { recursive: true, force: true });
        udb.close();
        fs.rmSync(unified, { force: true });
      }

      // Non-empty current_id not present in list rows blocks even when --from-plan resolves a source.
      db.exec(`UPDATE account_index_state SET state = '{"current_id":"missing_c"}';`);
      const [mTeam, mPlus] = reset();
      scenario.accounts = [mTeam, mPlus];
      mTeam.current = false;
      mPlus.current = false;
      for (const withAuth of [false, true]) {
        if (withAuth) setAuth(plus);
        else clearLocalCodexAuth(codexHome);
        const missingObs = await observe({ fromPlan: "plus" });
        assert.ok(missingObs, `missing current row must block (withAuth=${withAuth})`);
        assert.equal(missingObs.ok, false);
        assert.equal(missingObs.reason, "external_identity_mismatch");
        const missingGate = await peekCurrentAccountRiskForGate1(client, { platform: "codex", fromPlan: "plus", timeoutMs: 3000 });
        assert.equal(missingGate.status, "unknown");
      }

      // Case-only distinct account IDs between index and List are treated as distinct, not merged.
      db.exec(`UPDATE account_index_state SET state = '{"current_id":"AcctA"}';`);
      clearLocalCodexAuth(codexHome);
      commandTrace = [];
      scenario = {
        accounts: [
          { id: "accta", email: "lower@example.com", plan: "plus", current: true },
          { id: "AcctA", email: "upper@example.com", plan: "plus", current: false },
        ],
        quotas: { accta: quota("exhausted"), AcctA: quota("exhausted") },
      };
      const caseOpts = {
        platform: "codex", subcommand: "switch", observedAtMs: observed * 1000,
        strategy: "nearest-deadline", timeoutMs: 3000, fromEmail: "upper@example.com",
      };
      const caseStart = readPlatformSwitchActivity(cockpitHome, "codex");
      const caseSnap = await loadPlatformStatus(client, caseOpts);
      const caseObs = await observeSwitch(client, caseOpts, caseStart, caseSnap, {});
      assert.ok(caseObs, "case-only differing current IDs must block");
      assert.equal(caseObs.ok, false);
      assert.equal(caseObs.reason, "external_identity_mismatch");

      // Local plan fallback rejects conflicting known providerUserId on the matched source row.
      db.exec(`DELETE FROM account_index_state;
        CREATE TABLE summaries(account_id TEXT, plan_type TEXT, provider_user_id TEXT);
        INSERT INTO summaries VALUES ('dual_plus', 'plus', 'user-different');`);
      const [uTeam, uPlus] = reset();
      scenario.accounts = [uTeam, uPlus];
      uTeam.current = false;
      uPlus.current = false;
      setAuth(plus);
      const userConflict = await observe();
      assert.ok(userConflict, "conflicting providerUserId on local-plan source must block");
      assert.equal(userConflict.ok, false);
      assert.equal(userConflict.reason, "external_identity_mismatch");

      // Explicit --from-plan without a local workspace UUID still rejects known providerUserId conflict.
      setAuth({ email: "dual@example.com", planType: "plus", userId: "user-dual", workspaceAccountId: null });
      const noWsUserConflict = await observe({ fromWorkspaceId: "", fromPlan: "plus" });
      assert.ok(noWsUserConflict, "explicit --from-plan without UUID must still reject providerUserId conflict");
      assert.equal(noWsUserConflict.ok, false);
      assert.equal(noWsUserConflict.reason, "external_identity_mismatch");
      // Missing local email (with matching plan/UUID or null UUID) must still reject providerUserId conflict.
      setAuth({ email: null, planType: "plus", userId: "user-dual", workspaceAccountId: null });
      const noEmailUserConflict = await observe({ fromWorkspaceId: "", fromPlan: "plus" });
      assert.ok(noEmailUserConflict, "missing local email must still reject providerUserId conflict");
      assert.equal(noEmailUserConflict.ok, false);
      assert.equal(noEmailUserConflict.reason, "external_identity_mismatch");
      // Cross-email switch remains isolated from old source providerUserId.
      const [, , uOther] = reset();
      uOther.current = true;
      setAuth(other, observed + 5);
      const crossIsolated = await observe({ fromPlan: "plus" });
      assert.equal(crossIsolated.ok, true);
      assert.equal(crossIsolated.reason, "already_switched_externally");

      // Cockpit ChatGPT wrapper plan names (e.g. chatgptplusplan) normalize to match auth.json/CLI plan names (plus).
      db.exec(`DELETE FROM summaries;`);
      const [nTeam, nPlus, nOther] = reset();
      nTeam.current = false;
      nPlus.current = true;
      nPlus.plan = "chatgptplusplan";
      nOther.current = false;
      setAuth(plus);
      assert.equal(await observe({ fromPlan: "plus" }), null);
      nPlus.plan = "chatgpt_pro_plan";
      const proMismatch = await observe({ fromPlan: "plus" });
      assert.ok(proMismatch);
      assert.equal(proMismatch.reason, "external_identity_mismatch");

      // Platform SQLite account_index_state without singleton column must not fall back to stale index.json.
      db.exec(`DROP TABLE account_index_state;
        CREATE TABLE account_index_state(state TEXT);
        INSERT INTO account_index_state VALUES ('{"current_id":"dual_plus"}');`);
      fs.mkdirSync(indexJsonDir, { recursive: true });
      try {
        fs.writeFileSync(path.join(indexJsonDir, "index.json"), JSON.stringify({ current_id: "dual_team" }));
        nPlus.plan = "plus";
        setAuth(plus);
        assert.equal(await observe({ fromPlan: "plus" }), null);
      } finally {
        fs.rmSync(indexJsonDir, { recursive: true, force: true });
      }

      // Unreadable/corrupt provider_current_accounts.sqlite must block writes and return Gate 1 unknown.
      fs.writeFileSync(unified, "not-a-valid-sqlite-database");
      try {
        setAuth(plus);
        const corruptObs = await observe({ fromPlan: "plus" });
        assert.ok(corruptObs, "unreadable unified index must not return null");
        assert.equal(corruptObs.ok, false);
        assert.equal(corruptObs.reason, "external_identity_mismatch");
        const corruptGate = await peekCurrentAccountRiskForGate1(client, { platform: "codex", fromPlan: "plus", timeoutMs: 3000 });
        assert.equal(corruptGate.status, "unknown");

        // Unified index read error ONLY on the startup snapshot (recovered before snap/latest) still blocks.
        const startOnlyOpts = { ...base, fromPlan: "plus" };
        const startErr = readPlatformSwitchActivity(cockpitHome, "codex");
        assert.equal(startErr.current.readError, true);
        fs.rmSync(unified, { force: true });
        const recoveredSnap = await loadPlatformStatus(client, startOnlyOpts);
        assert.equal(recoveredSnap.activity.current.readError, false);
        const startErrObs = await observeSwitch(client, startOnlyOpts, startErr, recoveredSnap, {});
        assert.ok(startErrObs, "startup-only unified index readError must not return null");
        assert.equal(startErrObs.ok, false);
        assert.equal(startErrObs.reason, "external_identity_mismatch");
        assert.ok(startErrObs.switchDetected.signals.includes("identity_unverified"));
      } finally {
        fs.rmSync(unified, { force: true });
      }
    } finally {
      db.close();
      fs.rmSync(index, { force: true });
    }

    // The real Codex CLI remains subject to caller-host protection.
    if (includeCodexCli) {
      const [teamRow, plusRow, otherRow] = reset();
      const codex = (...args) => runCli([
        "switch", "--platform", "codex", "--observed-at", String(observed),
        "--from-email", base.fromEmail, "--from-workspace-id", base.fromWorkspaceId,
        "--current-exhausted", "--no-restart-instances", "--allow-switch", ...args,
      ], envBase);
      setAuth(other, observed + 5);
      const external = await codex();
      assert.equal(external.code, 0, external.raw);
      assert.equal(external.json.reason, "already_switched_externally");
      assert.equal(external.json.switched, false);
      assert.equal(external.json.currentAccount.id, otherRow.id);

      plusRow.current = true;
      otherRow.current = false;
      scenario.quotas.other = quota("exhausted");
      // Make dual_plus strictly earlier than dual_team so --current-exhausted exclusion is required to pick dual_team.
      scenario.quotas.dual_plus = {
        status: "available", updatedAt: now,
        data: { hourly: { remainingPercent: 80, resetAt: now + 60 }, weekly: { remainingPercent: 90, resetAt: now + 86400 } },
      };
      setAuth(plus);
      const stay = await codex();
      assert.equal(stay.code, 0, stay.raw);
      assert.equal(stay.json.targetAccount.id, teamRow.id);
      assert.deepEqual(commandTrace.filter((c) => c.startsWith("switch:")), ["switch:dual_team"]);

      commandTrace = [];
      teamRow.current = true;
      plusRow.current = false;
      const reverse = await codex();
      assert.equal(reverse.code, 1, reverse.raw);
      assert.equal(reverse.json.reason, "external_identity_mismatch");
      assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
    }
  } finally {
    clearLocalCodexAuth(codexHome);
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  }
  console.log("PASS Test 69: Plan-aware source checks, external switches, compact recovery and one-shot writes");
}

async function testGuardBoundaries(runCodexSubprocess) {
  const now = Math.floor(Date.now() / 1000);

  // Quota status normalization: reject unknown/non-string statuses, normalize casing/whitespace for available/stale
  const pendingEval = evaluatePlatformQuota(
    "codex",
    { status: "pending", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
    now,
  );
  assert.equal(pendingEval.usable, false);
  assert.equal(pendingEval.quotaStatus, "pending");

  for (const staleRaw of ["STALE", " stale "]) {
    const staleEval = evaluatePlatformQuota(
      "codex",
      { status: staleRaw, updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
      now,
    );
    assert.equal(staleEval.usable, true, `normalized '${staleRaw}' must stay usable`);
    assert.equal(staleEval.quotaStatus, "stale");
    assert.equal(staleEval.summaryStale, true, `normalized '${staleRaw}' must set summaryStale`);
  }
  const nonStringStatusEval = evaluatePlatformQuota(
    "codex",
    { status: ["available"], updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
    now,
  );
  assert.equal(nonStringStatusEval.usable, false);
  assert.equal(nonStringStatusEval.quotaStatus, "unknown");

  // Credit flag evidence: omitted, null, empty, history-only, or unparsed providerUsage must NOT set creditFlagsKnown
  const resetOnlyEval = evaluatePlatformQuota(
    "codex",
    { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, resetCreditsAvailable: 1 } },
    now,
  );
  assert.equal(resetOnlyEval.creditFlagsKnown, false);
  assert.equal(resetOnlyEval.creditFlagsOmitted, true);

  for (const [label, extra] of [
    ["credits-null", { credits: null }],
    ["credits-empty", { credits: {} }],
    ["extra-usage-null", { extraUsage: null }],
    ["extra-usage-snake-null", { extra_usage: null }],
    ["extra-history-only", { extraUsage: { usedCents: 500 } }],
    ["unparsed-provider-usage", { providerUsage: { balance: 25 } }],
    ["clear-plus-unverified-extra", { credits: { hasCredits: false, unlimited: false }, extraUsage: { usedCents: 500 } }],
  ]) {
    const ev = evaluatePlatformQuota(
      "codex",
      { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, ...extra } },
      now,
    );
    assert.equal(ev.creditFlagsKnown, false, `${label} must keep creditFlagsKnown=false`);
    assert.equal(ev.creditFlagsOmitted, false, `${label} must distinguish present unverified fields from omitted`);
  }

  // Conflicting extraUsage / extra_usage aliases preserve armed risk across Codex, Grok, Windsurf, Antigravity, Trae, MiniMaxCode, and dynamic platforms regardless of order; key-order-swapped identical aliases deduplicate
  for (const [plat, baseData] of [
    ["codex", { hourly: { remainingPercent: 0, resetAt: now + 3600 } }],
    ["grok", { remainingPercent: 0, resetAt: now + 3600 }],
    ["dyncli", { remainingPercent: 0, resetAt: now + 3600 }],
    ["windsurf", { plan: { dailyRemainingPercent: 0 } }],
    ["antigravity", { models: [{ name: "gemini-5h", remainingPercent: 0 }] }],
    ["trae", { basic: { remaining: 0, total: 100 } }],
    ["minimaxcode", { giftedRemaining: 0 }],
  ]) {
    for (const aliasPair of [
      { extraUsage: false, extra_usage: { enabled: true, remaining: 20 } },
      { extraUsage: { enabled: true, remaining: 20 }, extra_usage: false },
    ]) {
      const aliasConflictEval = evaluatePlatformQuota(
        plat,
        { status: "available", updatedAt: now, data: { ...baseData, ...aliasPair } },
        now,
      );
      assert.equal(aliasConflictEval.extraCredits.autoFallbackRisk, true, `${plat} must keep armed risk on alias conflict`);
      assert.equal(aliasConflictEval.extraCredits.burnRiskActive, true, `${plat} must mark burnRiskActive on alias conflict`);
      if (plat === "codex") assert.equal(aliasConflictEval.creditFlagsKnown, true);
    }
    const dedupEval = evaluatePlatformQuota(
      plat,
      {
        status: "available",
        updatedAt: now,
        data: {
          ...baseData,
          extraUsage: { enabled: true, remaining: 20 },
          extra_usage: { remaining: 20, enabled: true },
        },
      },
      now,
    );
    assert.equal(dedupEval.extraCredits.items.length, 1, `${plat} must deduplicate key-order-swapped identical extraUsage aliases`);
  }
  const windsurfDualDedup = evaluatePlatformQuota(
    "windsurf",
    {
      status: "available",
      updatedAt: now,
      data: {
        plan: { dailyRemainingPercent: 0, flexCredits: { enabled: true, balance: 15 } },
        flexCredits: { balance: 15, enabled: true },
      },
    },
    now,
  );
  assert.equal(windsurfDualDedup.extraCredits.items.length, 1, "windsurf dual-source must deduplicate key-order-swapped identical objects");

  // Malformed window containers fail closed across Codex, Copilot (with limited.*), Kiro/Qoder (with bonus), and MiniMaxCode
  for (const [plat, malformedContainerData] of [
    ["codex", { hourly: "invalid", weekly: { remainingPercent: 80, resetAt: now + 86400 } }],
    ["github-copilot", { windows: { chat: "invalid", completions: { remainingPercent: 80 } }, limited: { chat: 10 } }],
    ["kiro", { credits: "invalid", bonus: { balance: 10 } }],
    ["qoder", { credits: ["invalid"], bonus: { balance: 10 } }],
    ["minimaxcode", { remaining: "invalid", giftedRemaining: 0, purchasedRemaining: 10 }],
  ]) {
    const containerEval = evaluatePlatformQuota(plat, { status: "available", updatedAt: now, data: malformedContainerData }, now);
    assert.equal(containerEval.usable, false, `${plat} malformed container must not be usable`);
    assert.equal(containerEval.windowParseError, true, `${plat} malformed container must set windowParseError=true`);
    assert.equal(containerEval.creditOnly, false, `${plat} malformed container must not classify as creditOnly`);
  }

  // Copilot, Kiro, and Qoder malformed primary window fields must NOT silently recover via fallback fields
  for (const [plat, malformedData, validFallbackData] of [
    [
      "github-copilot",
      { windows: { chat: { remainingPercent: "invalid", remaining: 1, entitlement: 10 } } },
      { windows: { chat: { remaining: 1, entitlement: 10 } } },
    ],
    [
      "kiro",
      { credits: { usedPercent: "invalid", remaining: 5, total: 10 } },
      { credits: { remaining: 5, total: 10 } },
    ],
    [
      "qoder",
      { credits: { usedPercent: "invalid", remaining: 5, total: 10 } },
      { credits: { remaining: 5, total: 10 } },
    ],
  ]) {
    const badEval = evaluatePlatformQuota(plat, { status: "available", updatedAt: now, data: malformedData }, now);
    assert.equal(badEval.usable, false, `${plat} malformed window must not be usable`);
    assert.equal(badEval.windowParseError, true, `${plat} malformed window must set windowParseError=true`);
    const okEval = evaluatePlatformQuota(plat, { status: "available", updatedAt: now, data: validFallbackData }, now);
    assert.equal(okEval.usable, true, `${plat} absent primary field must still allow valid fallback`);
    assert.equal(okEval.windowParseError, undefined);
  }

  // Malformed window + Credits must NOT be misclassified as creditOnly
  const brokenWindowWithCredits = evaluatePlatformQuota(
    "codex",
    {
      status: "available",
      updatedAt: now,
      data: {
        hourly: { remainingPercent: "invalid" },
        credits: { hasCredits: true, balance: 20 },
      },
    },
    now,
  );
  assert.equal(brokenWindowWithCredits.usable, false);
  assert.equal(brokenWindowWithCredits.windowParseError, true);
  assert.equal(brokenWindowWithCredits.creditOnly, false);

  // providerUsage with quotaUnlimited:false alone or empty object must NOT synthesize creditOnly or clear risk
  for (const pu of [{ quotaUnlimited: false }, {}]) {
    const puEval = evaluatePlatformQuota(
      "codex",
      { status: "available", updatedAt: now, data: { providerUsage: pu } },
      now,
    );
    assert.equal(puEval.creditOnly, false);
    assert.equal(puEval.creditFlagsKnown, false);
    assert.equal(puEval.usable, false);
  }

  // Window parse failure alongside another positive window sets windowParseError=true and usable=false
  const partialParseEval = evaluatePlatformQuota(
    "codex",
    {
      status: "available",
      updatedAt: now,
      data: {
        hourly: { remainingPercent: "invalid" },
        weekly: { remainingPercent: 60, resetAt: now + 86400 },
        credits: { hasCredits: true, balance: 20 },
      },
    },
    now,
  );
  assert.equal(partialParseEval.usable, false);
  assert.equal(partialParseEval.windowParseError, true);

  const explicitClearEval = evaluatePlatformQuota(
    "codex",
    {
      status: "available",
      updatedAt: now,
      data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: false, unlimited: false, balance: 0 } },
    },
    now,
  );
  assert.equal(explicitClearEval.creditFlagsKnown, true);
  assert.equal(explicitClearEval.extraCredits.autoFallbackRisk, false);

  // Default redaction and --public-safe mask credentials & IDs across single-line, multiline single-value, consecutive-field, escaped, LF/CRLF, and truncated JSON errors
  const multilineCredSamples = [
    'quota failed: {"access_token":"plainLfSecret"\n    at refresh',
    'quota failed: {"access_token":"plainLfUnterminated\n    at refresh',
    'quota failed: {"access_token":"plainCrlfUnterminated\r\n    at refresh',
    'quota failed: {"apiKey":"escaped\\"Part\n    at refresh',
    'quota failed: {"password":"trailingSlash\\\n    at refresh',
    'auth failed {"access_token":"secret_trunc_99',
    'quota failed: {"access_token":"consecOne\n"apiKey":"consecTwo"}',
    'quota failed: {"access_token":"consecCrlfOne\r\n"apiKey":"consecCrlfTwo\\\r\n"password":"consecCrlfThree"}',
    'quota failed: {"access_token":"consecEsc\\"One\n"secret":"consecEscTwo\n"apiKey":"consecEscThree"}',
    'quota failed: {"private_key":"pemFirstLine\npemMiddleSecret\npemLastLine"}',
    'quota failed: {"private_key":"pemCrlfFirst\r\npemCrlfMiddle\r\npemCrlfLast","apiKey":"afterPemSecret"}',
    'quota failed: {"private_key":"pemUntermFirst\npemUntermMiddle\npemUntermLast',
    'quota failed: {"access_token":"multiEsc\\"First\nmultiEscSecond\\nstillSecret"}',
    'mock_error: {"access_token":"firstConcat\n{"apiKey":"secondConcat"}',
    'mock_error: {"access_token":"firstPrefixed\nresponse: {"password":"secondPrefixed"}',
    'mock_error: {"access_token":"firstComma\n, "access_token":"secondComma"}',
  ];
  for (const sample of multilineCredSamples) {
    const redactedDefault = redactSensitiveText(sample);
    for (const secret of [
      "plainLfSecret",
      "plainLfUnterminated",
      "plainCrlfUnterminated",
      'escaped\\"Part',
      "trailingSlash",
      "secret_trunc_99",
      "consecOne",
      "consecTwo",
      "consecCrlfOne",
      "consecCrlfTwo",
      "consecCrlfThree",
      "consecEsc",
      "consecEscTwo",
      "consecEscThree",
      "pemFirstLine",
      "pemMiddleSecret",
      "pemLastLine",
      "pemCrlfFirst",
      "pemCrlfMiddle",
      "pemCrlfLast",
      "afterPemSecret",
      "pemUntermFirst",
      "pemUntermMiddle",
      "pemUntermLast",
      "multiEsc",
      "stillSecret",
      "firstConcat",
      "secondConcat",
      "firstPrefixed",
      "secondPrefixed",
      "firstComma",
      "secondComma",
    ]) {
      assert.ok(!redactedDefault.includes(secret), `redactSensitiveText leaked '${secret}' from '${sample}'`);
    }
  }
  const scrubbedErr = sanitizePayloadForPublic({
    creditRiskError: 'quota failed: {"accountId":"acct_private_9","userId":"user_private_9"}',
    pureJsonError:
      '{"accountId":"acct_json_7","userId":777888999,"access_token":"plainSynthToken","apiKey":"plainSynthApiKey","password":"plainSynthPass"}',
    truncatedIdErr: 'usageLimitExceeded ... {"accountId":"acct_trunc_42',
    multilineLfIdErr: 'quota failed: {"accountId":"acct_lf_11\n    at refresh',
    multilineCrlfIdErr: 'quota failed: {"userId":"user_crlf_22\r\n    at refresh',
    escapedIdErr: 'quota failed: {"accountId":"acct_esc\\"33\n    at refresh',
    multilineSingleId: 'quota failed: {"accountId":"acct_multi_a\nacct_multi_b\nacct_multi_c"}',
    multilinePemPublic: 'quota failed: {"private_key":"pubPem1\npubPem2\npubPem3","accountId":"acct_after_pem"}',
    consecutiveIdsLf: 'quota failed: {"accountId":"acct_consec_1\n"userId":"user_consec_2"}',
    consecutiveIdsCrlf: 'quota failed: {"accountId":"acct_consec_3\\\r\n"workspaceAccountId":"ws_consec_4\r\n"userId":"user_consec_5"}',
    consecutiveCreds: 'quota failed: {"access_token":"pubConsec1\n"apiKey":"pubConsec2"}',
    nextObjCred: 'mock_error: {"access_token":"pubObj1\n{"apiKey":"pubObj2"}',
    prefixedObjCred: 'mock_error: {"access_token":"pubPref1\nresponse: {"password":"pubPref2"}',
    commaObjCred: 'mock_error: {"access_token":"pubCom1\n, "access_token":"pubCom2"}',
    nextObjId: 'mock_error: {"accountId":"acctObj1\n{"userId":"userObj2"}',
    multilineCredErr: 'quota failed: {"access_token":"plainMultiCred\n    at refresh',
    truncatedSecretErr: 'auth failed {"access_token":"secret_trunc_99',
  });
  const scrubbedStr = JSON.stringify(scrubbedErr);
  for (const leaked of [
    "acct_private_9",
    "user_private_9",
    "acct_json_7",
    "777888999",
    "plainSynthToken",
    "plainSynthApiKey",
    "plainSynthPass",
    "acct_trunc_42",
    "acct_lf_11",
    "user_crlf_22",
    "acct_esc",
    "acct_multi_a",
    "acct_multi_b",
    "acct_multi_c",
    "pubPem1",
    "pubPem2",
    "pubPem3",
    "acct_after_pem",
    "acct_consec_1",
    "user_consec_2",
    "acct_consec_3",
    "ws_consec_4",
    "user_consec_5",
    "pubConsec1",
    "pubConsec2",
    "pubObj1",
    "pubObj2",
    "pubPref1",
    "pubPref2",
    "pubCom1",
    "pubCom2",
    "acctObj1",
    "userObj2",
    "plainMultiCred",
    "secret_trunc_99",
  ]) {
    assert.ok(!scrubbedStr.includes(leaked), `sanitizePayloadForPublic leaked '${leaked}'`);
  }

  // isCodexRenewal compares Cockpit account IDs case-sensitively
  const renewalActivity = {
    current: { currentId: "AcctA" },
    local: { email: "a@example.com", workspaceAccountId: "ws-a", planType: "team" },
    auth: {
      oauth: true,
      loginAtMs: (now - 120) * 1000,
      refreshedAtMs: (now - 5) * 1000,
      mtimeMs: (now - 5) * 1000,
    },
  };
  assert.equal(
    isCodexRenewal(renewalActivity, null, { observedAtMs: (now - 10) * 1000, fromAccountId: "accta", fromEmail: "a@example.com" }),
    false,
  );
  assert.equal(
    isCodexRenewal(renewalActivity, null, { observedAtMs: (now - 10) * 1000, fromAccountId: "AcctA", fromEmail: "a@example.com" }),
    true,
  );

  // Cross-platform host ancestor protection for cli_only & dynamic platforms without inheriting Grok aliases
  for (const [plat, winExe, posixExe] of [
    ["grok", "grok.exe", "grok"],
    ["codebuddy_cn_cli", "codebuddy.exe", "codebuddy"],
    ["dyncli", "dyncli.exe", "dyncli"],
  ]) {
    const winExeList = collectWindowsProbeExeNames(
      plat,
      { spec: PLATFORM_DESKTOP_SPECS[plat] || {} },
      { desktopExe: "" },
    );
    assert.ok(winExeList.includes(winExe), `Windows probe list for '${plat}' must include '${winExe}'`);
    if (plat === "dyncli") {
      assert.ok(!winExeList.includes("grok.exe"), "dynamic platform must not inherit grok.exe");
    }
    if (plat === "grok") {
      assert.ok(!winExeList.includes("dyncli.exe"), "grok must not include dyncli.exe");
    }
    for (const [hostPlatform, procObj] of [
      ["win32", { pid: 6001, ppid: 1, name: winExe, exe: `C:\\Tools\\${winExe}`, cmd: winExe }],
      ["linux", { pid: 6001, ppid: 1, name: posixExe, exe: `/usr/local/bin/${posixExe}`, cmd: posixExe }],
      ["darwin", { pid: 6001, ppid: 1, name: posixExe, exe: `/opt/homebrew/bin/${posixExe}`, cmd: posixExe }],
    ]) {
      const cliSnap = snapshotPlatformDesktopInstances(
        cockpitHome,
        { platform: plat, desktopExe: "" },
        {
          includeStorePackages: false,
          hostPlatform,
          probeOverride: (launchCfg, probeOpts) => {
            const wanted = new Set(collectWindowsProbeExeNames(plat, launchCfg, probeOpts));
            const processes = hostPlatform === "win32"
              ? [procObj].filter((p) => wanted.has(p.name.toLowerCase()))
              : [procObj];
            return {
              ppidMap: new Map([[9999, 6001], [6001, 1]]),
              ancestorPids: new Set([process.pid, 6001]),
              processes,
              storePackage: null,
              probeError: null,
            };
          },
        },
      );
      assert.equal(cliSnap.callerHostProtected, true, `${plat} on ${hostPlatform} must protect caller host ancestor`);
      assert.deepEqual(cliSnap.protectedHostPids, [6001]);
    }
  }
  // Reverse cross-platform isolation: grok ancestor does NOT protect dyncli, dyncli ancestor does NOT protect grok
  for (const [targetPlat, otherExe] of [["dyncli", "grok.exe"], ["grok", "dyncli.exe"]]) {
    const crossSnap = snapshotPlatformDesktopInstances(
      cockpitHome,
      { platform: targetPlat, desktopExe: "" },
      {
        includeStorePackages: false,
        hostPlatform: "win32",
        probeOverride: () => ({
          ppidMap: new Map([[9999, 6002], [6002, 1]]),
          ancestorPids: new Set([process.pid, 6002]),
          processes: [{ pid: 6002, ppid: 1, name: otherExe, exe: `C:\\Tools\\${otherExe}`, cmd: otherExe }],
          storePackage: null,
          probeError: null,
        }),
      },
    );
    assert.equal(crossSnap.callerHostProtected, false, `${otherExe} ancestor must NOT block ${targetPlat}`);
  }

  // Deterministic zero-timer mixed platform_lock + identity conflict (isolated CODEX_HOME): verify all 3 signals AND 512-char prioritization
  {
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      clearLocalCodexAuth(codexHome);
      const client = { cockpitDir: cockpitHome, wsPort: port, authToken: "test-tok" };
      const mixOpts = {
        platform: "codex",
        subcommand: "switch",
        strategy: "nearest-deadline",
        timeoutMs: 3000,
        observedAtMs: now * 1000,
        currentExhausted: false,
      };
      scenario = {
        accounts: [
          { id: "mix_1", email: "m1@example.com", name: "M1", plan: "team", current: true },
          { id: "mix_2", email: "m2@example.com", name: "M2", plan: "team", current: false },
        ],
        quotas: {
          mix_1: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
          mix_2: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
        },
      };
      const start = readPlatformSwitchActivity(cockpitHome, "codex");
      const snap = await loadPlatformStatus(client, mixOpts);
      const targetRow = snap.rows.find((row) => row.id === "mix_2");
      scenario.accounts[1].plan = "pro";
      const observed = await observeSwitch(client, mixOpts, start, snap, {}, true, targetRow);
      assert.equal(observed?.reason, "external_identity_mismatch");
      for (const sig of ["platform_lock", "source_identity", "identity_unverified"]) {
        assert.ok(observed.switchDetected?.signals?.includes(sig), `deterministic mixed output must include '${sig}'`);
      }
      const bounded = formatBoundedJson(observed, 512);
      assert.ok(bounded.length <= 512, `bounded mixed output exceeded 512 chars: ${bounded.length}`);
      const boundedJson = JSON.parse(bounded);
      assert.equal(boundedJson.reason, "external_identity_mismatch");
      assert.ok(boundedJson.switchDetected?.signals?.[0] !== "platform_lock", "must not mask identity conflict behind platform_lock");
      assert.equal(boundedJson.switchDetected?.signalCount, 3);
      assert.equal(boundedJson.switchDetected?.signalsTruncated, true);

      // Verify 64-char dynamic platform stays <= 512 across longest retained first signals
      for (const leadSig of ["source_identity", "identity_unverified", "summaries.last_used"]) {
        const worst = {
          ...observed,
          platform: "p".repeat(64),
          dryRun: true,
          summaryStale: true,
          switchDetected: {
            ...observed.switchDetected,
            signals: [leadSig, "platform_lock"],
          },
        };
        const worstOut = formatBoundedJson(worst, 512);
        assert.ok(worstOut.length <= 512, `64-char Stage 3 (${leadSig}) exceeded 512 chars: ${worstOut.length}`);
        const worstJson = JSON.parse(worstOut);
        assert.equal(worstJson.summaryStale, true);
        assert.match(worstJson.remediation, /read-only.*continue.*Credits/i);
      }
    } finally {
      clearLocalCodexAuth(codexHome);
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  }
  const grokErrSnap = snapshotPlatformDesktopInstances(
    cockpitHome,
    { platform: "grok", desktopExe: "" },
    {
      includeStorePackages: false,
      probeOverride: () => ({
        ppidMap: new Map(),
        ancestorPids: new Set([process.pid]),
        processes: [],
        storePackage: null,
        probeError: "Simulated grok probe error",
      }),
    },
  );
  assert.equal(grokErrSnap.processProbeError, "Simulated grok probe error");

  if (!runCodexSubprocess) {
    console.log("PASS Test 70: Guard boundaries (in-process subset)");
    return;
  }

  // Real OS process-probe ancestor protection for dynamic platform matching current host runner executable
  const hostDynPlatform = path.basename(process.execPath).toLowerCase().replace(/\.exe$/i, "");
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(hostDynPlatform) && !PLATFORM_DESKTOP_SPECS[hostDynPlatform]) {
    scenario = {
      platforms: [...PLATFORMS, hostDynPlatform],
      accounts: [
        { id: "dyn_a", email: "da@example.com", name: "DA", plan: "pro", current: true },
        { id: "dyn_b", email: "db@example.com", name: "DB", plan: "pro", current: false },
      ],
      quotas: {
        dyn_a: { status: "available", updatedAt: now, data: { remainingPercent: 0, resetAt: now + 3600 } },
        dyn_b: { status: "available", updatedAt: now, data: { remainingPercent: 80, resetAt: now + 3600 } },
      },
    };
    commandTrace = [];
    const dynHost = await runCli(
      ["switch", "--platform", hostDynPlatform, "--ignore-running", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(dynHost.code, 3);
    assert.equal(dynHost.json.reason, "caller_host_session_active");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  }

  // --max-chars 512 preserves creditRiskError=cockpit_omits_client_credit_flags even with resetCreditsAvailable=1
  const rolloutPath = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-70000000-0000-4000-8000-000000000070.jsonl`);
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  scenario = {
    accounts: [
      { id: "codex_r70", email: "r70@example.com", name: "R70", plan: "team", current: true },
      { id: "codex_r70b", email: "r70b@example.com", name: "R70B", plan: "team", current: false },
    ],
    quotas: {
      codex_r70: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, resetCreditsAvailable: 1 } },
      codex_r70b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 } } },
    },
  };
  let r = await runCli(["switch", "--platform", "codex", "--max-chars", "512", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.ok(r.stdout.length <= 512);
  assert.equal(r.json.reason, "sibling_sessions_still_running");
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditRiskError, "cockpit_omits_client_credit_flags");
  assert.ok(!String(r.json.howToRetrieveFull || "").includes("--limit"));

  // credits: null and extraUsage: null must report unknown/credit_flags_unverified instead of clear or omitted
  for (const nullField of [{ credits: null }, { extraUsage: null }]) {
    scenario.quotas.codex_r70 = {
      status: "available",
      updatedAt: now,
      data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, ...nullField },
    };
    r = await runCli(["switch", "--platform", "codex", "--max-chars", "512", "--dry-run"], envBase);
    assert.equal(r.code, 3);
    assert.ok(r.stdout.length <= 512);
    assert.equal(r.json.creditRiskStatus, "unknown");
    assert.equal(r.json.creditRiskError, "credit_flags_unverified");
  }

  // Gate 1 with partial window parse failure + positive weekly window + armed Credits must return unknown (not clear)
  scenario.quotas.codex_r70 = {
    status: "available",
    updatedAt: now,
    data: {
      hourly: { remainingPercent: "invalid" },
      weekly: { remainingPercent: 60, resetAt: now + 86400 },
      credits: { hasCredits: true, balance: 20 },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditRiskError, "current_quota_unverified");

  // Gate 1 with providerUsage: { quotaUnlimited: false } (no windows) returns unknown/current_quota_unverified
  scenario.quotas.codex_r70 = {
    status: "available",
    updatedAt: now,
    data: { providerUsage: { quotaUnlimited: false } },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditRiskError, "current_quota_unverified");

  // Valid JSON auth.json with corrupt tokens or leftover account_id triggers Gate 1 external_identity_changed with zero quota queries
  scenario.quotas.codex_r70 = {
    status: "available",
    updatedAt: now,
    data: {
      hourly: { remainingPercent: 0, resetAt: now + 3600 },
      credits: { hasCredits: false, unlimited: false, balance: 0 },
    },
  };
  for (const badGate1Auth of [
    JSON.stringify({ tokens: { id_token: "invalid-token", access_token: "invalid-token" } }),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "ws-a", id_token: "", access_token: "" } }),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: makeSyntheticJwt(["not-an-object"]), account_id: "ws-a" } }),
  ]) {
    fs.writeFileSync(path.join(codexHome, "auth.json"), badGate1Auth);
    commandTrace = [];
    r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
    assert.equal(r.code, 3);
    assert.equal(r.json.creditRiskStatus, "unknown");
    assert.equal(r.json.creditRiskError, "external_identity_changed");
    assert.ok(!commandTrace.some((c) => c.startsWith("quota:")), "corrupt auth must block Gate 1 before querying quota");
  }
  clearLocalCodexAuth(codexHome);

  // Identity unverified during drain gives explicit identity verification guidance
  scenario.quotas.codex_r70 = {
    status: "available",
    updatedAt: now,
    data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } },
  };
  scenario.accounts[0].current = false;
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditRiskError, "current_account_unidentified");
  assert.match(r.json.remediation, /identity is unverified.*Verify live client account.*otherwise pause and report/i);
  scenario.accounts[0].current = true;
  fs.unlinkSync(rolloutPath);

  // Codex rollout: huge (>120KB) record, oversized (>560KB) record, malformed line after task_complete, recovery, and 300-char public-safe error boundary
  const hugeRollout = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-70000000-0000-4000-8000-000000000071.jsonl`);
  fs.writeFileSync(
    hugeRollout,
    JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n" +
      JSON.stringify({ type: "response_item", payload: { output: "X".repeat(120_000) } }) + "\n",
  );
  commandTrace = [];
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.reason, "sibling_sessions_still_running");
  assert.equal(r.json.drainCheck.clearToSwitch, false);
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  fs.writeFileSync(hugeRollout, JSON.stringify({ type: "response_item", payload: { output: "Y".repeat(560_000) } }) + "\n");
  r = await runCli(["drain-check", "--platform", "codex"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);

  fs.writeFileSync(
    hugeRollout,
    JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n" +
      '{"type":"event_msg","payload":{"type":"task_started"}\n',
  );
  r = await runCli(["drain-check", "--platform", "codex"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);
  assert.equal(r.json.runningSessions[0].lastEvent, "malformed_jsonl_tail");

  fs.appendFileSync(hugeRollout, JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
  r = await runCli(["drain-check", "--platform", "codex"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.clearToSwitch, true);

  // Codex native rollout: error and stream_error with willRetry/will_retry=true keep running even with quota keywords, and each recovers on task_complete
  for (const evType of ["error", "stream_error"]) {
    for (const retryField of [{ willRetry: true }, { will_retry: true }]) {
      fs.writeFileSync(
        hugeRollout,
        JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n" +
          JSON.stringify({ type: "event_msg", payload: { type: evType, message: "usageLimitExceeded", ...retryField } }) + "\n",
      );
      r = await runCli(["drain-check", "--platform", "codex"], envBase);
      assert.equal(r.code, 3, `retryable ${evType} must stay running`);
      assert.equal(r.json.clearToSwitch, false);

      fs.appendFileSync(hugeRollout, JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
      r = await runCli(["drain-check", "--platform", "codex"], envBase);
      assert.equal(r.code, 0, `retryable ${evType} must recover after task_complete`);
      assert.equal(r.json.clearToSwitch, true);
    }
  }

  const boundaryErr = `usageLimitExceeded ${"x".repeat(252)} {"accountId":"acct_private_9"}`;
  fs.writeFileSync(
    hugeRollout,
    JSON.stringify({ type: "event_msg", payload: { type: "error", message: boundaryErr } }) + "\n",
  );
  r = await runCli(["drain-check", "--platform", "codex", "--public-safe"], envBase);
  assert.equal(r.code, 0);
  assert.ok(!r.stdout.includes("acct_private_9"), "public-safe must sanitize rollout error before 300-char slice");
  fs.unlinkSync(hugeRollout);

  // Claude session log: malformed trailing line after terminal assistant message blocks, subsequent terminal recovers
  const claudeLog = path.join(claudeProjectsDir, "session-hardening-test.jsonl");
  fs.writeFileSync(
    claudeLog,
    JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn" } }) + "\n" + '{"type":"user"\n',
  );
  r = await runCli(["drain-check", "--platform", "claude_manager"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);
  fs.appendFileSync(claudeLog, JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn" } }) + "\n");
  r = await runCli(["drain-check", "--platform", "claude_manager"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.clearToSwitch, true);
  fs.unlinkSync(claudeLog);

  // Internal OAuth auth.json conflicts (workspace mismatch, user_id conflict behind matching chatgpt_user_id, and top-level access_token email mismatch) with older mtime block Gate 1 (zero quota calls) and switch (zero writes)
  const conflictAuthPath = path.join(codexHome, "auth.json");
  const pastTime = now - 600;
  scenario = {
    accounts: [
      { id: "codex_r70", email: "r70@example.com", workspaceAccountId: "ws-a", name: "R70", plan: "team", current: true },
      { id: "codex_r70b", email: "r70b@example.com", workspaceAccountId: "ws-other", name: "R70B", plan: "team", current: false },
    ],
    quotas: {
      codex_r70: {
        status: "available",
        updatedAt: now,
        data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: false, unlimited: false, balance: 0 } },
      },
      codex_r70b: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 } } },
    },
  };
  const conflictAuthPayloads = [
    {
      label: "workspace-mismatch",
      body: {
        auth_mode: "chatgpt",
        tokens: {
          account_id: "ws-a",
          id_token: makeSyntheticJwt({
            email: "r70@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-conflict", chatgpt_account_id: "ws-b" },
          }),
          access_token: makeSyntheticJwt({
            email: "r70@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-conflict", chatgpt_account_id: "ws-b" },
          }),
        },
      },
    },
    {
      label: "user_id-alias-conflict",
      body: {
        auth_mode: "chatgpt",
        tokens: {
          account_id: "ws-a",
          id_token: makeSyntheticJwt({
            email: "r70@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-a", user_id: "user-a", chatgpt_account_id: "ws-a" },
          }),
          access_token: makeSyntheticJwt({
            email: "r70@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-a", user_id: "user-b", chatgpt_account_id: "ws-a" },
          }),
        },
      },
    },
    {
      label: "access-top-email-conflict",
      body: {
        auth_mode: "chatgpt",
        tokens: {
          account_id: "ws-a",
          id_token: makeSyntheticJwt({
            email: "r70@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-a", chatgpt_account_id: "ws-a" },
          }),
          access_token: makeSyntheticJwt({
            email: "other@example.com",
            "https://api.openai.com/auth": { chatgpt_plan_type: "team", chatgpt_user_id: "user-a", chatgpt_account_id: "ws-a" },
          }),
        },
      },
    },
  ];
  for (const { label, body } of conflictAuthPayloads) {
    fs.writeFileSync(conflictAuthPath, JSON.stringify(body));
    fs.utimesSync(conflictAuthPath, pastTime, pastTime);
    fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
    commandTrace = [];
    r = await runCli(["switch", "--platform", "codex", "--from-workspace-id", "ws-a", "--dry-run"], envBase);
    assert.equal(r.code, 3, `${label} must block Gate 1`);
    assert.equal(r.json.creditRiskStatus, "unknown");
    assert.equal(r.json.creditRiskError, "external_identity_changed");
    assert.ok(!commandTrace.some((c) => c.startsWith("quota:")), `${label} must stop Gate 1 before quota read`);
    fs.unlinkSync(rolloutPath);

    commandTrace = [];
    r = await runCli(
      ["switch", "--platform", "codex", "--from-workspace-id", "ws-a", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(r.code, 1, `${label} must block switch`);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), `${label} must issue zero writes`);
  }
  clearLocalCodexAuth(codexHome);

  // Corrupt, identity-empty, array-JWT, or leftover-account_id auth.json present before startup blocks write (zero writes), valid API key stays allowed
  for (const badAuth of [
    "{corrupt-json",
    JSON.stringify({ tokens: { id_token: "invalid-token", access_token: "invalid-token" } }),
    JSON.stringify({ tokens: {} }),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: "ws-a", id_token: "", access_token: "" } }),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { id_token: makeSyntheticJwt(["not-an-object"]), account_id: "ws-a" } }),
  ]) {
    fs.writeFileSync(path.join(codexHome, "auth.json"), badAuth);
    commandTrace = [];
    r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
    assert.equal(r.code, 1);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  }
  fs.writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-synthetic-apikey-0000000000000000" }),
  );
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.wouldSwitchTo?.id, "codex_r70b");
  clearLocalCodexAuth(codexHome);

  // Case-only differing receipt accountId and unmatched --from-account-id without current marker both fail closed
  scenario = {
    accounts: [
      { id: "AcctSrc", email: "src@example.com", name: "Src", plan: "team", current: true },
      { id: "AcctDst", email: "dst@example.com", name: "Dst", plan: "team", current: false },
    ],
    quotas: {
      AcctSrc: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      AcctDst: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 } } },
    },
    switchReceipt: { effect: "client_credentials_applied", accountId: "acctdst" },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1);
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  assert.equal(r.json.postSwitchSyncHint, undefined);
  scenario.switchReceipt = undefined;

  scenario.accounts[0].current = false;
  for (const unmatchedArgs of [
    ["--from-account-id", "acctsrc"],
    ["--from-email", "missing@example.com"],
    ["--from-workspace-id", "ws-missing"],
    ["--from-email", "missing@example.com", "--from-workspace-id", "ws-missing"],
    ["--from-email", "missing@example.com", "--from-workspace-id", "ws-missing", "--to", "AcctDst"],
  ]) {
    commandTrace = [];
    r = await runCli(
      ["switch", "--platform", "codex", ...unmatchedArgs, "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(r.code, 1, `unmatched source (${unmatchedArgs.join(" ")}) must fail closed`);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), "unmatched source must issue zero writes");
  }

  // Unrecognized quota status ("pending") with positive window blocks auto selection
  scenario = {
    accounts: [
      { id: "codex_source", email: "source@example.com", name: "Source", plan: "team", current: true },
      { id: "codex_pending", email: "pending@example.com", name: "Pending", plan: "team", current: false },
    ],
    quotas: {
      codex_source: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_pending: { status: "pending", updatedAt: now, data: { hourly: { remainingPercent: 90, resetAt: now + 3600 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");

  // --mcp-log-dir handles top-level events, willRetry errors, recovery, and malformed tails
  const mcpDir = path.join(tmpDir, "mcp_top_level_logs");
  fs.mkdirSync(path.join(mcpDir, "th-done"), { recursive: true });
  const mcpDoneFile = path.join(mcpDir, "th-done", "turn-1.jsonl");
  fs.writeFileSync(
    mcpDoneFile,
    JSON.stringify({ method: "turn/started" }) + "\n" + JSON.stringify({ method: "turn/completed" }) + "\n",
  );
  r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", mcpDir], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.clearToSwitch, true);

  // Full 4x2 retry matrix across row / row.data / row.params / row.data.params × willRetry / will_retry, each verifying recovery on turn/completed
  const mcpRetryFile = path.join(mcpDir, "th-done", "turn-1.jsonl");
  const quotaErrObj = { error: { codexErrorInfo: "usageLimitExceeded", message: "limit" } };
  const mcpRetryCases = [];
  for (const key of ["willRetry", "will_retry"]) {
    mcpRetryCases.push(
      { method: "error", [key]: true, params: quotaErrObj },
      { data: { method: "error", [key]: true, params: quotaErrObj } },
      { method: "error", params: { [key]: true, ...quotaErrObj } },
      { data: { method: "error", params: { [key]: true, ...quotaErrObj } } },
    );
  }
  for (const errObj of mcpRetryCases) {
    fs.writeFileSync(mcpRetryFile, JSON.stringify({ data: { method: "turn/started" } }) + "\n" + JSON.stringify(errObj) + "\n");
    r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", mcpDir], envBase);
    assert.equal(r.code, 3, `bridge retry case must stay running: ${JSON.stringify(errObj)}`);
    assert.equal(r.json.clearToSwitch, false);

    fs.appendFileSync(mcpRetryFile, JSON.stringify({ data: { method: "turn/completed" } }) + "\n");
    r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", mcpDir], envBase);
    assert.equal(r.code, 0, `bridge retry case must recover after turn/completed: ${JSON.stringify(errObj)}`);
    assert.equal(r.json.clearToSwitch, true);
  }

  fs.appendFileSync(mcpRetryFile, '{"method":"turn/started"\n');
  r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", mcpDir], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);

  fs.writeFileSync(
    mcpRetryFile,
    JSON.stringify({ method: "turn/started" }) + "\n" + JSON.stringify({ method: "turn/completed" }) + "\n",
  );
  fs.mkdirSync(path.join(mcpDir, "th-unknown"), { recursive: true });
  fs.writeFileSync(path.join(mcpDir, "th-unknown", "turn-2.jsonl"), JSON.stringify({ method: "custom/progress" }) + "\n");
  r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", mcpDir], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.clearToSwitch, false);

  // Max-length 64-char dynamic platform + dryRun + external_identity_mismatch + multi-signal + summaryStale stays strictly <= 512 stdout chars
  const longPlat = "p".repeat(64);
  scenario = {
    platforms: [...PLATFORMS, longPlat],
    accounts: [
      { id: "lp_1", email: "lp1@example.com", name: "LP1", plan: "team", current: true },
      { id: "lp_2", email: "lp2@example.com", name: "LP2", plan: "team", current: true },
    ],
    quotas: {
      lp_1: { status: "STALE", updatedAt: now, data: { remainingPercent: 0, resetAt: now + 3600 } },
      lp_2: { status: "available", updatedAt: now, data: { remainingPercent: 80, resetAt: now + 3600 } },
    },
  };
  r = await runCli(
    ["switch", "--platform", longPlat, "--ignore-running", "--from-account-id", "lp_other", "--max-chars", "512", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1);
  assert.ok(r.stdout.length <= 512, `64-char platform Stage 3 stdout exceeded 512 chars: ${r.stdout.length}`);
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.summaryStale, true);
  assert.ok(r.json.switchDetected?.signalCount >= 2);
  assert.equal(r.json.switchDetected?.signalsTruncated, true);
  assert.match(r.json.remediation, /read-only.*continue.*Credits/i);
  assert.match(r.json.remediation, /do not re-switch/i);

  // Empty/unverified providerUsage without windows yields quota_status_unverified instead of credit-only no_usable_accounts
  scenario = {
    accounts: [
      { id: "codex_pu0", email: "pu0@example.com", name: "PU0", plan: "team", current: true },
      { id: "codex_pu1", email: "pu1@example.com", name: "PU1", plan: "team", current: false },
    ],
    quotas: {
      codex_pu0: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
      codex_pu1: { status: "available", updatedAt: now, data: { providerUsage: { quotaUnlimited: false } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");

  // windowParseError blocks full-pool Credit confirmation, excludes broken rows from accountsWithCreditsOnly, blocks --to --force-current, and still surfaces Gate 1 burn warning under --current-exhausted
  for (const brokenData of [
    { hourly: { remainingPercent: "invalid" }, credits: { hasCredits: true, balance: 20 } },
    { hourly: { remainingPercent: "invalid" }, weekly: { remainingPercent: 0, resetAt: now + 86400 }, credits: { hasCredits: true, balance: 20 } },
    { hourly: { remainingPercent: "invalid" }, resetCreditsAvailable: 2 },
  ]) {
    scenario = {
      accounts: [
        { id: "codex_wp0", email: "wp0@example.com", name: "WP0", plan: "team", current: true },
        { id: "codex_wp1", email: "wp1@example.com", name: "WP1", plan: "team", current: false },
      ],
      quotas: {
        codex_wp0: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 } } },
        codex_wp1: { status: "available", updatedAt: now, data: brokenData },
      },
    };
    r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
    assert.equal(r.code, 2);
    assert.equal(r.json.reason, "quota_status_unverified");
    assert.equal(r.json.creditConfirmationRequired, false);
    assert.equal(r.json.accountsWithCreditsOnly, undefined, "broken window account must not appear in accountsWithCreditsOnly");

    commandTrace = [];
    r = await runCli(
      ["switch", "--platform", "codex", "--to", "codex_wp1", "--force-current", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(r.code, 2);
    assert.equal(r.json.reason, "explicit_target_unusable");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), "windowParseError target must issue zero writes even with --force-current");
  }

  // Gate 1 prioritizes armed burn warning when --current-exhausted + armed Credits coincide with a malformed window
  scenario = {
    accounts: [
      { id: "codex_wp_armed", email: "wpa@example.com", name: "WPA", plan: "team", current: true },
      { id: "codex_wp_other", email: "wpb@example.com", name: "WPB", plan: "team", current: false },
    ],
    quotas: {
      codex_wp_armed: {
        status: "available",
        updatedAt: now,
        data: { hourly: { remainingPercent: "invalid" }, credits: { hasCredits: true, balance: 20 } },
      },
      codex_wp_other: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 80, resetAt: now + 3600 } } },
    },
  };
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  r = await runCli(["switch", "--platform", "codex", "--current-exhausted", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "armed");
  assert.equal(r.json.creditBurnWarning, true);
  assert.equal(r.json.currentAccountExtraCredits?.burnRiskActive, true);
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown");
  assert.equal(r.json.creditRiskError, "current_quota_unverified");
  fs.unlinkSync(rolloutPath);

  for (const [plat, badTargetData, exhaustedData] of [
    [
      "github-copilot",
      { windows: { chat: { remainingPercent: "invalid", remaining: 1, entitlement: 10 } }, credits: { hasCredits: true, balance: 10 } },
      { windows: { chat: { remainingPercent: 0 } } },
    ],
    [
      "kiro",
      { credits: { usedPercent: "invalid", remaining: 5, total: 10 }, bonus: { hasCredits: true, balance: 10 } },
      { credits: { usedPercent: 100 } },
    ],
    [
      "qoder",
      { credits: { usedPercent: "invalid", remaining: 5, total: 10 }, bonus: { hasCredits: true, balance: 10 } },
      { credits: { usedPercent: 100 } },
    ],
  ]) {
    scenario = {
      accounts: [
        { id: `${plat}_0`, email: "x0@example.com", name: "X0", plan: "pro", current: true },
        { id: `${plat}_1`, email: "x1@example.com", name: "X1", plan: "pro", current: false },
      ],
      quotas: {
        [`${plat}_0`]: { status: "available", updatedAt: now, data: exhaustedData },
        [`${plat}_1`]: { status: "available", updatedAt: now, data: badTargetData },
      },
    };
    r = await runCli(["switch", "--platform", plat, "--ignore-running", "--dry-run"], envBase);
    assert.equal(r.code, 2, `${plat} malformed window must block auto selection`);
    assert.equal(r.json.reason, "quota_status_unverified");

    commandTrace = [];
    r = await runCli(
      ["switch", "--platform", plat, "--ignore-running", "--to", `${plat}_1`, "--force-current", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(r.code, 2, `${plat} malformed window must block forced --to`);
    assert.equal(r.json.reason, "explicit_target_unusable");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

    // Gate 1 on malformed current window returns unknown (tested via peekCurrentAccountRiskForGate1)
    scenario.accounts[0].current = false;
    scenario.accounts[1].current = true;
    const gate1Risk = await peekCurrentAccountRiskForGate1(
      { cockpitDir: cockpitHome, wsPort: port, authToken: "test-tok" },
      { platform: plat, timeoutMs: 3000, currentExhausted: false },
    );
    assert.equal(gate1Risk.status, "unknown", `${plat} Gate 1 malformed window must return unknown`);
    assert.equal(gate1Risk.reason, "current_quota_unverified");
  }

  // Forbidden target with original credits or extra_usage alias MUST set accountForbidden=true and be rejected even with --to --force-current (zero writes)
  for (const creditPayload of [
    { credits: { hasCredits: true, balance: 20 } },
    { extra_usage: { enabled: true, remaining: 20 } },
  ]) {
    const agForbEval = evaluatePlatformQuota(
      "antigravity",
      {
        status: "available",
        updatedAt: now,
        data: { forbidden: true, models: [{ name: "gemini-5h", remainingPercent: 80 }], ...creditPayload },
      },
      now,
    );
    assert.equal(agForbEval.accountForbidden, true, "antigravity forbidden account must set accountForbidden=true");
    assert.equal(agForbEval.usable, false);
    assert.equal(agForbEval.extraCredits.actionable, true);

    scenario = {
      accounts: [
        { id: "fb_0", email: "fb0@example.com", name: "FB0", plan: "pro", current: true },
        { id: "fb_1", email: "fb1@example.com", name: "FB1", plan: "pro", current: false },
      ],
      quotas: {
        fb_0: { status: "available", updatedAt: now, data: { remainingPercent: 0, resetAt: now + 3600 } },
        fb_1: {
          status: "available",
          updatedAt: now,
          data: { forbidden: true, remainingPercent: 80, ...creditPayload },
        },
      },
    };
    commandTrace = [];
    r = await runCli(
      ["switch", "--platform", "grok", "--ignore-running", "--to", "fb_1", "--force-current", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(r.code, 2, "forbidden target must be rejected under --force-current");
    assert.equal(r.json.reason, "explicit_target_unusable");
    assert.equal(r.json.targetAccount?.accountForbidden, true);
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), "forbidden target must issue zero writes");
  }

  // Grok and dynamic platforms: malformed packages container or elements alongside healthy summary fields block auto selection & forced --to (zero writes)
  for (const plat of ["grok", "dyncli"]) {
    for (const badPkgData of [
      { remainingPercent: 80, packages: "invalid" },
      { usedPercent: 20, packages: [null] },
      { remaining: 4, total: 5, packages: [true] },
    ]) {
      const ev = evaluatePlatformQuota(plat, { status: "available", updatedAt: now, data: badPkgData }, now);
      assert.equal(ev.usable, false, `${plat} malformed packages alongside summary must not be usable`);
      assert.equal(ev.windowParseError, true, `${plat} malformed packages alongside summary must set windowParseError`);

      scenario = {
        platforms: [...PLATFORMS, "dyncli"],
        accounts: [
          { id: `${plat}_p0`, email: "gp0@example.com", name: "GP0", plan: "pro", current: true },
          { id: `${plat}_p1`, email: "gp1@example.com", name: "GP1", plan: "pro", current: false },
        ],
        quotas: {
          [`${plat}_p0`]: { status: "available", updatedAt: now, data: { remainingPercent: 0, resetAt: now + 3600 } },
          [`${plat}_p1`]: { status: "available", updatedAt: now, data: { ...badPkgData, extra_usage: { enabled: true, remaining: 10 } } },
        },
      };
      r = await runCli(["switch", "--platform", plat, "--ignore-running", "--dry-run"], envBase);
      assert.equal(r.code, 2, `${plat} malformed packages must block auto selection`);
      assert.equal(r.json.reason, "quota_status_unverified");

      commandTrace = [];
      r = await runCli(
        ["switch", "--platform", plat, "--ignore-running", "--to", `${plat}_p1`, "--force-current", "--no-restart-instances", "--allow-switch"],
        envBase,
      );
      assert.equal(r.code, 2, `${plat} malformed packages must block forced --to`);
      assert.equal(r.json.reason, "explicit_target_unusable");
      assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), `${plat} malformed packages must issue zero writes`);
    }
  }

  console.log("PASS Test 70: Guard boundaries (truncation, drain tail, CLI host guard, corrupt auth, ID case, unknown status, embedded JSON redaction, top-level bridge logs)");
}

async function testCockpitV169Adaptation(runFullCodexCli = true) {
  // Test 71: Cockpit-Tools v1.6.9 protocol adaptation, receipt effects, new schemas, root JSON indexes, and CODEX_PROCESS_PROBE_FAILED recovery
  // 71a: isValidSwitchReceipt accepts v1.6.9 client_started / cli_launch_dispatched / account_profile_prepared and rejects failures/mismatches
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: "c2", effect: "client_credentials_applied", warnings: [] }, "codex", "c2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: "c2", effect: "client_started", warnings: [] }, "codex", "c2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: "c2", effect: "cli_launch_dispatched", warnings: [] }, "codex", "c2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "t3code", accountId: "t2", effect: "client_started", warnings: [] }, "t3code", "t2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "windsurf", accountId: "w2", effect: "client_started", warnings: [] }, "windsurf", "w2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "grok", accountId: "g2", effect: "account_profile_prepared", warnings: [] }, "grok", "g2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "qoder_cn", accountId: "q2", effect: "cli_launch_dispatched", warnings: [] }, "qoder_cn", "q2"), true);
  assert.equal(isValidSwitchReceipt({ platform: "t3code", accountId: "t2", effect: "failed", warnings: [] }, "t3code", "t2"), false);
  assert.equal(isValidSwitchReceipt({ platform: "t3code", accountId: "wrong", effect: "client_started" }, "t3code", "t2"), false);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: "c2", effect: "unknown" }, "codex", "c2"), false);

  // 71b: v1.6.9 quota schema updates (gemini_desktop, t3code, codex quotaRemaining, windsurf overageBalanceMicros/flowCredits/windows, workbuddy addon/summary, codebuddy_cn rateLimit/unlimited)
  const gdRatio = evaluatePlatformQuota(
    "gemini_desktop",
    {
      status: "available",
      updatedAt: now,
      data: {
        fiveHour: { remaining: 0, cap: 100, resetAt: now + 3600 },
        weekly: { usedPercent: 40, resetAt: now + 86400 },
        overageCreditsRemaining: 15.5,
      },
    },
    now,
  );
  assert.equal(gdRatio.usable, false);
  assert.equal(gdRatio.includedQuotaExhausted, true);
  assert.equal(gdRatio.creditProtectionTriggered, true);
  assert.equal(gdRatio.extraCredits.autoFallbackRisk, true);
  assert.equal(gdRatio.extraCredits.burnRiskActive, true);

  const gdClear = evaluatePlatformQuota(
    "gemini_desktop",
    {
      status: "available",
      updatedAt: now,
      data: {
        fiveHour: { usedPercent: 20, resetAt: now + 3600 },
        overageCreditsRemaining: 0,
      },
    },
    now,
  );
  assert.equal(gdClear.usable, true);
  assert.equal(gdClear.extraCredits.actionable, false);
  assert.equal(gdClear.extraCredits.autoFallbackRisk, false);

  const codexProviderRem = evaluatePlatformQuota(
    "codex",
    { status: "available", updatedAt: now, data: { providerUsage: { quotaRemaining: 12.5, quotaLimit: 50 } } },
    now,
  );
  assert.equal(codexProviderRem.usable, false);
  assert.equal(codexProviderRem.creditOnly, true);
  assert.equal(codexProviderRem.extraCredits.actionable, true);
  assert.equal(codexProviderRem.extraCredits.autoFallbackRisk, true);

  const codexProviderDepleted = evaluatePlatformQuota(
    "codex",
    { status: "available", updatedAt: now, data: { providerUsage: { quotaLimit: 50, quotaUsed: 50 } } },
    now,
  );
  assert.equal(codexProviderDepleted.usable, false);
  assert.equal(codexProviderDepleted.creditOnly, true);
  assert.equal(codexProviderDepleted.extraCredits.actionable, false);

  const wsOverage = evaluatePlatformQuota(
    "windsurf",
    {
      status: "available",
      updatedAt: now,
      data: {
        plan: {
          promptCredits: { total: 500, used: 500 },
          flowCredits: { total: 100, used: 20 },
          overageBalanceMicros: 500_000,
        },
        resetDate: now + 3600,
      },
    },
    now,
  );
  assert.equal(wsOverage.usable, false);
  assert.equal(wsOverage.includedQuotaExhausted, true);
  assert.equal(wsOverage.creditProtectionTriggered, true);
  assert.equal(wsOverage.extraCredits.autoFallbackRisk, true);

  const wsFallbackWin = evaluatePlatformQuota(
    "windsurf",
    {
      status: "available",
      updatedAt: now,
      data: { windows: { chat: { remainingPercent: 65 } }, resetDate: now + 3600 },
    },
    now,
  );
  assert.equal(wsFallbackWin.usable, true);

  const wbAddon = evaluatePlatformQuota(
    "workbuddy",
    {
      status: "available",
      updatedAt: now,
      data: {
        remainingCredits: 44,
        packages: [
          { name: "planBase", group: "planBase", total: 3000, remaining: 0, resetAtMs: (now + 3600) * 1000 },
          { name: "addon", group: "addon", total: 100, remaining: 44, expiresAtMs: (now + 86400) * 1000 },
        ],
      },
    },
    now,
  );
  assert.equal(wbAddon.usable, false);
  assert.equal(wbAddon.includedQuotaExhausted, true);
  assert.equal(wbAddon.creditProtectionTriggered, true);
  assert.equal(wbAddon.extraCredits.autoFallbackRisk, true);

  const wbAddonOnly = evaluatePlatformQuota(
    "workbuddy",
    {
      status: "available",
      updatedAt: now,
      data: {
        remainingCredits: 44,
        packages: [{ name: "addon", group: "addon", total: 100, remaining: 44 }],
      },
    },
    now,
  );
  assert.equal(wbAddonOnly.usable, false);
  assert.equal(wbAddonOnly.creditOnly, true);

  const wbSummaryZero = evaluatePlatformQuota(
    "workbuddy",
    { status: "available", updatedAt: now, data: { remainingCredits: 0, packages: [] } },
    now,
  );
  assert.equal(wbSummaryZero.usable, false);
  assert.equal(wbSummaryZero.includedQuotaExhausted, true);

  const cbUnlimited = evaluatePlatformQuota(
    "codebuddy_cn",
    {
      status: "available",
      updatedAt: now,
      data: { unlimited: true, packages: [{ name: "pro", unlimited: true }] },
    },
    now,
  );
  assert.equal(cbUnlimited.usable, true);

  const cbRateLimited = evaluatePlatformQuota(
    "codebuddy_cn",
    {
      quota: {
        status: "available",
        updatedAt: now,
        data: { remainingCredits: 100, packages: [{ name: "pro", total: 100, remaining: 100 }] },
      },
      rateLimit: { status: "rate_limited", entries: [{ status: "rate_limited", resetAtMs: (now + 1800) * 1000 }] },
    },
    now,
  );
  assert.equal(cbRateLimited.usable, false);
  assert.equal(cbRateLimited.rateLimited, true);

  const t3ZeroRem = evaluatePlatformQuota(
    "t3code",
    { status: "available", updatedAt: now, data: { remaining: 0, resetAt: now + 3600 } },
    now,
  );
  assert.equal(t3ZeroRem.usable, false);
  assert.equal(t3ZeroRem.includedQuotaExhausted, true);

  // 71c: Root JSON index files (t3code_accounts.json & gemini_desktop_accounts.json)
  const rootIdxDir = fs.mkdtempSync(path.join(tmpDir, "root-idx-"));
  fs.writeFileSync(path.join(rootIdxDir, "t3code_accounts.json"), JSON.stringify({ current_account_id: "t3_active_1" }));
  fs.writeFileSync(path.join(rootIdxDir, "gemini_desktop_accounts.json"), JSON.stringify({ schema_version: 1, current_account_id: "gd_active_1", accounts: {} }));
  const t3Act = readPlatformSwitchActivity(rootIdxDir, "t3code");
  const gdAct = readPlatformSwitchActivity(rootIdxDir, "gemini_desktop");
  assert.equal(t3Act.current.currentId, "t3_active_1");
  assert.equal(t3Act.current.source, "t3code_accounts.json");
  assert.equal(gdAct.current.currentId, "gd_active_1");
  assert.equal(gdAct.current.source, "gemini_desktop_accounts.json");

  // 71d: server.json automation_features parsing via platforms --live
  const serverJsonPath = path.join(cockpitHome, "server.json");
  const origServerJson = fs.readFileSync(serverJsonPath, "utf8");
  try {
    fs.writeFileSync(
      serverJsonPath,
      JSON.stringify({
        ws_port: port,
        version: "1.6.9",
        pid: process.pid,
        auth_token: "test-tok",
        automation_version: 1,
        automation_features: ["client_actions_v1", "pelican_tests_v1"],
        automation_switch_targets: ["codebuddy_cn_cli"],
        automation_query_targets: ["codebuddy_cn_cli"],
      }),
    );
    const liveRes = await runCli(["platforms", "--live"], envBase);
    assert.equal(liveRes.code, 0);
    assert.equal(liveRes.json.appVersion, "1.6.9");
    assert.deepEqual(liveRes.json.automationFeatures, ["client_actions_v1", "pelican_tests_v1"]);
  } finally {
    fs.writeFileSync(serverJsonPath, origServerJson);
  }

  // 71e: v1.6.9 native client_started receipt succeeds end-to-end on t3code & grok (account_profile_prepared)
  for (const [plat, eff] of [["t3code", "client_started"], ["grok", "account_profile_prepared"]]) {
    scenario = {
      accounts: [
        { id: `${plat}_a`, email: "a@example.com", name: "A", plan: "pro", current: true },
        { id: `${plat}_b`, email: "b@example.com", name: "B", plan: "pro", current: false },
      ],
      quotas: {
        [`${plat}_a`]: buildSampleQuotaForPlatform(plat, "exhausted", now),
        [`${plat}_b`]: buildSampleQuotaForPlatform(plat, "healthy", now),
      },
      switchReceipt: { platform: plat, accountId: `${plat}_b`, effect: eff, warnings: [] },
    };
    const res = await runCli(
      ["switch", "--platform", plat, "--ignore-running", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(res.code, 0, `${plat} with effect=${eff} must succeed`);
    assert.equal(res.json.switched, true);
    assert.equal(res.json.cockpitReceipt?.effect, eff);
  }

  // 71f: switch_busy maps to external_switch_detected (cockpit_switch_busy) with zero retries
  {
    let switchCalls = 0;
    scenario = {
      accounts: [
        { id: "grok_busy_a", email: "a@example.com", name: "A", plan: "pro", current: true },
        { id: "grok_busy_b", email: "b@example.com", name: "B", plan: "pro", current: false },
      ],
      quotas: {
        grok_busy_a: buildSampleQuotaForPlatform("grok", "exhausted", now),
        grok_busy_b: buildSampleQuotaForPlatform("grok", "healthy", now),
      },
      onSwitch: () => {
        switchCalls += 1;
        const err = new Error("Another account switch is already in progress.");
        err.code = "switch_busy";
        throw err;
      },
    };
    const res = await runCli(
      ["switch", "--platform", "grok", "--ignore-running", "--no-restart-instances", "--allow-switch"],
      envBase,
    );
    assert.equal(res.code, 1);
    assert.equal(res.json.switched, false);
    assert.equal(res.json.reason, "external_switch_detected");
    assert.deepEqual(res.json.switchDetected?.signals, ["cockpit_switch_busy"]);
    assert.equal(switchCalls, 1, "switch_busy must never retry");
  }

  if (runFullCodexCli) {
    // 71g: Transient CODEX_PROCESS_PROBE_FAILED with verified zero write retries and succeeds on attempt 2
    clearLocalCodexAuth(codexHome);
    writeLocalCodexAuth(codexHome, {
      email: "probe-a@example.com",
      planType: "plus",
      userId: "user-probe-a",
      workspaceAccountId: "00000000-0000-4000-8000-000000000711",
    });
    const authObservedMs = Date.now() + 50;
    await delay(80);
    let probeAttempts = 0;
    scenario = {
      accounts: [
        { id: "codex_probe_a", email: "probe-a@example.com", name: "PA", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000711", current: true },
        { id: "codex_probe_b", email: "probe-b@example.com", name: "PB", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000712", current: false },
      ],
      quotas: {
        codex_probe_a: buildSampleQuotaForPlatform("codex", "exhausted", now),
        codex_probe_b: buildSampleQuotaForPlatform("codex", "healthy", now),
      },
      onSwitch: (cmd) => {
        probeAttempts += 1;
        if (probeAttempts === 1) {
          const err = new Error("Cockpit Tools failed to complete operation");
          err.code = "CODEX_PROCESS_PROBE_FAILED";
          throw err;
        }
        return { platform: "codex", accountId: cmd.accountId, effect: "client_credentials_applied", warnings: [] };
      },
    };
    let r = await runCli(
      [
        "switch",
        "--platform",
        "codex",
        "--observed-at",
        String(authObservedMs),
        "--from-email",
        "probe-a@example.com",
        "--from-workspace-id",
        "00000000-0000-4000-8000-000000000711",
        "--no-restart-instances",
        "--allow-switch",
      ],
      envBase,
    );
    assert.equal(r.code, 0, r.raw);
    assert.equal(r.json.switched, true);
    assert.equal(r.json.switchProbeRetries, 1);
    assert.equal(probeAttempts, 2);

    // 71h: Persistent CODEX_PROCESS_PROBE_FAILED exhausts bounded retries (3 total attempts) and fails cleanly with exit 3 + writeConfirmedAbsent:true
    probeAttempts = 0;
    scenario.onSwitch = () => {
      probeAttempts += 1;
      const err = new Error("Cockpit Tools failed to complete operation");
      err.code = "CODEX_PROCESS_PROBE_FAILED";
      throw err;
    };
    r = await runCli(
      [
        "switch",
        "--platform",
        "codex",
        "--observed-at",
        String(authObservedMs),
        "--from-email",
        "probe-a@example.com",
        "--from-workspace-id",
        "00000000-0000-4000-8000-000000000711",
        "--no-restart-instances",
        "--max-chars",
        "512",
        "--allow-switch",
      ],
      envBase,
    );
    assert.equal(r.code, 3, r.raw);
    assert.equal(r.json.switched, false);
    assert.equal(r.json.reason, "codex_process_probe_failed");
    assert.equal(r.json.writeConfirmedAbsent, true);
    assert.equal(r.json.switchProbeRetries, 2);
    assert.equal(probeAttempts, 3);
    assert.ok(r.raw.length <= 512, "tight --max-chars 512 must stay within budget");
    assert.ok(typeof r.json.remediation === "string" && r.json.remediation.length > 0);

    // 71i: CODEX_PROCESS_PROBE_FAILED WITH concurrent auth.json write MUST NOT retry (fails closed as switch_receipt_unconfirmed)
    probeAttempts = 0;
    scenario.onSwitch = () => {
      probeAttempts += 1;
      writeLocalCodexAuth(codexHome, {
        email: "probe-b@example.com",
        planType: "plus",
        userId: "user-probe-b",
        workspaceAccountId: "00000000-0000-4000-8000-000000000712",
      });
      const err = new Error("Cockpit Tools failed to complete operation");
      err.code = "CODEX_PROCESS_PROBE_FAILED";
      throw err;
    };
    r = await runCli(
      [
        "switch",
        "--platform",
        "codex",
        "--observed-at",
        String(authObservedMs),
        "--from-email",
        "probe-a@example.com",
        "--from-workspace-id",
        "00000000-0000-4000-8000-000000000711",
        "--no-restart-instances",
        "--allow-switch",
      ],
      envBase,
    );
    assert.equal(r.code, 1, r.raw);
    assert.equal(r.json.switched, false);
    assert.equal(r.json.reason, "switch_receipt_unconfirmed");
    assert.equal(probeAttempts, 1, "mutated auth.json during probe failure must abort retries immediately");

    // 71j: CODEX_SWITCH_AUTH_REQUIRED with zero write returns target_reauth_required without retrying
    writeLocalCodexAuth(codexHome, {
      email: "probe-a@example.com",
      planType: "plus",
      userId: "user-probe-a",
      workspaceAccountId: "00000000-0000-4000-8000-000000000711",
    });
    const reauthObservedMs = Date.now() + 50;
    await delay(80);
    probeAttempts = 0;
    scenario.onSwitch = () => {
      probeAttempts += 1;
      const err = new Error("Re-authorization required");
      err.code = "CODEX_SWITCH_AUTH_REQUIRED";
      throw err;
    };
    r = await runCli(
      [
        "switch",
        "--platform",
        "codex",
        "--observed-at",
        String(reauthObservedMs),
        "--from-email",
        "probe-a@example.com",
        "--from-workspace-id",
        "00000000-0000-4000-8000-000000000711",
        "--no-restart-instances",
        "--allow-switch",
      ],
      envBase,
    );
    assert.equal(r.code, 1, r.raw);
    assert.equal(r.json.switched, false);
    assert.equal(r.json.reason, "target_reauth_required");
    assert.equal(r.json.writeConfirmedAbsent, true);
    assert.equal(probeAttempts, 1);

    // 71k: External switch occurring between attempt 1 probe failure and retry aborts retry and fails closed as switch_receipt_unconfirmed
    probeAttempts = 0;
    let listCallsAfterErr = 0;
    scenario = {
      accounts: [
        { id: "codex_probe_a", email: "probe-a@example.com", name: "PA", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000711", current: true },
        { id: "codex_probe_b", email: "probe-b@example.com", name: "PB", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000712", current: false },
      ],
      quotas: {
        codex_probe_a: buildSampleQuotaForPlatform("codex", "exhausted", now),
        codex_probe_b: buildSampleQuotaForPlatform("codex", "healthy", now),
      },
      onCommand: (cmd) => {
        if (probeAttempts === 1 && cmd.operation === "list" && ++listCallsAfterErr === 2) {
          scenario.accounts[0].current = false;
          scenario.accounts[1].current = true;
          writeLocalCodexAuth(codexHome, {
            email: "probe-b@example.com",
            planType: "plus",
            userId: "user-probe-b",
            workspaceAccountId: "00000000-0000-4000-8000-000000000712",
          });
        }
      },
      onSwitch: () => {
        probeAttempts += 1;
        const err = new Error("Cockpit Tools failed to complete operation");
        err.code = "CODEX_PROCESS_PROBE_FAILED";
        throw err;
      },
    };
    r = await runCli(
      [
        "switch",
        "--platform",
        "codex",
        "--observed-at",
        String(reauthObservedMs),
        "--from-email",
        "probe-a@example.com",
        "--from-workspace-id",
        "00000000-0000-4000-8000-000000000711",
        "--no-restart-instances",
        "--allow-switch",
      ],
      envBase,
    );
    assert.equal(r.code, 1, r.raw);
    assert.equal(r.json.switched, false);
    assert.equal(r.json.reason, "switch_receipt_unconfirmed");
    assert.equal(probeAttempts, 1, "external switch during settle wait must abort retry with switch_receipt_unconfirmed");
    assert.equal(listCallsAfterErr, 2, "verify List immediately after the error and again after settling");
    clearLocalCodexAuth(codexHome);
  }

  // 71l: verifyNoWriteSince direct unit check and CockpitAutomationError code preservation
  const errSample = new CockpitAutomationError("CODEX_PROCESS_PROBE_FAILED", "probe failed");
  assert.equal(errSample.code, "CODEX_PROCESS_PROBE_FAILED");
  assert.equal(errSample.message, "CODEX_PROCESS_PROBE_FAILED: probe failed");
  const baseAct = readPlatformSwitchActivity(rootIdxDir, "t3code");
  assert.equal(verifyNoWriteSince(rootIdxDir, "t3code", baseAct, { observedAtMs: Date.now() }).confirmedAbsent, true);
  fs.writeFileSync(path.join(rootIdxDir, "t3code_accounts.json"), JSON.stringify({ current_account_id: "t3_active_2" }));
  assert.equal(verifyNoWriteSince(rootIdxDir, "t3code", baseAct, { observedAtMs: Date.now() }).confirmedAbsent, false);

  console.log("PASS Test 71: Cockpit-Tools v1.6.9 protocol, receipts, new schemas, root JSON indexes, and CODEX_PROCESS_PROBE_FAILED recovery verified");
}

async function testSwitchRecoveryAndPrivacy(runFullCodexCli = true) {
  // Test 72: Strict fail-closed recovery boundaries, codebuddy_cn_cli operations, WorkBuddy addon isolation, Gemini macOS bundle ID, and composite JSON redaction
  const recCodexHome = fs.mkdtempSync(path.join(tmpDir, "rec-codex-"));
  const origCodexEnv = process.env.CODEX_HOME;
  process.env.CODEX_HOME = recCodexHome;
  try {
    // 72a: Strict verifyNoWriteSince catches history rollback, deleted summaries.last_used, index state mutation, and unrecognized history schema
    const strictDir = fs.mkdtempSync(path.join(tmpDir, "strict-nowrite-"));
    const histDbPath = path.join(strictDir, "switch_history.sqlite");
    const acctDbPath = path.join(strictDir, "codex_accounts.sqlite");
    const hdb = new DatabaseSync(histDbPath);
    hdb.exec("CREATE TABLE history (sequence INTEGER, scope TEXT, timestamp TEXT); INSERT INTO history VALUES (1, 'codex', '2026-12-26 00:00:00');");
    hdb.close();
    const adb = new DatabaseSync(acctDbPath);
    adb.exec("CREATE TABLE summaries (account_id TEXT, last_used INTEGER); INSERT INTO summaries VALUES ('a1', 1700000000), ('a2', 1700000001);");
    adb.exec("CREATE TABLE account_index_state (singleton INTEGER, state TEXT); INSERT INTO account_index_state VALUES (1, '{\"current_id\":\"a1\",\"revision\":1}');");
    adb.close();

    const strictOpts = { observedAtMs: Date.now() + 60_000 };
    const strictBase = readPlatformSwitchActivity(strictDir, "codex");
    assert.equal(verifyNoWriteSince(strictDir, "codex", strictBase, strictOpts).confirmedAbsent, true);

    // History timestamp rollback with same count & maxSeq -> MUST fail zero-write check
    const hdbRoll = new DatabaseSync(histDbPath);
    hdbRoll.exec("UPDATE history SET timestamp = '2025-01-01 00:00:00' WHERE sequence = 1;");
    hdbRoll.close();
    assert.equal(verifyNoWriteSince(strictDir, "codex", strictBase, strictOpts).confirmedAbsent, false);

    // Restore history, then delete a summaries.last_used row -> MUST fail zero-write check
    const hdbRestore = new DatabaseSync(histDbPath);
    hdbRestore.exec("UPDATE history SET timestamp = '2026-12-26 00:00:00' WHERE sequence = 1;");
    hdbRestore.close();
    const adbDel = new DatabaseSync(acctDbPath);
    adbDel.exec("DELETE FROM summaries WHERE account_id = 'a2';");
    adbDel.close();
    assert.equal(verifyNoWriteSince(strictDir, "codex", strictBase, strictOpts).confirmedAbsent, false);

    // Restore summaries, then bump index revision while keeping current_id identical -> MUST fail zero-write check
    const adbRestore = new DatabaseSync(acctDbPath);
    adbRestore.exec("INSERT INTO summaries VALUES ('a2', 1700000001); UPDATE account_index_state SET state = '{\"current_id\":\"a1\",\"revision\":2}' WHERE singleton = 1;");
    adbRestore.close();
    assert.equal(verifyNoWriteSince(strictDir, "codex", strictBase, strictOpts).confirmedAbsent, false);

    // Unrecognized history table schema -> MUST fail zero-write check
    const badHistDir = fs.mkdtempSync(path.join(tmpDir, "bad-hist-"));
    const badHdb = new DatabaseSync(path.join(badHistDir, "switch_history.sqlite"));
    badHdb.exec("CREATE TABLE history (id INTEGER, payload TEXT);");
    badHdb.close();
    const badHistBase = readPlatformSwitchActivity(badHistDir, "codex");
    assert.equal(verifyNoWriteSince(badHistDir, "codex", badHistBase, strictOpts).confirmedAbsent, false);

    for (const [file, key, schema] of [
      ["provider_current_accounts.sqlite", "providerCurrent", "CREATE TABLE current_refs (platform TEXT, ref TEXT)"],
      ["codex_accounts.sqlite", "platformSqlite", "CREATE TABLE account_index_state (payload TEXT)"],
      ["codex_accounts.sqlite", "platformSqlite", "CREATE TABLE summaries (account_id TEXT, payload TEXT)"],
    ]) {
      const dir = fs.mkdtempSync(path.join(tmpDir, "unknown-index-"));
      const db = new DatabaseSync(path.join(dir, file));
      try {
        db.exec(schema);
      } finally {
        db.close();
      }
      const base = readPlatformSwitchActivity(dir, "codex");
      assert.equal(base.strictState[key].schemaRecognized, false);
      assert.equal(verifyNoWriteSince(dir, "codex", base, strictOpts).confirmedAbsent, false);
    }

    // A single snapshot must use each current-account row exactly once.
    const unified = new DatabaseSync(path.join(strictDir, "provider_current_accounts.sqlite"));
    try {
      unified.exec("CREATE TABLE current_refs (platform TEXT, account_id TEXT); INSERT INTO current_refs VALUES ('codex','a1')");
    } finally {
      unified.close();
    }
    const originalPrepare = DatabaseSync.prototype.prepare;
    const reads = { provider: 0, platform: 0, summaries: 0 };
    try {
      DatabaseSync.prototype.prepare = function (sql, ...args) {
        if (/FROM current_refs\b/i.test(sql)) reads.provider++;
        if (/FROM account_index_state\b/i.test(sql)) reads.platform++;
        if (/FROM summaries\b/i.test(sql)) reads.summaries++;
        return originalPrepare.call(this, sql, ...args);
      };
      const act = readPlatformSwitchActivity(strictDir, "codex");
      assert.deepEqual(reads, { provider: 1, platform: 1, summaries: 1 });
      assert.equal(act.current.currentId, "a1");
      assert.equal(act.strictState.providerCurrent.currentId, act.current.currentId);
      assert.equal(act.indexId, act.strictState.indexId);
      assert.equal(act.strictState.platformSqlite.schemaRecognized, true);
      assert.equal(act.auth, null, "the test must start with an isolated, empty Codex home");
    } finally {
      DatabaseSync.prototype.prepare = originalPrepare;
    }

    // 72b: executeSwitchWithRecovery unit matrix: unsettled settlement stops retry (calls=1, retries=0, exit 3);
    // same-account OAuth renewal, history deletion, or post-wait read error during wait all fail closed with switch_receipt_unconfirmed (calls=1, exit 1)
    const recDir = fs.mkdtempSync(path.join(tmpDir, "rec-unit-"));
    const recHist = new DatabaseSync(path.join(recDir, "switch_history.sqlite"));
    recHist.exec("CREATE TABLE history (sequence INTEGER, scope TEXT, timestamp TEXT); INSERT INTO history VALUES (1, 'codex', '2026-12-26 00:00:00');");
    recHist.close();
    const writeOauth = (accessTok) => {
      const idJwt = makeSyntheticJwt({
        email: "rec-a@example.com",
        auth_time: now - 3600,
        sid: "sid-rec-1",
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "plus",
          chatgpt_user_id: "user-rec-a",
          chatgpt_account_id: "00000000-0000-4000-8000-000000000721",
        },
      });
      const accJwt = makeSyntheticJwt({
        email: "rec-a@example.com",
        auth_time: now - 3600,
        iat: now,
        sid: "sid-rec-1",
        "https://api.openai.com/auth": {
          chatgpt_plan_type: "plus",
          chatgpt_user_id: "user-rec-a",
          chatgpt_account_id: "00000000-0000-4000-8000-000000000721",
        },
      });
      fs.writeFileSync(
        path.join(recCodexHome, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          last_refresh: new Date().toISOString(),
          tokens: {
            id_token: idJwt,
            access_token: `${accJwt}.${accessTok}`,
            refresh_token: `rt-${accessTok}`,
            account_id: "00000000-0000-4000-8000-000000000721",
          },
        }),
      );
    };
    writeOauth("v1");
    const recOpts = {
      platform: "codex",
      timeoutMs: 5_000,
      ignoreRunning: true,
      observedAtMs: Date.now() + 20,
      fromEmail: "rec-a@example.com",
      fromWorkspaceId: "00000000-0000-4000-8000-000000000721",
    };
    const recServer = { cockpitDir: recDir, wsPort: port, authToken: "test-tok" };
    const recRows = [
      { id: "c_a", email: "rec-a@example.com", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000721", current: true },
      { id: "c_b", email: "rec-b@example.com", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000722", current: false },
    ];
    const recPreDesktop = { wasRunningBeforeSwitch: true, runningInstances: [{ pid: 999999 }] };

    // Change disk, List or drain state at a specific step without relying on timers.
    async function exerciseRecovery({
      rows = recRows,
      options = recOpts,
      errorCode = "CODEX_PROCESS_PROBE_FAILED",
      onDrain,
      onSettle,
      onRead,
      onWrite,
      succeedOn = 0,
    } = {}) {
      const liveRows = structuredClone(rows);
      const snapshot = () => {
        const copy = structuredClone(liveRows);
        const activity = readPlatformSwitchActivity(recDir, "codex", copy);
        return { rows: copy, activity, currentAccount: copy.find((r) => r.current) ?? null, localClientIdentity: activity.local };
      };
      let calls = 0;
      let drains = 0;
      let reads = 0;
      let waits = 0;
      const result = await executeSwitchWithRecovery({
        server: recServer,
        opts: options,
        target: rows[1],
        preSwitchDesktop: recPreDesktop,
        preSwitchDesktopOut: recPreDesktop,
        startActivity: readPlatformSwitchActivity(recDir, "codex"),
        snap: snapshot(),
        observe: async (_s, _o, _st, _sn, _d, _c, _t, stateOut) => {
          stateOut.latest = snapshot();
          return null;
        },
        checkDrain: async () => {
          drains++;
          onDrain?.(liveRows, drains);
          return { clearToSwitch: true };
        },
        readSnapshot: async () => {
          reads++;
          onRead?.(liveRows, { calls, waits, reads });
          return snapshot();
        },
        waitForSettlement: async () => {
          waits++;
          return onSettle?.(liveRows, waits) ?? { settled: true };
        },
        callAutomation: async (_server, cmd) => {
          calls++;
          onWrite?.(liveRows, calls);
          if (calls === succeedOn) return { effect: "client_started", accountId: cmd.accountId };
          throw new CockpitAutomationError(errorCode, "synthetic response");
        },
        isPidStillAlive: () => false,
      });
      return { result, calls, drains, reads, waits };
    }
    function assertUnconfirmed({ result, calls }, expectedCalls = 1) {
      assert.equal(calls, expectedCalls);
      assert.equal(result.exitCode, 1);
      assert.equal(result.payload.reason, "switch_receipt_unconfirmed");
      assert.equal(result.payload.writeConfirmedAbsent, undefined);
    }
    for (const unsettled of [{ settled: false, probeError: "CIM error" }, { settled: false, orphanedChildCount: 1 }]) {
      const { result: out, calls } = await exerciseRecovery({ onSettle: () => unsettled });
      assert.equal(calls, 1, "unsettled settlement must never issue a retry");
      assert.equal(out.kind, "response");
      assert.equal(out.exitCode, 3);
      assert.equal(out.payload.reason, "codex_process_probe_failed");
      assert.equal(out.payload.switchProbeRetries, 0);
      assert.equal(out.payload.writeConfirmedAbsent, true);
      assert.equal(out.payload.desktopClosedBeforeFailure, true);
      assert.deepEqual(out.payload.probeSettlement, unsettled);
    }
    assertUnconfirmed(await exerciseRecovery({ onSettle: () => { writeOauth("v2-rotated"); } }));
    writeOauth("v1");
    assertUnconfirmed(await exerciseRecovery({
      onSettle() {
        const db = new DatabaseSync(path.join(recDir, "switch_history.sqlite"));
        try {
          db.exec("DELETE FROM history");
        } finally {
          db.close();
        }
      },
    }));
    assertUnconfirmed(await exerciseRecovery({
      onRead(_rows, state) {
        if (state.waits) throw new Error("Cannot verify the Cockpit account index.");
      },
    }));

    const changeCurrent = (rows) => {
      rows[0].current = false;
      rows[1].current = true;
    };
    const drainRace = await exerciseRecovery({
      options: { ...recOpts, ignoreRunning: false },
      onDrain: (rows, count) => { if (count === 2) changeCurrent(rows); },
    });
    assert.equal(drainRace.drains, 2);
    assertUnconfirmed(drainRace);
    const indexPath = path.join(recDir, "codex_accounts.json");
    try {
      const diskRace = await exerciseRecovery({
        options: { ...recOpts, ignoreRunning: false },
        onDrain: (_rows, count) => {
          if (count === 2) fs.writeFileSync(indexPath, JSON.stringify({ current_id: "c_b" }));
        },
      });
      assert.equal(diskRace.drains, 2);
      assertUnconfirmed(diskRace);
    } finally {
      fs.rmSync(indexPath, { force: true });
    }

    const extraRow = { id: "c_other", email: "extra@example.com", current: false, plan: "plus" };
    for (const mutate of [
      (rows) => rows.pop(),
      (rows) => rows.push({ ...extraRow, id: "c_new" }),
      (rows) => rows.push({ ...extraRow, id: "c_b" }),
      (rows) => { rows[2].providerUserId = "rebound"; },
      (rows) => { rows[2].plan = "team"; },
      (rows) => { rows[2].workspaceAccountId = "different"; },
      (rows) => { rows[1].email = "changed@example.com"; },
    ]) {
      assertUnconfirmed(await exerciseRecovery({
        rows: [...recRows, extraRow],
        onSettle: (rows) => { mutate(rows); },
      }));
    }
    const duplicate = await exerciseRecovery({ rows: [...recRows, { ...extraRow, id: "c_b" }] });
    assertUnconfirmed(duplicate, 0);
    const reordered = await exerciseRecovery({
      onSettle: (rows) => { rows.reverse(); },
      succeedOn: 2,
    });
    assert.equal(reordered.result.kind, "switched");
    assert.equal(reordered.result.switchProbeRetries, 1);

    // An explicit source can be the sole identity evidence, even without a current marker.
    clearLocalCodexAuth(recCodexHome);
    try {
      const sourceMutation = await exerciseRecovery({
        options: { platform: "codex", timeoutMs: 5000, ignoreRunning: true, observedAtMs: Date.now(), fromAccountId: "c_a" },
        rows: recRows.map((row) => ({ ...row, current: false })),
        onSettle: (rows) => { rows[0].email = "rebound@example.com"; },
      });
      assert.equal(sourceMutation.waits, 1);
      assertUnconfirmed(sourceMutation);
    } finally {
      writeOauth("v1");
    }

    for (const fail of [false, true]) {
      const alterList = (rows) => {
        if (fail) throw new Error("List unavailable");
        changeCurrent(rows);
      };
      assertUnconfirmed(await exerciseRecovery({
        onSettle: () => ({ settled: false }),
        onRead: (rows, state) => { if (state.waits) alterList(rows); },
      }));
      assertUnconfirmed(await exerciseRecovery({
        onRead: (rows, state) => { if (state.calls === 3) alterList(rows); },
      }), 3);
      assertUnconfirmed(await exerciseRecovery({ errorCode: "CODEX_SWITCH_AUTH_REQUIRED", onRead: alterList }));
      const busy = await exerciseRecovery({ errorCode: "switch_busy", onRead: alterList });
      assert.equal(busy.calls, 1);
      assert.equal(busy.result.payload.reason, "external_switch_detected");
      const signals = busy.result.payload.switchDetected.signals;
      assert.ok(signals.includes("cockpit_switch_busy"));
      assert.ok(signals.includes(fail ? "identity_unverified" : "list.current"));
      if (!fail) assert.ok(signals.includes("source_identity"));
    }
    const authRequired = await exerciseRecovery({ errorCode: "CODEX_SWITCH_AUTH_REQUIRED" });
    assert.equal(authRequired.reads, 1);
    assert.equal(authRequired.calls, 1);
    assert.equal(authRequired.result.payload.reason, "target_reauth_required");
    assert.equal(authRequired.result.payload.writeConfirmedAbsent, true);
    const persistent = await exerciseRecovery();
    assert.equal(persistent.calls, 3);
    assert.equal(persistent.result.exitCode, 3);
    assert.equal(persistent.result.payload.writeConfirmedAbsent, true);
    assert.equal(persistent.result.payload.switchProbeRetries, 2);

    const busyIndex = await exerciseRecovery({
      errorCode: "switch_busy",
      onWrite: () => fs.writeFileSync(indexPath, JSON.stringify({ current_id: "c_b" })),
      onRead: () => { throw new Error("List unavailable"); },
    });
    assert.equal(busyIndex.calls, 1);
    assert.equal(busyIndex.result.exitCode, 1);
    assert.equal(busyIndex.result.payload.reason, "external_switch_detected");
    for (const signal of ["cockpit_switch_busy", "current_id", "identity_unverified"]) {
      assert.ok(busyIndex.result.payload.switchDetected.signals.includes(signal));
    }
  } finally {
    if (origCodexEnv === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = origCodexEnv;
  }

  // 72c: Non-'error' payload.status ('pending', omitted, numeric) carrying CODEX_PROCESS_PROBE_FAILED NEVER retries
  if (runFullCodexCli) {
    clearLocalCodexAuth(codexHome);
    writeLocalCodexAuth(codexHome, {
      email: "status-a@example.com",
      planType: "plus",
      userId: "user-status-a",
      workspaceAccountId: "00000000-0000-4000-8000-000000000723",
    });
    const stObservedMs = Date.now() + 50;
    await delay(80);
    for (const rawStatus of ["pending", undefined, 500]) {
      let calls = 0;
      scenario = {
        accounts: [
          { id: "codex_st_a", email: "status-a@example.com", name: "SA", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000723", current: true },
          { id: "codex_st_b", email: "status-b@example.com", name: "SB", plan: "plus", workspaceAccountId: "00000000-0000-4000-8000-000000000724", current: false },
        ],
        quotas: {
          codex_st_a: buildSampleQuotaForPlatform("codex", "exhausted", now),
          codex_st_b: buildSampleQuotaForPlatform("codex", "healthy", now),
        },
        onSwitch: () => {
          calls += 1;
          const err = new Error("invalid status response");
          err.code = "CODEX_PROCESS_PROBE_FAILED";
          err.rawStatus = rawStatus;
          throw err;
        },
      };
      const res = await runCli(
        [
          "switch",
          "--platform",
          "codex",
          "--observed-at",
          String(stObservedMs),
          "--from-email",
          "status-a@example.com",
          "--from-workspace-id",
          "00000000-0000-4000-8000-000000000723",
          "--no-restart-instances",
          "--allow-switch",
        ],
        envBase,
      );
      assert.equal(res.code, 1, `rawStatus=${String(rawStatus)} must fail closed`);
      assert.equal(res.json.reason, "switch_receipt_unconfirmed");
      assert.equal(calls, 1, `rawStatus=${String(rawStatus)} must never retry`);
    }
    clearLocalCodexAuth(codexHome);
  }

  // 72d: codebuddy_cn_cli routes through dedicated v1.6.9 operations (list_codebuddy_cn_cli, codebuddy_cn_cli_quota, launch_codebuddy_cn_cli)
  assert.deepEqual(buildPlatformCommand("list", "codebuddy_cn_cli"), { operation: "list_codebuddy_cn_cli" });
  assert.deepEqual(buildPlatformCommand("quota", "codebuddy_cn_cli", { accountId: "cb1", refresh: true }), {
    operation: "codebuddy_cn_cli_quota",
    accountId: "cb1",
    refresh: true,
  });
  assert.deepEqual(buildPlatformCommand("switch", "codebuddy_cn_cli", { accountId: "cb2" }), {
    operation: "launch_codebuddy_cn_cli",
    accountId: "cb2",
  });
  commandTrace = [];
  scenario = {
    accounts: [
      { id: "cb_cli_1", email: "cb1@example.com", name: "CB1", plan: "pro", current: true },
      { id: "cb_cli_2", email: "cb2@example.com", name: "CB2", plan: "pro", current: false },
    ],
    quotas: {
      cb_cli_1: buildSampleQuotaForPlatform("codebuddy_cn_cli", "exhausted", now),
      cb_cli_2: buildSampleQuotaForPlatform("codebuddy_cn_cli", "healthy", now),
    },
  };
  let rCli = await runCli(["status", "--platform", "codebuddy_cn_cli"], envBase);
  assert.equal(rCli.code, 0, rCli.raw);
  assert.ok(commandTrace.includes("list_codebuddy_cn_cli:"));
  assert.ok(commandTrace.includes("codebuddy_cn_cli_quota:cb_cli_1"));
  commandTrace = [];
  rCli = await runCli(["switch", "--platform", "codebuddy_cn_cli", "--ignore-running", "--allow-switch"], envBase);
  assert.equal(rCli.code, 0, rCli.raw);
  assert.equal(rCli.json.switched, true);
  assert.equal(rCli.json.cockpitReceipt?.effect, "cli_launch_dispatched");
  assert.ok(commandTrace.includes("launch_codebuddy_cn_cli:cb_cli_2"));

  // 72e: WorkBuddy addon with malformed or missing remaining must NEVER promote remainingCredits into usable plan quota
  for (const plat of ["workbuddy", "workbuddy_ai"]) {
    for (const badAddon of [
      { group: "addon", total: 100, remaining: "bad" },
      { group: "addon", total: 100 },
    ]) {
      const ev = evaluatePlatformQuota(
        plat,
        { status: "available", updatedAt: now, data: { remainingCredits: 44, packages: [badAddon] } },
        now,
      );
      assert.equal(ev.usable, false, `${plat} malformed/missing addon must not be usable`);
      scenario = {
        accounts: [
          { id: `${plat}_0`, email: "wb0@example.com", name: "WB0", plan: "pro", current: true },
          { id: `${plat}_1`, email: "wb1@example.com", name: "WB1", plan: "pro", current: false },
        ],
        quotas: {
          [`${plat}_0`]: buildSampleQuotaForPlatform(plat, "exhausted", now),
          [`${plat}_1`]: { status: "available", updatedAt: now, data: { remainingCredits: 44, packages: [badAddon] } },
        },
      };
      commandTrace = [];
      const resDry = await runCli(["switch", "--platform", plat, "--ignore-running", "--dry-run"], envBase);
      assert.equal(resDry.code, 2);
      assert.equal(resDry.json.reason, "quota_status_unverified");
      const resForce = await runCli(
        ["switch", "--platform", plat, "--ignore-running", "--to", `${plat}_1`, "--force-current", "--no-restart-instances", "--allow-switch"],
        envBase,
      );
      assert.equal(resForce.code, 2);
      assert.equal(resForce.json.reason, "explicit_target_unusable");
      assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
    }
  }

  // 72f: Gemini Desktop macOS Bundle ID + exact .app path segment matching
  const gdLaunchCfg = { spec: PLATFORM_DESKTOP_SPECS.gemini_desktop, configuredAppPath: null, isolatedUserDataDirs: new Set() };
  const bundleReader = (bundleRoot) => {
    if (bundleRoot === "/Applications/Gemini 2.app") return "com.google.GeminiMacOS";
    if (bundleRoot === "/Applications/OtherGemini.app") return "com.example.OtherGemini";
    return null;
  };
  const procOfficial = { pid: 101, ppid: 1, name: "Gemini", exe: "/Applications/Gemini.app/Contents/MacOS/Gemini", cmd: "/Applications/Gemini.app/Contents/MacOS/Gemini" };
  const procRenamed = { pid: 102, ppid: 1, name: "Gemini", exe: "/Applications/Gemini 2.app/Contents/MacOS/Gemini", cmd: "/Applications/Gemini 2.app/Contents/MacOS/Gemini" };
  const procOther = { pid: 103, ppid: 1, name: "Gemini", exe: "/Applications/OtherGemini.app/Contents/MacOS/Gemini", cmd: "/Applications/OtherGemini.app/Contents/MacOS/Gemini" };
  assert.equal(isCliOrDaemonProcess("gemini_desktop", procOfficial, gdLaunchCfg, {}, "darwin", bundleReader), false);
  assert.equal(isCliOrDaemonProcess("gemini_desktop", procRenamed, gdLaunchCfg, {}, "darwin", bundleReader), false);
  assert.equal(isCliOrDaemonProcess("gemini_desktop", procOther, gdLaunchCfg, {}, "darwin", bundleReader), true);
  assert.equal(isTargetPlatformHostAncestor("gemini_desktop", procRenamed, gdLaunchCfg, {}, "darwin", bundleReader), true);
  assert.equal(isTargetPlatformHostAncestor("gemini_desktop", procOther, gdLaunchCfg, {}, "darwin", bundleReader), false);
  const nested = "/Applications/Gemini 2.app/Contents/Frameworks/Helper.app";
  const helper = { pid: 104, ppid: 1, name: "Helper", exe: nested + "/Contents/MacOS/Helper" };
  const sidecar = { pid: 105, ppid: 1, name: "Reporter", exe: "/Applications/Gemini 2.app/Contents/MacOS/Reporter" };
  const xpc = { pid: 106, ppid: 1, name: "Agent", exe: "/Applications/Gemini.app/Contents/XPCServices/Agent.xpc/Contents/MacOS/Agent" };
  assert.equal(resolveMacAppBundleRoot(helper.exe), nested);
  assert.equal(resolveMacAppBundleRoot(xpc.exe), null);
  assert.equal(extractPosixExecutableFromCmd(procRenamed.cmd + " --launch"), procRenamed.exe);
  assert.equal(extractPosixExecutableFromCmd('"' + procRenamed.exe + '" --launch'), procRenamed.exe);
  const foreign = [helper, sidecar, xpc];
  for (const tool of ["/usr/bin/lldb", "/usr/bin/vim", "/usr/bin/open"]) {
    const cmd = tool + " " + procOfficial.exe;
    const exe = extractPosixExecutableFromCmd(cmd);
    assert.equal(exe, tool);
    foreign.push({ pid: 104 + foreign.length, ppid: 1, name: path.posix.basename(tool), exe, cmd });
  }
  for (const proc of foreign) {
    assert.equal(isCliOrDaemonProcess("gemini_desktop", proc, gdLaunchCfg, {}, "darwin", bundleReader), true);
    assert.equal(isTargetPlatformHostAncestor("gemini_desktop", proc, gdLaunchCfg, {}, "darwin", bundleReader), false);
    const explicitApp = { desktopExe: "/Applications/Gemini 2.app" };
    assert.equal(isCliOrDaemonProcess("gemini_desktop", proc, gdLaunchCfg, explicitApp, "darwin", bundleReader), true);
    assert.equal(isTargetPlatformHostAncestor("gemini_desktop", proc, gdLaunchCfg, explicitApp, "darwin", bundleReader), false);
  }
  const alternateMain = () => ({ bundleId: "com.google.GeminiMacOS", executable: "GeminiMain" });
  assert.equal(isCliOrDaemonProcess("gemini_desktop", procRenamed, gdLaunchCfg, {}, "darwin", alternateMain), true);
  assert.equal(isCliOrDaemonProcess("gemini_desktop", {
    ...procRenamed, exe: procRenamed.exe + "Main",
  }, gdLaunchCfg, {}, "darwin", alternateMain), false);
  const gdSnap = snapshotPlatformDesktopInstances(
    cockpitHome,
    { platform: "gemini_desktop" },
    {
      hostPlatform: "darwin",
      bundleIdReader: bundleReader,
      probeOverride: () => ({
        ppidMap: new Map([[102, 1], [103, 1]]),
        ancestorPids: new Set(),
        processes: [procRenamed, procOther, ...foreign],
        storePackage: null,
        probeError: null,
      }),
    },
  );
  assert.deepEqual(gdSnap.runningInstances.map((i) => i.pid), [102]);

  // 72g: Embedded composite JSON credentials + chatgpt_user_id / truncated arrays scrubbed in default & --public-safe (including rollout drain-check)
  const compositeMsg = 'usageLimitExceeded {"apiKeys":["fixture_001"],"credentials":{"value":"fixture_002"},"chatgpt_user_id":"fixture_003"}';
  const defaultScrub = redactSensitiveText(compositeMsg);
  assert.ok(!defaultScrub.includes("fixture_001"), "default redactSensitiveText must scrub apiKeys array");
  assert.ok(!defaultScrub.includes("fixture_002"), "default redactSensitiveText must scrub credentials object");
  const publicScrub = sanitizePayloadForPublic({ lastError: compositeMsg });
  assert.ok(!publicScrub.lastError.includes("fixture_001"));
  assert.ok(!publicScrub.lastError.includes("fixture_002"));
  assert.ok(!publicScrub.lastError.includes("fixture_003"), "--public-safe must scrub chatgpt_user_id");
  const unclosedMsg = 'usageLimitExceeded {"apiKeys":["fixture_004","fixture_005"],"credentials":{"value":"fixture_006"';
  const unclosedScrub = redactSensitiveText(unclosedMsg);
  assert.ok(!unclosedScrub.includes("fixture_004"));
  assert.ok(!unclosedScrub.includes("fixture_006"));

  const invalidIds = {
    accountId: ["fixture_001"],
    chatgpt_account_id: { value: "fixture_002" },
    userId: ["fixture_003"],
    thread_id: [{ part: "fixture_004" }],
    accountIds: ["fixture_005"],
    current_id: { nested: "fixture_006" },
  };
  const badIdsJson = JSON.stringify(invalidIds);
  for (const value of [
    invalidIds, badIdsJson, "usageLimitExceeded " + badIdsJson,
    "upstream " + badIdsJson.slice(0, -3),
    'error {"accountId":["fixture_001","fixture_005"',
    'error {"chatgpt_account_id":{"value":"fixture_002"',
    'error {"userId":[{"value":"fixture_003",\n"more":"fixture_005"',
  ]) {
    assert.doesNotMatch(JSON.stringify(sanitizePayloadForPublic({ lastError: value })), /fixture_00/);
  }

  scenario = {
    accounts: [{ id: "source", current: true }, { id: "fixture_001", current: false }],
    quotas: {
      source: buildSampleQuotaForPlatform("grok", "exhausted", now),
      fixture_001: buildSampleQuotaForPlatform("grok", "healthy", now),
    },
    switchReceipt: { effect: "client_started", ...invalidIds },
  };
  const badPublicReceipt = await runCli([
    "switch", "--platform", "grok", "--ignore-running", "--no-restart-instances", "--allow-switch", "--public-safe",
  ], envBase);
  assert.equal(badPublicReceipt.code, 1);
  assert.equal(badPublicReceipt.json.reason, "switch_receipt_unconfirmed");
  assert.ok(badPublicReceipt.json.cockpitReceipt);
  assert.doesNotMatch(badPublicReceipt.stdout + (badPublicReceipt.stderr || ""), /fixture_00/);

  const rolloutComposite = path.join(nestedSessionsDir, `rollout-${FIXTURE_ROLLOUT_TS}-00000000-0000-4000-8000-000000000729.jsonl`);
  fs.writeFileSync(
    rolloutComposite,
    JSON.stringify({ type: "event_msg", payload: { type: "error", willRetry: false, message: compositeMsg } }) + "\n",
  );
  try {
    const dcPub = await runCli(["drain-check", "--platform", "codex", "--public-safe"], envBase);
    assert.equal(dcPub.code, 0);
    assert.ok(!dcPub.raw.includes("fixture_001"));
    assert.ok(!dcPub.raw.includes("fixture_002"));
    assert.ok(!dcPub.raw.includes("fixture_003"));
  } finally {
    fs.unlinkSync(rolloutComposite);
  }

  // 72h: CodeBuddy CN rate_limited blocks --to --force-current, omits from accountsWithCreditsOnly, and surfaces recoveryResetAt
  const rlResetSec = now + 1800;
  const rlEval = evaluatePlatformQuota(
    "codebuddy_cn",
    {
      quota: {
        status: "available",
        updatedAt: now,
        data: { packages: [{ name: "pro", total: 100, remaining: 0 }], credits: { enabled: true, balance: 50 } },
      },
      rateLimit: { status: "rate_limited", entries: [{ status: "rate_limited", resetAtMs: rlResetSec * 1000 }] },
    },
    now,
  );
  assert.equal(rlEval.usable, false);
  assert.equal(rlEval.rateLimited, true);
  assert.equal(rlEval.recoveryResetAt, rlResetSec);
  scenario = {
    accounts: [
      { id: "cb_rl_0", email: "rl0@example.com", name: "RL0", plan: "pro", current: true },
      { id: "cb_rl_1", email: "rl1@example.com", name: "RL1", plan: "pro", current: false },
    ],
    quotas: {
      cb_rl_0: buildSampleQuotaForPlatform("codebuddy_cn", "exhausted", now),
      cb_rl_1: {
        quota: {
          status: "available",
          updatedAt: now,
          data: { packages: [{ name: "pro", total: 100, remaining: 0 }], credits: { enabled: true, balance: 50 } },
        },
        rateLimit: { status: "rate_limited", entries: [{ status: "rate_limited", resetAtMs: rlResetSec * 1000 }] },
      },
    },
  };
  commandTrace = [];
  const rlDry = await runCli(["switch", "--platform", "codebuddy_cn", "--ignore-running", "--dry-run"], envBase);
  assert.equal(rlDry.code, 2);
  assert.ok(!rlDry.json.accountsWithCreditsOnly?.some((a) => a.id === "cb_rl_1"));
  const rlForce = await runCli(
    ["switch", "--platform", "codebuddy_cn", "--ignore-running", "--to", "cb_rl_1", "--force-current", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(rlForce.code, 2);
  assert.equal(rlForce.json.reason, "explicit_target_unusable");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  // 72i: isValidSwitchReceipt rejects non-scalar ID fields (e.g. array/object/boolean/empty string)
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: ["c2"], effect: "client_started" }, "codex", "c2"), false);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: { id: "c2" }, effect: "client_started" }, "codex", "c2"), false);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: "", effect: "client_started" }, "codex", "c2"), false);
  assert.equal(isValidSwitchReceipt({ platform: "codex", accountId: 42, effect: "client_started" }, "codex", "42"), true);
  assert.equal(isValidSwitchReceipt({ effect: "client_started" }, "codex", "c2"), true);
  for (const key of ["accountId", "account_id", "targetAccountId", "target_account_id", "switchedAccountId", "switched_account_id"]) {
    for (const val of [null, undefined, false, {}, [], " "]) {
      assert.equal(isValidSwitchReceipt({ effect: "client_started", accountId: "c2", [key]: val }, "codex", "c2"), false);
    }
  }

  // 72j: Stage 3 512-char truncation preserves desktopClosedBeforeFailure without misleading --limit hint
  const truncatedProbe = JSON.parse(
    formatBoundedJson(
      {
        ok: false,
        switched: false,
        platform: "codex",
        reason: "codex_process_probe_failed",
        writeConfirmedAbsent: true,
        switchProbeRetries: 2,
        desktopClosedBeforeFailure: true,
        remediation:
          "Cockpit-Tools failed to probe Windows ChatGPT.exe processes before writing credentials (read-only verification confirmed no credentials were written). Check for elevated, hung, or exiting ChatGPT.exe processes or inspect Cockpit-Tools logs before retrying.",
        error: "CODEX_PROCESS_PROBE_FAILED: " + "x".repeat(400),
      },
      512,
    ),
  );
  assert.equal(truncatedProbe.reason, "codex_process_probe_failed");
  assert.equal(truncatedProbe.writeConfirmedAbsent, true);
  assert.equal(truncatedProbe.switchProbeRetries, 2);
  assert.equal(truncatedProbe.desktopClosedBeforeFailure, true);
  assert.notEqual(truncatedProbe.howToRetrieveFull, "Narrow with --limit.");

  console.log("PASS Test 72: Strict post-error zero-write gates, codebuddy_cn_cli ops, WorkBuddy addon guard, Gemini bundle ID, composite JSON redaction, and receipt/truncation hardening verified");
}

try {
  const transportOnly = process.argv.includes("--transport-only");
  if (!transportOnly) {
    await checkTestHost();
    await testCreditGuards();
  }
  await testCliTransport();
  await testSwitchRefresh();
  await testSwitchGuards();
  await testQuotaIndexWrites("grok");
  if (!transportOnly) await testQuotaIndexWrites("codex");
  console.log("PASS Test 59: Quota writes advance the SQLite index revision without blocking a switch");
  await testCodexRenewals();
  await testActivityComparisons();
  await testDrainProcesses();
  await testPublicPaths();
  await testDualPlanAndCrossEmailSwitch(!transportOnly);
  await testGuardBoundaries(!transportOnly);
  await testCockpitV169Adaptation(!transportOnly);
  await testSwitchRecoveryAndPrivacy(!transportOnly);
  console.log(transportOnly ? "\nAll 32 targeted tests passed." : "\nAll 72 regression tests passed.");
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
