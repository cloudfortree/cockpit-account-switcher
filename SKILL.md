---
name: cockpit-account-switcher
description: >-
  Automatically rotate accounts via Cockpit-Tools local WebSocket automation and
  resume authorized interrupted or pending tasks whenever included periodic quota
  reaches 0% while another usable plan account exists. After an external switch,
  verify the active identity and live plan quota before resuming. Never spend
  paid, AI, overage, or reset Credits without explicit approval. Pause if the pool
  is exhausted or identity, write outcome, or drain status remains unverified.
  Use for quota limits, inspection, or rotation across Codex, Antigravity, Claude,
  Cursor, Windsurf, Copilot, and other Cockpit-Tools platforms. Skip single-account
  client operations without rotation and end-user auth code.
license: GPL-3.0-only
---

# 多账号额度协同与自动切号

适用于用户已授权自动轮换、账号在授权范围内且宿主允许切号的场景。常规流程只需本页，尽量 **1 轮确认 + 1 轮切换**，长驻桥接最多再用 **1 轮重连恢复**。

## 常规自动切号

1. **一次只读确认**。收到限流、周期额度归零提示或可选桥接的额度等待事件时，从客户端或可选桥接无副作用只读读取生效邮箱、工作空间 ID、套餐类型、周期余量与自动扣费风险（使用带自动恢复开关的桥接时本次须关闭），并复用本轮结果。
   - 记下读取请求发出时刻 `OBSERVED_AT`（秒、毫秒或 ISO 时间），也可复用限额/额度等待事件触发时间或已有 `status` / `drain-check` 的 `observedAtIso`。缺失时省略 `--observed-at`，脚本以启动时刻和来源身份兜底。
   - 任一套餐窗口 `remainingPercent <= 0` 或 `usedPercent >= 100` 即耗尽，即使仍允许调用。**若身份明确、实时确认所有套餐窗口均有余量且允许正常使用、无待核验的切号回执，直接进入第 3 步**，跳过脚本和旧日志。`autoFallbackRisk: true` 不影响使用健康套餐，续跑不得消耗 `Credit`。
   - **不要先单跑 `drain-check` 或 `status`（含无 `--refresh`），勿与只读确认并行调用脚本，也不要拉全量无过滤会话列表**。手动或外部切号由脚本检测。已知同账号仍有在途请求时按下方风险分流。
2. **套餐归零后一步执行 `switch --allow-switch`**。以已加载的 `SKILL.md` 所在目录为根，代入上一步取得的原身份。以下为 Codex 示例。

   ```bash
   node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --allow-switch
   ```

   - **个人号即使工作空间名为空，有账号或工作空间 UUID（如 `rateLimits.accountId`）仍传 `--from-workspace-id`**。无工作空间的平台省略。已知原 Cockpit ID 时加 `--from-account-id <id>`，无需为查 ID 刷全池。同邮箱多套餐可加 `--from-plan <plan>`。客户端已确认归零且缓存可能滞后时加 `--current-exhausted`。候选排序支持 `--strategy most-remaining` / `earliest-reset` / `nearest-deadline`（CLI 默认，可按用户要求覆盖）或 `--to <id>`。
   - 单次调用完成宿主自保护、排空、多工作空间核验、缓存初筛、按需实时刷新、持锁复核、切号和运行中桌面重启。只自动切入实时核实 `usable === true` 的套餐号。转入后台时等待原回执，禁止重切。
   - **检测到外切即停止覆写，包括切回原号**。遇 `external_switch_detected` 或 `external_identity_mismatch`，暂停派发并结合 [`switchDetected`](references/protocol-and-quotas.md#切号观察与互斥) 无副作用只读复核；客户端、本地凭据与 Cockpit 唯一对应且实时套餐可用时直接进入第 3 步，属 `platform_lock` / `cockpit_switch_busy` 并发过渡且原号仍耗尽时按[排空与等待](references/drain-and-recovery.md#活跃会话排空核查载荷)有限延时复核，否则暂停报告。禁止自动重切。
3. **重载并续跑**。退出码 `0` 的 `switched: true`、`already_switched_externally` 或上步复核通过时，按需重载认证。`current_account_still_usable` 可沿用原号。摘要过期先按下方规则核验。
   - 长驻桥接仍持有旧号时按其接口重连，已确认生效则跳过重连。摘要新鲜或只读复核通过后，核实新号生效身份与实时套餐余量并检查原会话状态；配置了持久化桥接时按[桥接适配](references/drain-and-recovery.md#可选持久化桥接适配)对账恢复。
   - 确认生效身份和套餐余量。已运行则跟进。仍挂起且有未完成任务时优先用宿主恢复机制激活。必须发消息、意图明确且无变更时只发简短继续提示（如 `"Continue"` 或与对话语言一致的等价短语），有变更仅补简短增量。已完成则按原授权推进或交付，保留待确认项。

## 异常与确认边界

- **扣费、在途与合理等待**。无自动扣费风险时（客户端已确认无自动扣费时，仅因 Cockpit 缺标志返回的 `creditRiskStatus: "unknown"` 不视作风险未明），遇 `sibling_sessions_still_running`、切号过渡或桥接重连忙，核对运行进展并做非阻塞等待（回调监听或有限单次延时重检，勿忙轮询、勿首次受阻即中断打扰用户）；仅在确认自动扣费/`creditBurnWarning: true`（授权内止损同号扣费会话）、卡在阻塞审批、超时无进展或风险/身份/排空确不可核实时暂停报告。详见[排空与止损](references/drain-and-recovery.md#活跃会话排空核查载荷)。
- **回执与过期摘要**。`switch_receipt_unconfirmed` 先只读查明[最终写盘结果](references/drain-and-recovery.md#切号前双重核验载荷)，禁止重试。该结果明确后，或遇 `staleQuotaNote` / `summaryStale: true`（含成功外切），先[只读核验](references/drain-and-recovery.md#切号前双重核验载荷)身份与实时套餐，唯一一致且可用才按第 3 步恢复。仍不明则暂停报告。
- **reason 与退出码**。优先按 JSON `reason` 分流（部分 Shell 包装调用如 `pwsh -Command` 可能将非零退出码折算为 `1`）：`1` 复核身份/回执（`target_reauth_required` 为未写盘需重登）；`2` 按 [reason](references/drain-and-recovery.md#全池不可用状态与恢复时间) 分流（查询失败或筛选排除非全池耗尽）；`3` 排空、宿主自保护或探测异常阻断（含 `codex_process_probe_failed`，禁绕过）；`4` 凭据已落盘，仅修复[桌面重启](references/drain-and-recovery.md#桌面实例切号重启流程)（禁重切）。
- **人工确认**。严禁自行启用或消耗付费、AI、超额 `Credit`、切入纯余额账号或兑换重置卡。确认全池耗尽（`no_usable_accounts`）时停派，汇报 `nextEarliestResetAt` 与 `accountsWithCreditsOnly`，等待用户决定。

## 运行与排障

- [核心 CLI](scripts/cockpit_switch.mjs) 需 Node.js `22.13.0+`，无第三方依赖，桥接可选。仅连接本地回环 `ws://127.0.0.1:<ws_port>`（`~/.cockpit_tools/server.json`，`automation_version === 1`）。JSON 默认脱敏凭据与认证头，公开分享时加 `--public-safe` 隐去邮箱、路径与个人标识。
- 仅在手动巡检、排障或 `switch` 非零退出后按需单跑 `drain-check`、`status --refresh`。用 `platforms` 查平台、`instances` 查桌面、`switch --dry-run` 预览。详见[命令与协议](references/protocol-and-quotas.md#脚本子命令与返回码契约)、[额度判定](references/protocol-and-quotas.md#credit-隔离与防误用细则)和[选号策略](references/drain-and-recovery.md#候选账号排序公式)。
