import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/cockpit_switch.mjs");

function makeFakeJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

function writeLocalCodexAuth(codexHome, { email, planType, userId, workspaceAccountId }) {
  const jwt = makeFakeJwt({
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

function createMockCockpitServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer();
    srv.on("upgrade", (req, socket) => {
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
      env: { ...process.env, ...envExtra },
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cockpit-credit-test-"));
const codexHome = path.join(tmpDir, "codex_home");
const cockpitHome = path.join(tmpDir, "cockpit_home");
const nestedSessionsDir = path.join(codexHome, "sessions", "2026", "12", "13");
fs.mkdirSync(nestedSessionsDir, { recursive: true });
fs.mkdirSync(cockpitHome, { recursive: true });

let scenario = {};
let commandTrace = [];
const { server, port } = await createMockCockpitServer((cmd) => {
  commandTrace.push(`${cmd.operation}:${cmd.accountId || cmd.platform || ""}`);
  if (typeof scenario.onCommand === "function") scenario.onCommand(cmd);
  if (cmd.operation === "platforms") return scenario.platforms || ["codex", "antigravity", "claude_manager", "future_ai"];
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
  COCKPIT_TOOLS_HOME: cockpitHome,
  COCKPIT_SERVER_JSON: path.join(cockpitHome, "server.json"),
  CODEX_HOME: codexHome,
  CODEX_MCP_LOG_DIR: "",
  ANTIGRAVITY_LS_ADDRESS: "",
  ANTIGRAVITY_CSRF_TOKEN: "",
};

const now = Math.floor(Date.now() / 1000);
const denyDirsToRestore = [];

try {
  // TEST 1: Codex 0% included + hasCredits:true -> single-step switch; dry-run uses onSuccessfulSwitch; healthy target clean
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
  assert.match(r.json.postSwitchSyncHint, /reconcileQuota:true/i);
  console.log("PASS Test 01: Codex 0%+Credit 1-step switch & clean healthy target");

  // TEST 2 (R1 P0-1): External switch landed on creditOnly B -> auto-routes to healthy C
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
  console.log("PASS Test 02: External switch onto creditOnly auto-routes to healthy C");

  // TEST 3 (R1 P0-2): --current-exhausted with missing current index excludes A from candidates & --to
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
  console.log("PASS Test 03: --current-exhausted excludes exhausted source from candidates & --to");

  // TEST 4 (R1 P0-3): Generic platform credit-only payload never synthesized as 100% usable
  scenario = {
    platforms: ["codex", "future_ai"],
    accounts: [{ id: "future_1", email: "f@example.com", name: "F", plan: "pro", current: true }],
    quotas: { future_1: { status: "available", updatedAt: now, data: { credits: 123 } } },
  };
  r = await runCli(["status", "--platform", "future_ai"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.accounts[0].usable, false);
  assert.equal(r.json.accounts[0].creditOnly, true);
  console.log("PASS Test 04: Generic credit-only platform never synthesized as usable");

  // TEST 5 (R1 P0-4): Gate 1 isolates backup failures and reports unknown risk when Cockpit omits Credits
  const rolloutPath = path.join(nestedSessionsDir, "rollout-2026-12-13T07-40-00-11111111-2222-3333-4444-555555555555.jsonl");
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
  console.log("PASS Test 05: Gate 1 isolates backup failures & handles omitted Credits");

  // TEST 6 (R1 P1-1): Excluded healthy account returns no_eligible_candidates with zero false Credit confirmation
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
  console.log("PASS Test 06: Excluded healthy account -> no_eligible_candidates");

  // TEST 7 (R1 P1-3/4): Independent credit pools + depleted overage budget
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
  console.log("PASS Test 07: Independent credit pools & depleted overage budget");

  // TEST 8 (R1 P1-6 & R2 P2-3): Copilot unparsed windows.chat{hasQuota:true} does NOT mask limited.chat:0; MiniMaxCode creditOnly
  scenario = {
    accounts: [{ id: "cp1", email: "cp@example.com", name: "CP", plan: "pro", current: true }],
    quotas: { cp1: { status: "available", updatedAt: now, data: { windows: { completions: { remainingPercent: 80 }, chat: { hasQuota: true } }, limited: { chat: 0 } } } },
  };
  r = await runCli(["status", "--platform", "github-copilot"], envBase);
  assert.equal(r.json.accounts[0].usable, false, "R2 P2-3: unparsed windows.chat must NOT skip limited.chat:0");

  scenario = {
    accounts: [{ id: "mm1", email: "m@example.com", name: "MM", plan: "std", current: true }],
    quotas: { mm1: { status: "available", updatedAt: now, data: { giftedRemaining: 0, purchasedRemaining: 9 } } },
  };
  r = await runCli(["status", "--platform", "minimaxcode"], envBase);
  assert.equal(r.json.accounts[0].usable, false);
  assert.equal(r.json.accounts[0].creditOnly, true);
  console.log("PASS Test 08 (R2 P2-3): Copilot seenKeys after parse & MiniMaxCode creditOnly");

  // TEST 9 (R2 P1-7 & R1 P1-9): --max-chars bounds (reject <512, enforce <=512 preserving key fields) + fault isolation
  r = await runCli(["status", "--platform", "codex", "--max-chars", "150"], envBase);
  assert.equal(r.code, 1, "R2 P1-7: --max-chars 150 must fail validation");
  r = await runCli(["status", "--platform", "codex", "--max-chars", "500"], envBase);
  assert.equal(r.code, 1, "R2 P1-7: --max-chars 500 must fail validation");

  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
      { id: "codex_bad", email: "bad@example.com", name: "Bad", plan: "team", current: false },
      { id: "codex_ok", email: "ok@example.com", name: "OK", plan: "team", current: false },
    ],
    quotas: {
      codex_a: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, weekly: { remainingPercent: 80, resetAt: now + 86400 } } },
      codex_bad: new Error("Bearer sk-secret1234567890 upstream error"),
      codex_ok: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 }, weekly: { remainingPercent: 100, resetAt: now + 86400 } } },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--max-chars", "512", "--allow-switch"], envBase);
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true);
  assert.ok(r.stdout.length <= 512, `R2 P1-7: stdout.length ${r.stdout.length} must be <= 512`);
  assert.ok(r.json.postSwitchSyncHint, "R2 P1-7: Stage 3 must preserve postSwitchSyncHint");
  assert.match(r.json.howToRetrieveFull, /Do NOT re-run switch/i);
  console.log("PASS Test 09: --max-chars >= 512 enforcement, Stage 3 preservation & fault isolation");

  // TEST 10 (R1 P2-7): Missing option value before flag cleanly rejected
  r = await runCli(["switch", "--platform", "codex", "--from-account-id", "--current-exhausted", "--dry-run"], envBase);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Missing value for --from-account-id/i);
  console.log("PASS Test 10: Missing option value before flag cleanly rejected");

  // TEST 11 (R2 P0-1): Same email/plan/userId multi-workspace UUID changed while Cockpit still on old row -> external_identity_mismatch!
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
    ["switch", "--platform", "codex", "--from-account-id", "codex_wa", "--from-workspace-id", "ws-aaaa-1111", "--current-exhausted", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1, "R2 P0-1: workspace UUID change with unchanged Cockpit index MUST exit 1");
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined, "R2 P0-1: must NOT emit reconcileQuota:true hint");

  // Also test passing workspace UUID via --from-account-id without Cockpit ID
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "ws-aaaa-1111", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 1, "R2 P0-1b: workspace UUID via --from-account-id MUST also return external_identity_mismatch");
  assert.equal(r.json.reason, "external_identity_mismatch");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 11 (R2 P0-1): Same-email/plan workspace UUID change -> external_identity_mismatch (no reconcileQuota)");

  // TEST 12 (R2 P0-2): Exhausted A (stale cache 90%) + external switch onto creditOnly B + healthy C -> auto-selects C, NEVER re-selects A!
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
  assert.equal(r.json.targetAccount.id, "codex_c", "R2 P0-2: MUST pick healthy C and NEVER re-select exhausted A");
  assert.ok(commandTrace.includes("switch:codex_c") && !commandTrace.includes("switch:codex_a"));

  // Explicit --to codex_a must also be rejected!
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--to", "codex_a", "--current-exhausted", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 2, "R2 P0-2: explicit --to exhausted A after external switch must still be rejected");
  console.log("PASS Test 12 (R2 P0-2): External switch + --current-exhausted auto-selects C & never re-selects A");

  // TEST 13 (R2 P1-1): Mixed failure + exhausted -> quota_status_unverified (NOT no_usable_accounts); empty pool -> no_accounts_configured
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
  assert.equal(r.json.reason, "quota_status_unverified", "R2 P1-1: mixed exhausted+failed must NOT declare full-pool exhaustion");
  assert.equal(r.json.creditConfirmationRequired, false);

  // Windowless available payload on B + exhausted A -> quota_status_unverified
  scenario.quotas.codex_b = { status: "available", updatedAt: now, data: {} };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "quota_status_unverified");
  assert.equal(r.json.creditConfirmationRequired, false);

  // Empty pool -> no_accounts_configured
  scenario = { accounts: [], quotas: {} };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "no_accounts_configured");
  assert.equal(r.json.creditConfirmationRequired, false);
  console.log("PASS Test 13 (R2 P1-1): Mixed unverified -> quota_status_unverified; empty pool -> no_accounts_configured");

  // TEST 14 (R2 P1-2): Empty {}, false, { effect: "pending" }, and post-dispatch switch error -> switch_receipt_unconfirmed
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
    assert.equal(r.code, 1, `R2 P1-2: receipt ${JSON.stringify(badReceipt)} must exit 1`);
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
  console.log("PASS Test 14 (R2 P1-2): Empty/false/pending receipts & dispatch errors -> switch_receipt_unconfirmed");

  // TEST 15 (R2 P1-3): --to enforces identity check; --force-current blocks unavailable/zero-resource targets, allows actionable Credit target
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
  assert.equal(r.code, 1, "R2 P1-3: --to must NOT bypass external_identity_mismatch");
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), "No switch write may occur on identity mismatch");
  clearLocalCodexAuth(codexHome);

  // --to + --force-current on unavailable or zero-resource target must be blocked; actionable Credit target allowed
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
  assert.equal(r.code, 2, "R2 P1-3: --force-current must block unavailable target");
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_zero", "--force-current", "--dry-run"], envBase);
  assert.equal(r.code, 2, "R2 P1-3: --force-current must block zero-resource target");
  r = await runCli(["switch", "--platform", "codex", "--to", "codex_cred", "--force-current", "--dry-run"], envBase);
  assert.equal(r.code, 0, "R2 P1-3: --force-current allows confirmed actionable Credit target");
  assert.equal(r.json.wouldSwitchTo.id, "codex_cred");
  console.log("PASS Test 15 (R2 P1-3): --to enforces identity check; --force-current restricted to verified actionable targets");

  // TEST 16 (R2 P1-4): Gate 1 business-level failed/unavailable & external mismatch -> unknown; pre-write 2nd drain runs Credit risk classification
  fs.writeFileSync(rolloutPath, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
  scenario = {
    accounts: [{ id: "codex_f", email: "f@example.com", name: "F", plan: "team", current: true }],
    quotas: { codex_f: { status: "failed", updatedAt: now, data: null } },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown", "R2 P1-4: business-level failed quota in Gate 1 must yield unknown");

  // External email mismatch during Gate 1 -> unknown
  writeLocalCodexAuth(codexHome, {
    email: "different@example.com",
    planType: "team",
    userId: "u2",
    workspaceAccountId: "ws2",
  });
  scenario.quotas.codex_f = { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { hasCredits: true, balance: "50" } } };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 3);
  assert.equal(r.json.creditRiskStatus, "unknown", "R2 P1-4: external identity change in Gate 1 must yield unknown");
  assert.equal(r.json.creditBurnWarning, undefined);
  clearLocalCodexAuth(codexHome);
  fs.unlinkSync(rolloutPath);

  // Mid-refresh new active session caught by pre-write 2nd drain check with full Credit-risk classification!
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
  assert.equal(r.code, 3, "R2 P1-4: mid-refresh new session must block pre-write");
  assert.equal(r.json.reason, "sibling_sessions_still_running");
  assert.equal(r.json.creditBurnWarning, true, "R2 P1-4: pre-write 2nd drain check must classify Credit burn risk");
  assert.equal(r.json.creditRiskStatus, "armed");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), "No switch write may occur after pre-write drain block");
  fs.unlinkSync(rolloutPath);
  console.log("PASS Test 16 (R2 P1-4): Gate 1 business failed/ext mismatch -> unknown; pre-write 2nd drain classifies Credit risk");

  // TEST 17 (R2 P1-5): Unreadable nested session subdirectory & unreadable/non-dir MCP log dir -> drain_probe_failed (exit 3), no write!
  const lockedSubdir = path.join(codexHome, "sessions", "2026", "locked_sub");
  fs.mkdirSync(lockedSubdir, { recursive: true });
  const currentUser = os.userInfo().username;
  if (process.platform === "win32") {
    execFileSync("icacls", [lockedSubdir, "/deny", `${currentUser}:(OI)(CI)(R,RD)`], { stdio: "ignore" });
    denyDirsToRestore.push(lockedSubdir);
  } else {
    fs.chmodSync(lockedSubdir, 0o000);
    denyDirsToRestore.push(lockedSubdir);
  }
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
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 3, "R2 P1-5: unreadable nested sessions subdir MUST fail closed with exit 3");
  assert.equal(r.json.reason, "drain_probe_failed");
  assert.ok(r.json.drainCheck.probeErrors.length > 0);
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));

  // Restore ACL before testing MCP log dir error
  if (process.platform === "win32") {
    execFileSync("icacls", [lockedSubdir, "/remove:d", currentUser], { stdio: "ignore" });
  } else {
    fs.chmodSync(lockedSubdir, 0o755);
  }
  fs.rmSync(lockedSubdir, { recursive: true, force: true });
  denyDirsToRestore.pop();

  // MCP log dir pointing to a regular file (ENOTDIR) -> drain_probe_failed (exit 3)
  const fakeMcpFile = path.join(tmpDir, "not_a_dir.txt");
  fs.writeFileSync(fakeMcpFile, "hello");
  r = await runCli(["drain-check", "--platform", "codex", "--mcp-log-dir", fakeMcpFile], envBase);
  assert.equal(r.code, 3, "R2 P1-5: unreadable/non-dir --mcp-log-dir must propagate to probeErrors");
  assert.equal(r.json.clearToSwitch, false);
  assert.ok(r.json.probeErrors.length > 0);
  console.log("PASS Test 17 (R2 P1-5): Nested subdir & MCP log dir read errors fail closed with drain_probe_failed");

  // TEST 18 (R2 P1-6): summaryStale ranked behind fresh; useG1Credits:false -> autoFallbackRisk:false; balance:0 -> actionable:false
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
  assert.equal(r.json.usableCandidates[0].id, "ag_fresh", "R2 P1-6: fresh healthy account MUST beat summaryStale account");
  assert.equal(r.json.currentAccount.extraCredits.autoFallbackRisk, false, "R2 P1-6: useG1Credits:false must disable autoFallbackRisk");
  assert.equal(r.json.currentAccount.extraCredits.actionable, true);

  // Also verify switch --platform codex ranks fresh ahead of stale (status: "stale") and emits staleQuotaNote when only stale remains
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
  assert.equal(r.json.wouldSwitchTo.id, "codex_fresh", "R2 P1-6: switch MUST pick fresh over stale");

  // Depleted credits { enabled: true, balance: 0 } -> actionable: false, autoFallbackRisk: false
  scenario = {
    accounts: [{ id: "codex_dep", email: "dep@example.com", name: "Dep", plan: "team", current: true }],
    quotas: { codex_dep: { status: "available", updatedAt: now, data: { hourly: { remainingPercent: 0, resetAt: now + 3600 }, credits: { enabled: true, hasCredits: true, balance: 0 } } } },
  };
  r = await runCli(["status", "--platform", "codex"], envBase);
  assert.equal(r.json.accounts[0].extraCredits.actionable, false, "R2 P1-6: balance:0 without unlimited must NOT be actionable");
  assert.equal(r.json.accounts[0].extraCredits.autoFallbackRisk, false);
  console.log("PASS Test 18 (R2 P1-6): summaryStale fresh-first, useG1Credits:false & depleted balance:0 exact");

  // TEST 19 (R2 P1-7): already_switched_externally under --dry-run emits onSuccessfulSwitch (NOT postSwitchSyncHint); tight --max-chars preserves dryRun & creditRiskStatus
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
  assert.equal(r.json.dryRun, true, "R2 P1-7: --dry-run must preserve dryRun:true on already_switched_externally");
  assert.equal(r.json.postSwitchSyncHint, undefined, "R2 P1-7: --dry-run must NOT emit postSwitchSyncHint on already_switched_externally");
  assert.ok(r.stdout.length <= 512);
  console.log("PASS Test 19 (R2 P1-7): already_switched_externally --dry-run & 512-char truncation clean");

  // TEST 20 (R2 P1-8): Deeply nested receipt (>5 levels) & JSON-formatted error strings zero secret leak!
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
  assert.ok(!r.raw.includes("DEEP_SECRET_NEVER_LEAK_999"), "R2 P1-8: depth>5 secret must NOT leak");
  assert.ok(r.raw.includes("[OMITTED_MAX_DEPTH]"), "R2 P1-8: depth>5 must emit [OMITTED_MAX_DEPTH]");
  r = await runCli(["status", "--platform", "codex"], envBase);
  assert.ok(!r.raw.includes("JSON_SECRET_AAA") && !r.raw.includes("TOK_BBB") && !r.raw.includes("KEY_CCC"), "R2 P1-8: JSON error secrets must be redacted");
  scenario.switchReceipt = undefined;
  console.log("PASS Test 20 (R2 P1-8): Deeply nested receipt omitted at depth>5 & JSON error secrets 100% redacted");

  // TEST 21 (R2 P2-2): recoveryResetAtIncomplete preserved in full account, accountsWithCreditsOnly[], and bounded projection
  scenario = {
    accounts: [
      { id: "codex_a", email: "a@example.com", name: "A", plan: "team", current: true },
    ],
    quotas: {
      codex_a: {
        status: "available",
        updatedAt: now,
        data: {
          hourly: { remainingPercent: 0, resetAt: now + 3600 },
          weekly: { remainingPercent: 0 }, // missing resetAt!
          resetCreditsAvailable: 1,
        },
      },
    },
  };
  r = await runCli(["switch", "--platform", "codex", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.reason, "no_usable_accounts");
  assert.equal(r.json.accounts[0].recoveryResetAtIncomplete, true);
  assert.equal(r.json.accountsWithCreditsOnly[0].recoveryResetAtIncomplete, true, "R2 P2-2: preserved in accountsWithCreditsOnly");

  // Also test bounded projection preserves recoveryResetAtIncomplete!
  r = await runCli(["switch", "--platform", "codex", "--max-chars", "1200", "--dry-run"], envBase);
  assert.equal(r.code, 2);
  assert.equal(r.json.truncated, true);
  assert.equal(r.json.accountsWithCreditsOnly[0].recoveryResetAtIncomplete, true, "R2 P2-2: preserved in projected accountsWithCreditsOnly");
  console.log("PASS Test 21 (R2 P2-2): recoveryResetAtIncomplete preserved across full, creditsOnly, and bounded output");

  // TEST 22 (R3 P0-1): Reverse identity conflict — Cockpit index=B (creditOnly), local auth=A (exhausted, stale cache 90%), healthy C -> NEVER already_switched_externally(A); auto-selects C!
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
  assert.equal(r.code, 0, "R3 P0-1: reverse conflict with --current-exhausted must switch to C");
  assert.equal(r.json.switched, true);
  assert.equal(r.json.targetAccount.id, "codex_c");
  assert.ok(commandTrace.includes("switch:codex_c") && !commandTrace.includes("switch:codex_a"));

  // Without --current-exhausted, local=A while Cockpit=B must return external_identity_mismatch (never fake already_switched_externally on A)
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-a", "--from-email", "a@example.com", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1, "R3 P0-1b: Cockpit=B while client still on A without --current-exhausted must exit 1");
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.equal(r.json.postSwitchSyncHint, undefined);
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 22 (R3 P0-1): Reverse identity conflict enforces effectiveExhaustedIds before Gate 2 decision");

  // TEST 23 (R3 P1-1): Pre-write auth.json disappears / loses key fields / appears from null -> external_identity_mismatch, ZERO writes!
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
    assert.equal(r.code, 1, `R3 P1-1 (${mode}): must fail closed with exit 1`);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.ok(!commandTrace.some((c) => c.startsWith("switch:")), `R3 P1-1 (${mode}): zero switch writes`);
  }
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 23 (R3 P1-1): Pre-write identity disappear / field loss / sudden appearance all fail closed");

  // TEST 24 (R3 P1-2): Receipt target account conflict & non-Codex weak/queued receipts rejected!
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
  assert.equal(r.code, 1, "R3 P1-2: receipt pointing to wrong accountId MUST be rejected");
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  assert.equal(r.json.postSwitchSyncHint, undefined);

  // Non-Codex bare accountId without positive confirmation or queued effect rejected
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
  assert.equal(r.code, 1, "R3 P1-2: bare accountId without success signal must be rejected");
  assert.equal(r.json.reason, "switch_receipt_unconfirmed");
  scenario.switchReceipt = { effect: "queued", accountId: "cl_b" };
  r = await runCli(["switch", "--platform", "claude_manager", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 1, "R3 P1-2: queued effect must be rejected");
  scenario.switchReceipt = undefined;
  console.log("PASS Test 24 (R3 P1-2): Conflicting receipt accountId & unconfirmed non-Codex receipts rejected");

  // TEST 25 (R3 P1-3): quotaStatus:"unknown" blocked consistently across auto & --to; stale external switch emits staleQuotaNote + creditGuardNote + reconcileQuota:false first!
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
  assert.equal(r.code, 2, "R3 P1-3: quotaStatus:unknown must NOT be auto-selected");
  assert.equal(r.json.reason, "quota_status_unverified");

  // External switch onto stale account with auto-fallback Credits -> staleQuotaNote + creditGuardNote + reconcileQuota:false first!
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
  assert.ok(r.json.staleQuotaNote, "R3 P1-3: stale external switch must emit staleQuotaNote");
  assert.ok(r.json.creditGuardNote, "R3 P1-3: Credit-armed external switch must emit creditGuardNote");
  assert.match(r.json.postSwitchSyncHint, /reconcileQuota:false/i, "R3 P1-3: stale external switch must verify reconcileQuota:false first");
  console.log("PASS Test 25 (R3 P1-3): quotaStatus:unknown unified & stale external switch carries stale/credit guards");

  // TEST 26 (R3 P1-4): Antigravity useG1Credits:true + g1Credits:{balance:0,unlimited:false} -> NO false autoFallbackRisk / actionable!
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
  assert.equal(r.json.currentAccount.extraCredits.autoFallbackRisk, false, "R3 P1-4: explicit balance:0 overrides useG1Credits:true");
  assert.equal(r.json.currentAccount.extraCredits.actionable, false, "R3 P1-4: explicit balance:0 is NOT actionable");
  assert.equal(r.json.currentAccount.extraCredits.burnRiskActive, false);
  console.log("PASS Test 26 (R3 P1-4): Antigravity useG1Credits:true with balance:0 yields zero false burn risk/actionable");

  // TEST 27 (R3 P1-5): --max-chars 512 on success, restart-failure (exit 4), and stale dry-run -> valid JSON, <=512, COMPLETE hints (never cut mid-token)!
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
  assert.match(r.json.postSwitchSyncHint, /codex_reconnect\(\{\}\).*reconcileQuota:true.*resume/i, "R3 P1-5: Stage 3 hint must be complete");

  // Desktop restart failure (exit 4) at --max-chars 512
  r = await runCli(
    ["switch", "--platform", "codex", "--launch-client", "--desktop-exe", path.join(tmpDir, "missing_desktop.exe"), "--max-chars", "512", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 4, "R3 P1-5: failed desktop launch must exit 4");
  assert.ok(r.stdout.length <= 512, `R3 P1-5: exit-4 stdout.length ${r.stdout.length} must be <= 512`);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.reason, "switched_but_instance_restart_failed");
  assert.match(r.json.postSwitchSyncHint, /do NOT re-switch.*codex_reconnect\(\{\}\).*reconcileQuota:true/i);

  // Stale target dry-run at --max-chars 512 preserves summaryStale & complete reconcileQuota:false preview hint
  scenario.quotas.codex_b = { status: "stale", updatedAt: now - 3600, data: { hourly: { remainingPercent: 100, resetAt: now + 3600 } } };
  r = await runCli(["switch", "--platform", "codex", "--max-chars", "512", "--dry-run"], envBase);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.length <= 512);
  assert.equal(r.json.dryRun, true);
  assert.equal(r.json.summaryStale, true);
  assert.match(r.json.onSuccessfulSwitch, /reconcileQuota:false.*reconcileQuota:true/i);
  console.log("PASS Test 27 (R3 P1-5): --max-chars 512 preserves complete executable hints across success, exit-4, and stale dry-run");

  // TEST 28 (R3 P1-6): Local Codex rollout quota error containing fake secrets -> ZERO plaintext leak across drain-check, dry-run, and allow-switch!
  const secretRolloutPath = path.join(nestedSessionsDir, "rollout-2026-12-13T08-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl");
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
    assert.ok(!r.raw.includes("ROLLOUT_SECRET_999"), `R3 P1-6 (${args[0]}): access_token leaked!`);
    assert.ok(!r.raw.includes("sk-rolloutSecretKey1234567890"), `R3 P1-6 (${args[0]}): sk- key leaked!`);
  }
  fs.unlinkSync(secretRolloutPath);
  console.log("PASS Test 28 (R3 P1-6): Rollout error secrets 100% redacted across drain-check, dry-run, and switch");

  // TEST 29 (R4 P0-1): Same email/plan/userId A(WA, exhausted) & B(WB, healthy) + C, Cockpit index=B -> WA vs WB diverge!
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
  // WA + --current-exhausted -> MUST NOT falsely return already_switched_externally; executes real switch away from A!
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "same@example.com", "--current-exhausted", "--no-restart-instances", "--allow-switch"],
    envBase,
  );
  assert.equal(r.code, 0);
  assert.equal(r.json.switched, true, "R4 P0-1: client still on WA must actually switch, NOT fake already_switched_externally");
  assert.notEqual(r.json.targetAccount.id, "codex_a");
  assert.ok(commandTrace.some((c) => c.startsWith("switch:") && c !== "switch:codex_a"));

  // WA WITHOUT --current-exhausted -> external_identity_mismatch (exit 1)
  r = await runCli(
    ["switch", "--platform", "codex", "--from-account-id", "codex_a", "--from-workspace-id", "ws-wa", "--from-email", "same@example.com", "--dry-run"],
    envBase,
  );
  assert.equal(r.code, 1, "R4 P0-1: WA without --current-exhausted must return external_identity_mismatch");
  assert.equal(r.json.reason, "external_identity_mismatch");

  // Control group: local client IS WB -> already_switched_externally for codex_b!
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
  assert.equal(r.json.reason, "already_switched_externally", "R4 P0-1 control: client truly on WB returns already_switched_externally");
  assert.equal(r.json.currentAccount.id, "codex_b");
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 29 (R4 P0-1): Same-identity multi-workspace WA vs WB cleanly diverge");

  // TEST 30 (R4 P1-1): Different identities A(synced 0%!) & B, Cockpit index=B, client=A, WITHOUT --current-exhausted -> external_identity_mismatch (no write!)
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
  assert.equal(r.code, 1, "R4 P1-1: reverse identity conflict without --current-exhausted must exit 1 even when A is synced 0%");
  assert.equal(r.json.reason, "external_identity_mismatch");
  assert.ok(!commandTrace.some((c) => c.startsWith("switch:")));
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 30 (R4 P1-1): Reverse conflict without --current-exhausted returns external_identity_mismatch regardless of A cache");

  // TEST 31 (R4 P1-2): Early-return branches (already_switched_externally & current_account_still_usable) detect mid-refresh auth.json change!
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
    assert.equal(r.code, 1, `R4 P1-2 (${branch}): mid-refresh auth change must block early return`);
    assert.equal(r.json.reason, "external_identity_mismatch");
    assert.equal(r.json.postSwitchSyncHint, undefined);
  }
  clearLocalCodexAuth(codexHome);
  console.log("PASS Test 31 (R4 P1-2): Early-return branches re-verify local identity after quota refresh");

  // TEST 32 (R4 P1-3): Conflicting multi-field switch receipts rejected; consistent multi-field receipt accepted!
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
    assert.equal(r.code, 1, `R4 P1-3: conflicting receipt ${JSON.stringify(conflictReceipt)} must exit 1`);
    assert.equal(r.json.reason, "switch_receipt_unconfirmed");
    assert.equal(r.json.postSwitchSyncHint, undefined);
  }
  scenario.switchReceipt = { effect: "client_credentials_applied", accountId: "codex_b", targetAccountId: "codex_b" };
  r = await runCli(["switch", "--platform", "codex", "--no-restart-instances", "--allow-switch"], envBase);
  assert.equal(r.code, 0, "R4 P1-3: consistent multi-field receipt must succeed");
  assert.equal(r.json.switched, true);
  scenario.switchReceipt = undefined;
  console.log("PASS Test 32 (R4 P1-3): Multi-field receipt conflicts rejected & consistent receipts accepted");

  // TEST 33 (R4 P1-4): summaryStale + exit 4 desktop restart failure + --max-chars 512 preserves complete order!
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
  assert.equal(r.code, 4, "R4 P1-4: stale target with failed desktop launch must exit 4");
  assert.ok(r.stdout.length <= 512, `R4 P1-4: stdout.length ${r.stdout.length} must be <= 512`);
  assert.equal(r.json.switched, true);
  assert.equal(r.json.summaryStale, true);
  assert.match(
    r.json.postSwitchSyncHint,
    /do NOT re-switch.*reconcileQuota:false.*codex_reconnect\(\{\}\).*reconcileQuota:true.*resume/i,
    "R4 P1-4: exit-4 stale 512-char hint must preserve full no-reswitch + live-verify + reconnect + resume sequence",
  );
  console.log("PASS Test 33 (R4 P1-4): summaryStale + exit 4 + --max-chars 512 preserves complete recovery sequence");

  console.log("\nALL 33 COMPREHENSIVE ROUND 1-4 E2E REGRESSION TESTS PASSED!");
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
