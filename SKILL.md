---
name: cockpit-account-switcher
description: >-
  Automatically rotate accounts via Cockpit-Tools local WebSocket automation and
  resume interrupted or pending tasks whenever included periodic quota reaches
  0% while another usable plan account exists, without pausing for user
  confirmation. Strictly prohibit autonomous consumption of paid, AI, overage,
  or reset Credits, requiring user confirmation only for Credit usage or
  confirmed full-pool exhaustion. Use when usage or rate limits trigger,
  included quota hits 0%, or accounts need inspection or switching across
  Codex, Antigravity, Claude, Cursor, Windsurf, Copilot, and other Cockpit-Tools
  platforms; skip for single-account codex-app thread operations without
  rotation (use antigravity-codex-bridge) or end-user auth code.
license: GPL-3.0-only
---

# 多账号额度协同与自动切号

通过 `Cockpit-Tools` 本地自动化协议与客户端桥接接口，在套餐内周期额度耗尽时全自动完成在途会话处理、账号切换、桌面客户端重启、长驻服务重连与任务恢复，同时严格隔离非套餐 `Credit`。

## 基础调用契约

- **单步切号脚本**：调用 [cockpit_switch.mjs](scripts/cockpit_switch.mjs) 连接本地回环 `ws://127.0.0.1:<ws_port>`（`~/.cockpit_tools/server.json`，`automation_version === 1`），`stdout` 仅输出脱敏合法 JSON；常规切号直接单步执行 `switch --allow-switch`（内置全部安全门禁与桌面重启，`--dry-run` 仅作可选预览）。
- **自动执行与人工确认分界**：
  - **全程自动**：任一套餐周期窗口归零且池内存在其他 `usable === true` 套餐号时，直接自动切号、重连并继续任务，禁止请示切号或切号后停顿复问。
  - **唯一人工确认场景**：仅在需要动用/开启付费、`AI`、超额 `Credit`，兑换重置卡，切入纯余额账号，或已确认全池套餐耗尽时，停止新请求并汇报等待确认（技术故障、身份冲突或筛选过窄先自动诊断核验，不误报为全池耗尽）。
- **关联 MCP 工具**：切换 `codex` 时配合 `codex-app` MCP 核验身份、管理会话与重连恢复（首次调用某工具前先读取 `<appDataDir>/mcp/codex-app/<toolName>.json`）。

## 工具与命令路由表

| 入口或工具 | 核心用途 | 参数与协议参考 |
| :--- | :--- | :--- |
| `node scripts/cockpit_switch.mjs platforms` | 列出内置及实时受支持平台标识符（`--live` 实时查询） | [全量支持平台与限额结构](references/protocol-and-quotas.md#全量支持平台与限额结构) |
| `node scripts/cockpit_switch.mjs status` | 读取账号套餐周期额度、附加 `Credit` 风险标识、生效身份、桌面运行态及候选列表 | [脚本子命令与返回码契约](references/protocol-and-quotas.md#脚本子命令与返回码契约) |
| `node scripts/cockpit_switch.mjs instances` | 只读探测目标平台默认桌面端主进程运行态、隔离多开实例与启动入口 | [桌面实例切号重启流程](references/drain-and-recovery.md#桌面实例切号重启流程) |
| `node scripts/cockpit_switch.mjs drain-check` | 探测同平台活跃会话（活跃未结或探测异常返回退出码 `3`） | [活跃会话排空核查载荷](references/drain-and-recovery.md#活跃会话排空核查载荷) |
| `node scripts/cockpit_switch.mjs switch` | 单次调用依次完成前置核验、切号与桌面实例重启（`--allow-switch`；`--dry-run` 可选预览） | [脚本子命令与返回码契约](references/protocol-and-quotas.md#脚本子命令与返回码契约) |
| `codex_status` / `codex_account` / `codex_reconnect` | 核查受管会话状态、核验生效身份与限额、空闲重启 `app-server` 并唤醒 `waiting_quota` | [长驻服务状态同步](references/drain-and-recovery.md#长驻服务状态同步) |
| `codex_interrupt` / `codex_goal` / `codex_send` / `codex_unsubscribe_thread` | 止损中断自动扣费会话、恢复 Goal、发送简短续跑指令、释放残留空闲订阅 | [活跃会话排空核查载荷](references/drain-and-recovery.md#活跃会话排空核查载荷) |
| 原生 `request.automation` WebSocket | 脚本外的底层回环协议契约（`platforms`、`list`、`quota`、`switch` 及网关成员池） | [本地 WebSocket 协议契约](references/protocol-and-quotas.md#本地-websocket-协议契约) |

## 自动切号与恢复流程

1. **套餐耗尽判定**：`usable` 仅认套餐内周期额度（全部生效窗口 `remainingPercent > 0` / `usedPercent < 100` 且 `creditOnly === false`），附加 `Credit` 与重置卡不计入。继续派发新 Turn 前以最近有效客户端周期额度判定（过期/缺失时只读刷新）；任一套餐周期归零——即使上个 Turn 正常收尾未报 `waiting_quota` 或因 `Credit` 回退未限流——即立刻切号。详见 [Credit 隔离与防误用细则](references/protocol-and-quotas.md#credit-隔离与防误用细则) 与 [多窗口限额与字段防误判](references/protocol-and-quotas.md#多窗口限额与字段防误判)。
2. **在途会话处理**：禁止在当前编排宿主自身活跃 Turn 期间自切宿主平台（脚本无条件退出码 `3` 阻断）。存在同账号在途会话时，以客户端实时数据优先核对自动扣费风险：
   - **无自动扣费风险（含仅持未兑换重置卡）**：等待同账号其余在途会话全部产出结果后再切号。
   - **自动扣费已开启且套餐归零**（或 `creditBurnWarning: true`）：停止派发并中断已核实同账号扣费会话（如 `codex_interrupt`），复查排空后立即切号；返回 `creditRiskStatus: "unknown"` 时先做客户端只读核验再分流。详见 [活跃会话排空核查载荷](references/drain-and-recovery.md#活跃会话排空核查载荷)。
3. **自动切号**：排空后读取客户端实时身份与周期窗口（Codex 调 `codex_account(includeIdentity: true, includeRateLimits: true, reconcileQuota: false)`），直接单步执行 `switch --allow-switch` 并传入原身份标识与选号策略（客户端已归零而 Cockpit 缓存滞后时加 `--current-exhausted`），按 `switched: true`、`already_switched_externally`、`current_account_still_usable`、退出码 `1`（只读复核）或退出码 `4`（仅重启桌面端、禁止重切）分流。详见 [切号前双重核验载荷](references/drain-and-recovery.md#切号前双重核验载荷)、[候选账号排序公式](references/drain-and-recovery.md#候选账号排序公式) 与 [桌面实例切号重启流程](references/drain-and-recovery.md#桌面实例切号重启流程)。
4. **任务恢复**：切号或确认外部切至健康号后，立刻重载长驻服务认证并按会话终态分流续跑——`codex-app` 依次调用 `codex_reconnect({})`、`codex_account(includeIdentity: true, includeRateLimits: true, reconcileQuota: true)` 与 `codex_status(..., reconcileQuota: true)`，未自动恢复的挂起会话恢复 Goal 或仅发简短续跑指令（如 `"继续任务"`），已完成且有既定下一步的直接推进下一步，绝不重发前序长段消息；重连遇活跃残留报错按 [残留订阅异常恢复](references/drain-and-recovery.md#残留订阅异常恢复) 处置。详见 [长驻服务状态同步](references/drain-and-recovery.md#长驻服务状态同步)。
5. **全池耗尽处置**：退出码 `2` 时按 `reason` 精确分流（`no_eligible_candidates` / `quota_status_unverified` / `no_accounts_configured` / `explicit_target_unusable` 与 `no_usable_accounts`）；仅确认全池套餐耗尽时停派并汇报 `nextEarliestResetAt` 及 `accountsWithCreditsOnly`，严禁自行消耗 `Credit` 或兑换重置卡。详见 [全池不可用状态与恢复时间](references/drain-and-recovery.md#全池不可用状态与恢复时间)。
