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

1. **一次只读确认**。收到 `waiting_quota`、限流或发现周期额度归零时，从客户端或可选桥接读取生效邮箱、工作空间 ID、套餐类型、周期余量与自动扣费风险。复用本轮有效结果。兼容接口传 `{ includeIdentity: true, includeRateLimits: true, reconcileQuota: false }`。
   - 记下读取请求发出时刻 `OBSERVED_AT`（秒、毫秒或 ISO 时间），也可复用 `waiting_quota` 触发时间或已有 `status` / `drain-check` 的 `observedAtIso`。缺失时省略 `--observed-at`，脚本以启动时刻和来源身份兜底。
   - 任一套餐窗口 `remainingPercent <= 0` 或 `usedPercent >= 100` 即耗尽，即使仍允许调用。**若身份明确、实时确认所有套餐窗口均有余量且允许正常使用、无待核验的切号回执，直接进入第 3 步**，跳过脚本和旧日志。`autoFallbackRisk: true` 不影响使用健康套餐，续跑不得消耗 `Credit`。
   - **不要先单跑 `drain-check` 或 `status`（含无 `--refresh`），勿与只读确认并行调用脚本，也不要拉全量无过滤会话列表**。手动或外部切号由脚本检测。已知同账号仍有在途请求时按下方风险分流。
2. **套餐归零后一步执行 `switch --allow-switch`**。以已加载的 `SKILL.md` 所在目录为根，代入上一步取得的原身份。以下为 Codex 示例。

   ```bash
   node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --allow-switch
   ```

   - **个人号即使工作空间名为空，有账号或工作空间 UUID（如 `rateLimits.accountId`）仍传 `--from-workspace-id`**。无工作空间的平台省略。已知原 Cockpit ID 时加 `--from-account-id <id>`，无需为查 ID 刷全池。同邮箱多套餐可加 `--from-plan <plan>`。客户端已确认归零且缓存可能滞后时加 `--current-exhausted`。默认 `--strategy nearest-deadline`，可按用户要求调整策略或用 `--to <id>`。
   - 单次调用完成宿主自保护、排空、多工作空间核验、缓存初筛、按需实时刷新、持锁复核、切号和运行中桌面重启。只自动切入实时核实 `usable === true` 的套餐号。转入后台时等待原回执，禁止重切。
   - **检测到外切即停止覆写，包括切回原号**。遇 `external_switch_detected` 或 `external_identity_mismatch`，暂停派发，结合 [`switchDetected`](references/protocol-and-quotas.md#切号观察与互斥) 只读复核（`reconcileQuota: false`）。客户端、本地凭据与 Cockpit 唯一对应且实时套餐可用时直接进入第 3 步，否则暂停报告。禁止自动重切。
3. **重载并续跑**。退出码 `0` 的 `switched: true`、`already_switched_externally` 或上步复核通过时，按需重载认证。`current_account_still_usable` 可沿用原号。摘要过期先按下方规则核验。
   - 长驻桥接仍用旧号时重连，已确认生效则跳过重连。摘要新鲜或只读复核通过后，一次查询身份与限额并允许对账恢复（`reconcileQuota: true`），同轮按 `threadId` 查看原会话。
   - 确认生效身份和套餐余量。已 `running` 则跟进。仍挂起且有未完成任务时优先用宿主恢复机制激活。必须发消息、意图明确且无变更时只发 `"Continue"`，有变更仅补简短增量。已完成则按原授权推进或交付，保留待确认项。

## 异常与确认边界

- **扣费与在途请求**。无自动扣费风险时等待同账号在途请求自然完成。套餐归零且已开启自动扣费或 `creditBurnWarning: true` 时，停止派发，仅在授权范围内暂停或中断已核实的同账号扣费会话。无法确认风险、身份或排空状态时暂停并报告。详见[排空与止损](references/drain-and-recovery.md#活跃会话排空核查载荷)。
- **回执与过期摘要**。`switch_receipt_unconfirmed` 先只读查明[最终写盘结果](references/drain-and-recovery.md#切号前双重核验载荷)，禁止重试。该结果明确后，或遇 `staleQuotaNote` / `summaryStale: true`（含成功外切），先[只读核验](references/drain-and-recovery.md#可选持久化桥接适配)身份与实时套餐，唯一一致且可用才按第 3 步对账恢复。仍不明则暂停报告。
- **退出码**。`1` 只读复核身份与回执。`2` 按 [reason](references/drain-and-recovery.md#全池不可用状态与恢复时间) 分流，查询失败或筛选排除不能判为全池耗尽。`3` 排空、宿主自保护或探测异常阻断，禁止绕过。`4` 凭据已落盘，仅修复[桌面重启](references/drain-and-recovery.md#桌面实例切号重启流程)，禁止重切。
- **人工确认**。严禁自行启用或消耗付费、AI、超额 `Credit`、切入纯余额账号或兑换重置卡。确认全池耗尽（`no_usable_accounts`）时停派，汇报 `nextEarliestResetAt` 与 `accountsWithCreditsOnly`，等待用户决定。

## 运行与排障

- [核心 CLI](scripts/cockpit_switch.mjs) 需 Node.js `22.13.0+`，无第三方依赖，桥接可选。仅连接本地回环 `ws://127.0.0.1:<ws_port>`（`~/.cockpit_tools/server.json`，`automation_version === 1`）。JSON 默认脱敏凭据与认证头，公开分享时加 `--public-safe` 隐去邮箱、路径与个人标识。
- 仅在手动巡检、排障或 `switch` 非零退出后按需单跑 `drain-check`、`status --refresh`。用 `platforms` 查平台、`instances` 查桌面、`switch --dry-run` 预览。详见[命令与协议](references/protocol-and-quotas.md#脚本子命令与返回码契约)、[额度判定](references/protocol-and-quotas.md#credit-隔离与防误用细则)和[选号策略](references/drain-and-recovery.md#候选账号排序公式)。
