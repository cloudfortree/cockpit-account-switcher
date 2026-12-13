# Cockpit 自动化协议与多平台限额参考

返回 [主技能 cockpit-account-switcher](../SKILL.md) | 参阅 [活跃会话排空门禁与切号后恢复参考](drain-and-recovery.md)

## 目录

- [本地 WebSocket 协议契约](#本地-websocket-协议契约)
- [全量支持平台与限额结构](#全量支持平台与限额结构)
- [Credit 隔离与防误用细则](#credit-隔离与防误用细则)
- [多窗口限额与字段防误判](#多窗口限额与字段防误判)
- [脚本子命令与返回码契约](#脚本子命令与返回码契约)

## 本地 WebSocket 协议契约

Cockpit-Tools 桌面端启动后在 `~/.cockpit_tools/server.json`（可通过 `COCKPIT_SERVER_JSON` 或 `COCKPIT_TOOLS_HOME` 覆盖路径）维护本地自动化端点元数据：

```json
{
  "ws_port": 19527,
  "version": "1.5.5",
  "pid": 12345,
  "started_at": 1796180000,
  "auth_token": "<loopback-ephemeral-token>",
  "automation_version": 1
}
```

- **连接地址**：仅限本地回环 `ws://127.0.0.1:<ws_port>`，调用前校验 `automation_version === 1` 及非空 `auth_token`，切勿向标准输出或日志打印 `auth_token`。
- **请求帧（`request.automation`）**：
  ```json
  {
    "type": "request.automation",
    "payload": {
      "version": 1,
      "requestId": "<uuid-v4>",
      "authToken": "<server.auth_token>",
      "command": {
        "operation": "quota",
        "platform": "codex",
        "accountId": "<cockpit-account-id>",
        "refresh": true
      }
    }
  }
  ```
- **支持的 `command.operation` 变体**：
  - `platforms`：`{ "operation": "platforms" }`
  - `list`：`{ "operation": "list", "platform": "<platform>" }`
  - `quota`：`{ "operation": "quota", "platform": "<platform>", "accountId": "<id>", "refresh": true }`
  - `switch`：`{ "operation": "switch", "platform": "<platform>", "accountId": "<id>" }`
  - `api_members` / `api_add` / `api_remove`：网关成员池查询与增删（传入 `"accountIds": ["<id>"]`）
- **响应帧（`response.automation`）**：按相同 `requestId` 匹配；`payload.status === "ok"` 时读取 `payload.data`，为 `"error"` 时读取 `payload.code` 与 `payload.message`。

## 全量支持平台与限额结构

> **实机验证范围说明**：目前仅对 `codex` 完成过实机切号、桌面重启与长驻服务重连验证；其余受支持平台（如 `antigravity`、`claude_manager`、`cursor`、`windsurf`、`github-copilot` 等）当前仅基于 Cockpit-Tools 公开协议结构与隔离模拟验证，首次在非 Codex 平台实机执行切号前，建议先运行 `status --refresh` 与 `switch --dry-run` 核验真实载荷。

`AccountPlatform` 内置支持 23 个平台标识符（脚本同时动态透传服务端后续新增的平台标识符），`quota` 操作返回 `{ "status": "available" | "stale" | "unavailable" | "failed", "updatedAt": <unixSec>, "data": { ... } }`（空字段由服务端自动裁剪）：

| 平台标识符 | 典型额度窗口字段（`quota.data`） | 重置与附加到期字段 |
| :--- | :--- | :--- |
| `codex` | `hourly.remainingPercent`、`weekly.remainingPercent`（API Key 模式为 `providerUsage.remaining` / `quotaLimit` / `balance` / `quotaUnlimited`） | `hourly.resetAt`、`weekly.resetAt`、`resetCreditsAvailable`、`resetCreditsNextExpiresAt` |
| `antigravity`、`antigravity_ide` | `models[].remainingPercent`（优先取汇总窗口 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 及低余量异常模型）、`credits`、`forbidden`、`summaryStale` | 各模型项内 `resetAt` / `reset_time` |
| `claude_manager` | `fiveHour.usedPercent`、`sevenDay.usedPercent`、`sevenDaySonnet.usedPercent`、`extraUsage.usedPercent` | `fiveHour.resetAt`、`sevenDay.resetAt`、`sevenDaySonnet.resetAt`、`extraUsage.resetAt` |
| `windsurf` | `plan.dailyRemainingPercent`、`plan.weeklyRemainingPercent`、`plan.promptCredits`、`plan.flowCredits` | `plan.dailyResetAt`、`plan.weeklyResetAt`、`resetDate` |
| `github-copilot` | `windows.{completions,chat,premium_interactions}.{remainingPercent,remaining,entitlement,unlimited,hasQuota}`、`limited.{chat,completions}` | `resetDate`、`limitedResetAt` |
| `cursor` | `plan.usedPercent`、`sand` | `plan.resetDate` |
| `kiro` | `credits.{used,total}`、`bonus.{used,total,expiresInDays}` | `resetAt` |
| `qoder`、`qoder_cn` | `credits.{used,total,remaining,usedPercent}` | `resetAt`（存在时） |
| `zed` | `tokenSpend.{usedCents,limitCents,remainingCents}`、`editPredictions` | `billingPeriodEndAt` |
| `zcode` | `used`、`total`、`remaining` | `resetAt` |
| `trae`、`trae_solo`、`trae_cn`、`trae_solo_cn` | `basic.{used,total}`、`bonus.{used,total}`、`payAsYouGoAmount` | `planResetAt`、`resetDate` |
| `codebuddy`、`codebuddy_cn`、`codebuddy_cn_cli`、`workbuddy`、`workbuddy_ai` | `packages[].{name,total,remaining}` | `packages[].resetDate` |
| `minimaxcode` | `remaining`、`purchasedRemaining`、`giftedRemaining` | 随余额与赠送包周期变化 |
| `grok` | 原始 `quota` 快照（无独立 `Credit` 且状态为 `available`、未标记 `forbidden`/`exhausted` 时判定可用；未知新平台无周期窗口证据时不合成 `100%`） | `resetAt` / `resetDate`（存在时） |

## Credit 隔离与防误用细则

所有受管平台严格区分**套餐内周期额度**与**附加 / 超额 / 付费 / AI / 重置 Credit**；切号决策与 `cockpit_switch.mjs` 的 `usable` 字段仅认套餐内周期额度：

| 平台类别 | 计入 `usable` 的套餐内周期额度 | 严禁自主消耗的 `Credit` / 超额 / 余额字段 | 自动扣费回退风险与脚本归类 |
| :--- | :--- | :--- | :--- |
| `codex` | `hourly`（5h）、`weekly`（7d） | 客户端 `rateLimits.primary.credits`（`hasCredits` / `balance` / `unlimited`）、Cockpit `credits` / `extraUsage` / `overage`、`resetCreditsAvailable`（重置卡）、无周期窗口的 `providerUsage` API 余额 | `codex_credits` / `codex_extra_usage` / `provider_balance` 标为 `autoFallbackRisk: true`（`providerUsage` 标为 `creditOnly: true`、`usable: false`）；`reset_credits` 归入 `actionable: true` 且不计入 `usable` |
| `antigravity`、`antigravity_ide` | `models[]`（`gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 及模型项，`summary_exhausted === true` 按 `0%` 处理；`summaryStale: true` 或 `status: "stale"` 排在新鲜健康号之后并附 `staleQuotaNote`） | 分别检测 `credits`、`aiCredits`、`g1Credits` 与 `useG1Credits` | 任一独立池有正余量且未显式关闭即标为 `autoFallbackRisk: true`；`useG1Credits: false` 时 `autoFallbackRisk: false`（仍记 `actionable: true` 供全池汇报）；余额耗尽（`balance <= 0` 且非 `unlimited`）不标 `actionable` / `autoFallbackRisk` |
| `claude_manager` | `fiveHour`、`sevenDay`、`sevenDaySonnet` | 分别检测 `extraUsage` / `extra_usage`、`overageSpendLimit` 与 `resetCreditsAvailable` | 显式关闭（`enabled: false`）或超额预算已耗尽（`used >= limit` / `remaining <= 0` / `usedPercent >= 100`）时不标 `autoFallbackRisk`；历史月度已用仅记 `priorOverageRecorded: true`，不触发 `actionable` 或确认 |
| `windsurf` | `plan.dailyRemainingPercent`、`plan.weeklyRemainingPercent`（缺省时为带明确 `remaining` 或 `used` 的 `plan.promptCredits`） | 分别检测 `flexCredits`、`addOnCredits`、`overage` | 各自独立评估并合并风险，不计入 `usable` |
| `cursor` | `plan.usedPercent` | 分别检测 `onDemand`、`usageBased`、`extraUsage`、`overage`、`spend` | 各自独立评估并合并风险，不计入 `usable` |
| `trae*` | `basic.{used,total}` | `payAsYouGoAmount`、`bonus` | `pay_as_you_go` / `bonus_credits` 不计入 `usable` |
| `kiro`、`qoder*` | 周期计划 `credits.{used,total,remaining}` | `bonus`、`overage`、`extraUsage` | 仅周期计划配额计入 `usable`，`bonus` / `overage` 归入 `extraCredits` |
| `minimaxcode` | `giftedRemaining`（或未拆分的周期 `remaining`） | `purchasedRemaining` | `giftedRemaining <= 0` 且仅余 `purchasedRemaining > 0` 时同步标为 `creditOnly: true`、`usable: false` |
| `github-copilot`、`zcode`、`zed`、`codebuddy*`、`workbuddy*` 及通用平台 | 套餐内 `windows.*`（仅实际解析出窗口后才登记已处理键，不屏蔽 `limited.*` 补漏）/ `packages[]` / `tokenSpend`（支持 `remainingCents` 或 `usedCents`）/ `quota`（支持 `remaining` 或 `used`） | 分别检测 `overage`、`extraUsage`、`payAsYouGoAmount` 及独立 `credits` | 统一归入 `extraCredits`（显式耗尽 `balance <= 0` 且非 `unlimited` 不标 `actionable`）；无周期窗口证据且仅含附加 `Credit` 时标为 `creditOnly: true`、`usable: false`，不合成 `100%` 套餐 |

- **协议层禁止动作（未经用户明确确认严禁执行）**：
  1. 在任一套餐周期 `usedPercent >= 100` 时以 `ordinaryUsageAllowed: true` 或剩余 `Credit` 为由留在原号续发。
  2. 在参数、配置或桌面端自行开启 `useG1Credits: true`、`AI Credits` / `Extra Usage` 或点击付费确认。
  3. 自行兑换 `resetCreditsAvailable` 重置卡或消费 `bonus` / `purchasedRemaining` 附加包。
  4. 传 `--to <id> --force-current` 切入未核实、无余额或未经用户确认的纯 `Credit` 账号。
- **结构化风险字段语义**：`extraCredits` 区分 `present`（存在记录）、`actionable`（仍有可动用余额或未兑换重置卡）、`autoFallbackRisk`（未显式关闭且有自动回退剩余预算）、`burnRiskActive`（套餐归零/纯余额且存在自动回退风险）与 `priorOverageRecorded`（历史周期已用诊断，不触发确认）；健康 `usable === true` 账号永不输出确认字段。

## 多窗口限额与字段防误判

| 常见误判场景 | 真实协议与业务语义 | 规范判定方式 |
| :--- | :--- | :--- |
| 单一长周期窗口（如 `weekly` / `sevenDay`）显示有余量即认为账号可用，或忽略 `status: "failed"` / `summary_exhausted: true` | 多窗口平台各独立周期池构成与门（`AND`），且授权失效时 `quota.status` 会置为 `failed` 或 `unavailable`；Antigravity 摘要项 `summary_exhausted: true` 即表示该池已耗尽 | 要求 `quotaStatus` 非 `failed` / `unavailable`、`creditOnly === false` 且全部生效套餐窗口 `remainingPercent > 0`（`cockpit_switch.mjs` 自动汇总为 `usable`、`includedQuotaExhausted` 与 `bottleneckRemainingPercent`） |
| 看到 `codex-app` `codex_account(includeRateLimits: true)` 返回 `spendControlReached: true` 或 `individualLimit.remainingPercent: 0` 即判定耗尽 | Team / Enterprise 工作空间关闭超额付费（预算设为 `0`）时上述两项常驻此值，不代表套餐内基础额度耗尽 | 需同时满足 `ordinaryUsageAllowed === true`、`rateLimitReachedType == null` 且各套餐内周期窗口 `usedPercent < 100`（`primary` 与 `secondary` 均未满）才判定套餐内额度可用 |
| 看到 `ordinaryUsageAllowed === true`、`rateLimitReachedType == null` 或未抛出 `usageLimitExceeded`，在套餐窗口 `usedPercent >= 100` 且持有 `Credit` 时仍继续执行 | 当账号开启自动扣费 `Credit`（如 Codex `credits.hasCredits === true` / `balance > 0`、Antigravity `AI Credits`、Claude `extraUsage.enabled === true`）时，套餐周期耗尽不会触发限流拦截，而是静默转为消耗 `Credit` | 只要任一套餐内周期窗口 `usedPercent >= 100`（`remainingPercent <= 0`），无论 `ordinaryUsageAllowed` 是否为 `true` 或是否持有 `Credit`，一律立即判定耗尽并切号；若 Cockpit 刷新滞后仍报原号可用，确认无外部切号后传 `--current-exhausted` 立即切走 |
| 仅凭 `email` 或缓存的 Cockpit `current_id` 判定同邮箱多工作空间未发生外部切号 | 同一邮箱与 `user_id` 可同时绑定个人版及多个 `team` 工作空间；外部终端直接执行登录会改写 `auth.json` 中的工作空间 ID 而未必同步 Cockpit 索引 | 联合传入 `--from-account-id <cockpitId>`、`--from-workspace-id <workspaceUuid>` 与 `--from-email <email>`，同时核对 Cockpit `current_id`、套餐类型与客户端本地工作空间 UUID |
| 触发限额后未做刷新复查直接切走，错过原账号周期额度恢复 | 排空其余会话期间，原账号可能因周期自然到期、平台统一重置或额度补充而恢复套餐内周期额度 | 排空其余会话后执行带 `--refresh` 的复查；仅当原账号**套餐内周期额度**恢复（`usable === true` 且各周期窗口 `usedPercent < 100`）时直接恢复原会话（不得因存在 `Credit` 而留在 `0%` 账号） |
| 假定 `request.automation` 的 `switch` 与 Cockpit 界面切号一致重启桌面端，或将扩展侧车 / CLI `app-server` 误判为桌面主进程 | `automation` 在 `codex`（显式传 `launch_after_switch = false`，切号前关闭 `ChatGPT.exe` / `Codex.app` 默认桌面实例但跳过拉起）与 `antigravity`（`LocalNoLaunch` 仅改写本地凭据）上不会自动重启桌面端；同时 Electron IDE 会派生无 `--type=` 的 `ELECTRON_RUN_AS_NODE` 语言服务或侧车进程 | 切号前通过 `cockpit_switch.mjs` 快照默认桌面 GUI 主进程运行态（排除 `--type=`、Node 扩展/侧车子进程、跨平台隔离多开 `--user-data-dir` 与 CLI 子命令），切号后按原运行态自动补齐重启或确认新 PID |

## 脚本子命令与返回码契约

在技能根目录或传入脚本路径执行 `node scripts/cockpit_switch.mjs <subcommand> [options]`（运行 `--help` 查看完整示例）：

| 子命令 | 关键参数签名 | 用途说明 |
| :--- | :--- | :--- |
| `platforms` | `[--live]` | 输出内置及实时受支持的平台标识符（`--live` 向运行中的 Cockpit 服务端校验） |
| `status` | `[--platform <p>] [--refresh] [--strategy <nearest-deadline\|most-remaining\|earliest-reset>] [--offset <n>] [--limit <n>] [--max-chars <512..500000>]` | 查询账号列表、套餐周期窗口余量、`extraCredits`、`creditProtectionTriggered`、`quotaErrors`、生效身份、脱敏桌面运行态（仅报 `defaultExtraArgsCount`）及候选排序（超 `--max-chars` 时严格压缩投影为合法 JSON，保留关键决策字段与 `recoveryResetAtIncomplete`） |
| `instances` | `[--platform <p>] [--desktop-exe <path>]` | 只读探测目标平台默认桌面端主进程（`wasRunningBeforeSwitch`、`runningInstances`）、多开隔离实例、宿主自保护态与启动入口（脱敏 `defaultExtraArgsCount`） |
| `drain-check` | `[--platform <p>] [--active-window-sec <sec>] [--exclude-thread <ids>] [--exclude-conversation <ids>] [--process-names <names>]` | 检查本地会话日志、宿主服务或指定进程是否仍有运行中会话，返回 `probeSupported`、`clearToSwitch`、`probeErrors`（含所有子目录与 MCP 日志目录读取异常；`claude_manager` 返回 `effectiveActiveWindowSec: 300`；无本地探测能力时附带 `manualDrainCheckRecommended: true`） |
| `switch` | `[--platform <p>] [--strategy <mode> \| --to <id>] [--from-account-id <id>] [--from-workspace-id <uuid>] [--from-email <email>] [--current-exhausted] [--desktop-exe <path>] [--no-restart-instances] [--launch-client] [--restart-timeout-ms <ms>] [--max-chars <512..500000>] (--allow-switch \| --dry-run)` | 单次调用内依次执行无条件宿主自保护、排空门禁（与写盘前复查共用单账号三态风险判定 `armed\|clear\|unknown`，业务级 `failed`/`unavailable` 或身份变化统一归 `unknown`）、桌面运行态快照、实时配额与外部身份核验（含 `--to` 与多工作空间 UUID 核验）、写盘前回执确认及运行中桌面端重启。`--current-exhausted` 搭配 `--from-account-id` 始终排除已确认耗尽原号（即使发生外部切号）；`--dry-run`（含 `already_switched_externally`）仅输出条件式 `onSuccessfulSwitch` |

- **退出码语义**：
  - `0`：执行成功（`status`、`instances`、`drain-check` 无阻塞、`--dry-run` 预览、`switch --allow-switch` 切号及桌面重启确认成功，或已核实 `usable === true` 的 `already_switched_externally` / `current_account_still_usable`；带自动扣费 `Credit` 的健康号附 `creditGuardNote`，过期摘要附 `staleQuotaNote`）。
  - `1`：CLI 参数错误（含缺值后紧跟 `--flag` 或 `--max-chars < 512`）、Cockpit 未启动/通信异常、`external_identity_mismatch`（客户端身份或工作空间 UUID 变化且无法唯一匹配已核实 Cockpit 账号行，需只读核验且不输出自动唤醒）或 `switch_receipt_unconfirmed`（回执为空/否定/未完成或分发后超时异常，需先只读核查防重复写入）。
  - `2`：无可用目标/候选，按 `reason` 精确区分：`no_usable_accounts`（池内全部账号均已核实耗尽或纯余额，仅当存在可动用 Credit/重置卡时置 `creditConfirmationRequired: true` 并附带含 `recoveryResetAtIncomplete` 的 `accountsWithCreditsOnly[]`）、`no_accounts_configured`（平台未配置账号）、`explicit_target_unusable`（点名目标不可用；`--force-current` 仅允许已核实且具可动用 Credit 的目标，拒绝 `failed`/`unavailable`/`unknown` 或无余额目标）、`no_eligible_candidates`（健康号被筛选排除）、`quota_status_unverified`（任一账号配额拉取失败、不可用或缺少周期窗口证据，不误报全池耗尽）。
  - `3`：存在运行中会话（`sibling_sessions_still_running`，排空与写盘前复查均附 `creditRiskStatus: "armed" | "clear" | "unknown"` 及可选 `creditBurnWarning: true`）、排空探测异常（`drain_probe_failed`，含任意深度子目录或日志读取失败）或运行于目标宿主进程树内（`caller_host_session_active`，不可由 `--ignore-running` 绕过）。
  - `4`：凭据已切换落盘（`switched: true`），但切号前运行中的桌面客户端重启未完成或发生异常（`switched_but_instance_restart_failed`）；截断摘要亦禁止重跑 `switch`，仅允许只读查状态并重新启动桌面客户端。
- **敏感值脱敏**：所有错误字符串（含 JSON 格式错误载荷）与嵌套回执均经键名/模式脱敏，递归深度超过 `5` 层时返回 `"[OMITTED_MAX_DEPTH]"` 而非原样透传。
