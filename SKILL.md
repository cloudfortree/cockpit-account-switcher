---
name: cockpit-account-switcher
description: >-
  Automatically rotate accounts via Cockpit-Tools local WebSocket automation and
  resume authorized interrupted or pending tasks whenever included periodic quota
  reaches 0% while another usable plan account exists. Strictly prohibit
  autonomous consumption of paid, AI, overage, or reset Credits, requiring user
  confirmation for Credit usage, confirmed full-pool exhaustion, or unverified
  identity/drain states. Use when usage or rate limits trigger, included quota
  hits 0%, or accounts need inspection or switching across Codex, Antigravity,
  Claude, Cursor, Windsurf, Copilot, and other Cockpit-Tools platforms; skip for
  single-account client operations without rotation or end-user auth code.
license: GPL-3.0-only
---

# 多账号额度协同与自动切号

通过 `Cockpit-Tools` 本地自动化协议与宿主/客户端能力，在用户已授权自动轮换的前提下，于套餐内周期额度耗尽时完成在途会话核查、单步账号切换、运行中桌面客户端按原态重启、服务凭据重载与任务恢复，同时严格隔离非套餐 `Credit`。

## 分层调用契约

- **核心独立 CLI**：[cockpit_switch.mjs](scripts/cockpit_switch.mjs) 不依赖任何外部 npm 包或 MCP 服务（需 Node.js `22.13.0+`），仅连接本地回环 `ws://127.0.0.1:<ws_port>`（`~/.cockpit_tools/server.json`，`automation_version === 1`）。调用时基于已加载 `SKILL.md` 所在目录定位脚本；`stdout` 经凭据/认证头脱敏后输出合法 JSON，公开分享诊断输出时追加 `--public-safe` 隐去邮箱、本机路径与个人标识。
- **自动执行与人工确认分界**：
  - **授权自动轮换**：在用户已授权自动切号、目标账号属于授权范围且宿主允许相关操作时，任一套餐周期窗口归零且池内存在其他已核实 `usable === true` 套餐号，单步执行 `switch --allow-switch`、重载认证并继续未完成任务（`--dry-run` 仅作可选预览）。
  - **人工确认与安全停顿**：涉及动用/开启付费、`AI`、超额 `Credit`，兑换重置卡，切入纯余额账号，已确认全池套餐耗尽，或宿主审批策略/身份与排空状态无法确认时，停止派发并向用户汇报等待确认（配额拉取失败、身份冲突或筛选条件过窄优先按只读诊断核验，不误报为全池耗尽）。
- **可选持久化桥接适配**：若宿主配置了具备身份查询、会话管理、认证重连与任务恢复能力的持久化桥接（如兼容的 Codex `app-server` MCP 服务），按 [可选持久化桥接适配](references/drain-and-recovery.md#可选持久化桥接适配) 联动；未配置时仅依赖核心 CLI 与客户端自身重载能力，无法确认在途会话或自动扣费风险时停止自动切号并报告待核验状态。

## 工具与命令路由表

| 入口或能力 | 核心用途 | 参数与协议参考 |
| :--- | :--- | :--- |
| `node scripts/cockpit_switch.mjs platforms` | 列出内置及实时受支持平台标识符（`--live` 向本地 Cockpit 查询） | [全量支持平台与限额结构](references/protocol-and-quotas.md#全量支持平台与限额结构) |
| `node scripts/cockpit_switch.mjs status` | 读取账号套餐周期额度、附加 `Credit` 风险标识、生效身份、桌面运行态及候选列表 | [脚本子命令与返回码契约](references/protocol-and-quotas.md#脚本子命令与返回码契约) |
| `node scripts/cockpit_switch.mjs instances` | 探测目标平台默认桌面端主进程运行态、隔离多开实例与启动入口 | [桌面实例切号重启流程](references/drain-and-recovery.md#桌面实例切号重启流程) |
| `node scripts/cockpit_switch.mjs drain-check` | 探测同平台活跃会话，输出 `drainState`（活跃未结、探测异常或无内置探测能力均以退出码 `3` 阻断） | [活跃会话排空核查载荷](references/drain-and-recovery.md#活跃会话排空核查载荷) |
| `node scripts/cockpit_switch.mjs switch` | 单次调用依次完成宿主进程树自保护、排空门禁、实时配额与多工作空间身份核验、切号及运行中桌面重启（`--allow-switch` / `--dry-run`） | [脚本子命令与返回码契约](references/protocol-and-quotas.md#脚本子命令与返回码契约) |
| 可选宿主 / MCP 桥接接口 | 当宿主具备持久化会话桥接时，用于核验实时身份/限额、止损中断扣费会话、重连服务与按终态续跑 | [可选持久化桥接适配](references/drain-and-recovery.md#可选持久化桥接适配) |
| 原生 `request.automation` WebSocket | 脚本外的底层回环协议契约（`platforms`、`list`、`quota`、`switch` 及网关成员池） | [本地 WebSocket 协议契约](references/protocol-and-quotas.md#本地-websocket-协议契约) |

## 自动切号与恢复流程

1. **套餐耗尽判定**：`usable` 仅认已核实的套餐内周期额度（全部生效窗口 `remainingPercent > 0` / `usedPercent < 100` 且 `creditOnly === false`），附加 `Credit` 与重置卡不计入。继续派发新请求前以最近有效客户端周期额度判定（过期/缺失时先刷新核验）；任一套餐周期归零——即使上个 Turn 正常收尾未报限流，或服务端因 `Credit` 回退仍返回允许调用——即进入切号流程。详见 [Credit 隔离与防误用细则](references/protocol-and-quotas.md#credit-隔离与防误用细则) 与 [多窗口限额与字段防误判](references/protocol-and-quotas.md#多窗口限额与字段防误判)。
2. **在途会话处理**：禁止在当前编排宿主自身活跃进程树内自切宿主平台（脚本基于系统进程树探测以退出码 `3` 阻断，不可由 `--ignore-running` 绕过；进程枚举异常亦阻断）。存在同账号在途会话时，以客户端实时数据优先核对自动扣费风险：
   - **无自动扣费风险（含仅持未兑换重置卡）**：等待同账号其余在途会话产出结果后再切号。
   - **自动扣费已开启且套餐归零**（或 `creditBurnWarning: true`）：在宿主与用户授权允许的前提下停止派发并暂停/中断已核实同账号扣费会话，复查排空确认空闲后切号；返回 `creditRiskStatus: "unknown"` 或 `drain_unverified` 时先做客户端核验再决定。详见 [活跃会话排空核查载荷](references/drain-and-recovery.md#活跃会话排空核查载荷)。
3. **自动切号**：排空确认空闲后读取客户端实时身份与周期窗口，单步执行 `switch --allow-switch` 并传入原身份标识与选号策略（客户端已归零而 Cockpit 缓存滞后时加 `--current-exhausted`），按 `switched: true`、`already_switched_externally`、`current_account_still_usable`、退出码 `1`（只读身份/回执复核）或退出码 `4`（凭据已落盘、仅重启桌面端、禁止重切）分流。详见 [切号前双重核验载荷](references/drain-and-recovery.md#切号前双重核验载荷)、[候选账号排序公式](references/drain-and-recovery.md#候选账号排序公式) 与 [桌面实例切号重启流程](references/drain-and-recovery.md#桌面实例切号重启流程)。
4. **认证重载与任务恢复**：切号或确认外部切至健康号后，重载客户端或长驻服务认证并按会话终态继续授权范围内的未完成任务（过期摘要须先核验实时额度再续跑）；若宿主配置了可选持久化 MCP 桥接，按 [可选持久化桥接适配](references/drain-and-recovery.md#可选持久化桥接适配) 重连对账并按六态分流续跑。详见 [长驻服务状态同步](references/drain-and-recovery.md#长驻服务状态同步)。
5. **全池耗尽处置**：退出码 `2` 时按 `reason` 精确分流（`no_eligible_candidates` / `quota_status_unverified` / `no_accounts_configured` / `explicit_target_unusable` 与 `no_usable_accounts`）；仅在确认全池套餐耗尽时停派并汇报 `nextEarliestResetAt` 及 `accountsWithCreditsOnly`，严禁自行消耗 `Credit` 或兑换重置卡。详见 [全池不可用状态与恢复时间](references/drain-and-recovery.md#全池不可用状态与恢复时间)。
