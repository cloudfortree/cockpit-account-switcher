# Cockpit 自动化协议与多平台限额参考

返回 [主技能 cockpit-account-switcher](../SKILL.md) | 参阅 [活跃会话排空门禁与切号后恢复参考](drain-and-recovery.md)

## 目录

- [本地 WebSocket 协议契约](#本地-websocket-协议契约)
- [切号观察与互斥](#切号观察与互斥)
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
- **连接竞争**。配额请求最多 6 路并发。只读 `list` / `quota` 遇建连拒绝、关闭码 `1013` 或回包前断开时有限退避重试。并发查询遇抢占则转串行补查。服务端已返回的业务错误按账号隔离。`switch` 写盘请求只发送一次，回执不明时只读复核。

## 切号观察与互斥

传入读取客户端身份和限额的开始时刻或限额事件时间。`switch --observed-at <time>` 接受 Unix 秒、毫秒或 ISO 8601 时间，也可复用 `status` 或 `drain-check` 的 `observedAtIso`。省略时从脚本启动时刻观察，无法仅凭当前身份追溯更早的同号往返。只读命令中的 `latestSwitchAtIso` 可能包含认证文件的写入时间，排障时以 `switchDetected.signals` 判断阻断原因。

脚本在首次 `list` 前、取得列表后和写盘前分别读取快照。任何独立的切号证据都能阻止覆写，包括切到其他账号又切回原号。

| 证据 | 判断方式 |
| --- | --- |
| `current_id`、`list.current` | 统一账号 ID 的字符串和数字表示，识别布尔值及其数字、字符串形式。已有另一来源指向同一账号时，补齐或省略重复标记不触发告警。统一索引、平台索引（SQLite，缺有效 ID 时读取 `index.json`）与列表中的非空当前 ID 发生变化、彼此指向不同账号或无法映射到列表行时均停止覆写（冲突或缺失时不自动确认外切成功）。配额回写会递增通用索引 `revision`，切号检测忽略该字段。 |
| `summaries.last_used`、列表的 `last_used` / `lastUsed` / `switchedAt` | 每个账号的列表双别名 `last_used` 与 `lastUsed` 取较大值，`switchedAt` 独立比较。首次读取时只认严格晚于观察起点的记录，秒级时间按该秒起点比较。字段改名或从缺失、零值回填观察秒之前的旧时间不算切号。已有时间在快照间前移时，即使同秒取整或宿主时钟略快，也会阻止覆写。 |
| `history.timestamp`、`history.sequence` | 只看 `switch_history.sqlite` 中对应平台的 `scope`。逐条解析 Unix 秒、毫秒、数字字符串和日期时间后取最新值。日期与时间之间支持 `T`、`t` 或空格，保留显式时区，历史记录缺少时区时按 UTC 解析。还比较记录数与最大序号，缺少序号时用 `rowid`，同秒追加记录也能识别。 |
| `source_identity`、`client_identity`、`identity_unverified` | 比较来源、当前行和本地身份。已确认新邮箱的唯一当前行时，旧邮箱的多条套餐记录不影响核验。重复工作空间与邮箱配对、当前标记冲突或身份丢失时停止覆写，返回的账号仅供排查。 |
| `auth.mtimeMs`、`auth.session` | Codex 观察期间，若邮箱、用户、工作空间、套餐、认证模式和登录会话保持一致，仅令牌轮换或刷新时间推进可继续。两份令牌重复声明同一 `sid` 只计一次。新登录时间、会话变更、任一原有令牌丢失、`last_refresh` 倒退或无法解释的重写均阻止覆写。 |

**启动前的续期**。启动前若有 `auth.json` 写入，工作空间须与传入来源一致。未传工作空间时，须由当前索引印证原账号 ID。已传邮箱、套餐也须匹配。刷新时间须与文件写入时间吻合。JWT 的 `auth_time` 精度为秒，若提供该字段，登录时间须严格早于观察起点所在秒。同秒内无法确认先后，暂停覆写。续期不能抵消切号记录或其他身份冲突。

**互斥与结果**。写盘前独占 Cockpit 目录下的 `.cockpit_switch_<platform>.lock`，短暂退避等待同平台调用，回收死进程或超时旧锁。持锁再次排空并复核列表，写盘请求结束后释放。锁仅协调遵守该约定的脚本进程。仅有 `platform_lock` 也停止覆写。

刷新期间出现切号信号、等待过锁，或同一账号 ID 的邮箱、工作空间、套餐或用户 ID 发生变化（含待写盘目标行）时，脚本停止覆写并补查生效账号的实时额度（身份字段变化同时标记 `identity_unverified`）。若补查结果可用于确认外切成功，脚本再核对一次身份。期间又发生切号或身份无法确认时，丢弃这次额度，返回 `external_identity_mismatch` 和 `currentAccount: null`，按[结果分流](drain-and-recovery.md#切号前双重核验载荷)只读复核。

## 全量支持平台与限额结构

> **验证范围说明**：根据维护者实机验证记录，目前仅对 `codex` 完成过真实环境下的端到端切号验证（含 Cockpit-Tools 本地切换、桌面端重启以及具备兼容桥接时的服务重连与恢复）。其余 22 个内置平台及动态平台依据自动化协议与额度字段结构实现，仓库内 `tests/test_credit_guards.mjs` 提供全量 23 平台隔离配额模拟覆盖，但尚未完成非 Codex 真实客户端的实机切号验证。首次在未经实机验证的平台使用前，建议先通过 `status --refresh`、`instances` 与 `switch --dry-run`（注：刷新命令会向本地 Cockpit-Tools 请求实时配额，不发出 `switch` 指令）核对实际环境。

`AccountPlatform` 内置支持 23 个平台标识符（脚本同时动态透传服务端后续新增的平台标识符），`quota` 操作返回 `{ "status": "available" | "stale" | "unavailable" | "failed", "updatedAt": <unixSec>, "data": { ... } }`（空字段由服务端自动裁剪；窗口数值兼容数字及数字字符串，非数值格式异常直接触发阻断）：

| 平台标识符 | 典型额度窗口字段（`quota.data`） | 重置与附加到期字段 |
| :--- | :--- | :--- |
| `codex` | `hourly.remainingPercent`、`weekly.remainingPercent`（API Key 模式为 `providerUsage.remaining` / `quotaLimit` / `balance` / `quotaUnlimited`） | `hourly.resetAt`、`weekly.resetAt`、`resetCreditsAvailable`、`resetCreditsNextExpiresAt` |
| `antigravity`、`antigravity_ide` | `models[].remainingPercent`（优先取汇总窗口 `gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 及低余量异常模型）、`credits`、`forbidden`、`summaryStale` | 各模型项内 `resetAt` / `reset_time` |
| `claude_manager` | `fiveHour.usedPercent`、`sevenDay.usedPercent`、`sevenDaySonnet.usedPercent`、`extraUsage.usedPercent` | `fiveHour.resetAt`、`sevenDay.resetAt`、`sevenDaySonnet.resetAt`、`extraUsage.resetAt` |
| `windsurf` | `plan.dailyRemainingPercent`、`plan.weeklyRemainingPercent`、`plan.promptCredits`、`plan.flowCredits` | `plan.dailyResetAt`、`plan.weeklyResetAt`、`resetDate` |
| `github-copilot` | `windows.{completions,chat,premium_interactions}.{remainingPercent,remaining,entitlement,unlimited,hasQuota}`、`limited.{chat,completions}` | `resetDate`、`limitedResetAt` |
| `cursor` | `plan.usedPercent`、`spend` | `plan.resetDate` |
| `kiro` | `credits.{used,total}`、`bonus.{used,total,expiresInDays}` | `resetAt` |
| `qoder`、`qoder_cn` | `credits.{used,total,remaining,usedPercent}` | `resetAt`（存在时） |
| `zed` | `tokenSpend.{usedCents,limitCents,remainingCents}`、`editPredictions` | `billingPeriodEndAt` |
| `zcode` | `used`、`total`、`remaining` | `resetAt` |
| `trae`、`trae_solo`、`trae_cn`、`trae_solo_cn` | `basic.{used,total,remaining}`、`bonus.{used,total}`、`payAsYouGoAmount` | `planResetAt`、`resetDate` |
| `codebuddy`、`codebuddy_cn`、`codebuddy_cn_cli`、`workbuddy`、`workbuddy_ai` | `packages[].{name,total,remaining}` | `packages[].resetDate` |
| `minimaxcode` | `remaining`、`purchasedRemaining`、`giftedRemaining` | 随余额与赠送包周期变化 |
| `grok` 及未知动态平台 | 需包含明确周期窗口字段（`remainingPercent`、`usedPercent`、`total`+`remaining`/`used` 或 `packages[]`）；缺少周期窗口证据时一律不合成 `100%` | `resetAt` / `resetDate`（存在时） |

## Credit 隔离与防误用细则

所有受管平台严格区分**套餐内周期额度**与**附加 / 超额 / 付费 / AI / 重置 Credit**；切号决策与 `cockpit_switch.mjs` 的 `usable` 字段仅认已核实的套餐内周期额度：

| 平台类别 | 计入 `usable` 的套餐内周期额度 | 严禁自主消耗的 `Credit` / 超额 / 余额字段 | 自动扣费回退风险与脚本归类 |
| :--- | :--- | :--- | :--- |
| `codex` | `hourly`（5h）、`weekly`（7d） | 客户端实时限额中的 `credits`（`hasCredits` / `balance` / `unlimited`）、Cockpit `credits` / `extraUsage` / `overage`、`resetCreditsAvailable`（重置卡）、无周期窗口的 `providerUsage` API 余额 | `codex_credits` / `codex_extra_usage` / `provider_balance` 标为 `autoFallbackRisk: true`（`providerUsage` 标为 `creditOnly: true`、`usable: false`）；`reset_credits` 归入 `actionable: true` 且不计入 `usable` |
| `antigravity`、`antigravity_ide` | `models[]`（`gemini-5h`、`gemini-weekly`、`3p-5h`、`3p-weekly` 及模型项，`summary_exhausted === true` 按 `0%` 处理；`summaryStale: true` 或 `status: "stale"` 排在新鲜健康号之后并附 `staleQuotaNote`） | 分别检测 `credits`、`aiCredits`、`g1Credits` 与 `useG1Credits` | 任一独立池有正余量且未显式关闭即标为 `autoFallbackRisk: true`；`useG1Credits: false` 时 `autoFallbackRisk: false`（仍记 `actionable: true` 供全池汇报）；已声明余额池明确归零（`balance <= 0` 且非 `unlimited`）时不因 `useG1Credits: true` 产生虚假 `actionable` / `autoFallbackRisk` |
| `claude_manager` | `fiveHour`、`sevenDay`、`sevenDaySonnet` | 分别检测 `extraUsage` / `extra_usage`、`overageSpendLimit` 与 `resetCreditsAvailable` | 显式关闭（`enabled: false`）或超额预算已耗尽（`used >= limit` / `remaining <= 0` / `usedPercent >= 100`）时不标 `autoFallbackRisk`；历史月度已用仅记 `priorOverageRecorded: true`，不触发 `actionable` 或确认 |
| `windsurf` | `plan.dailyRemainingPercent`、`plan.weeklyRemainingPercent`（缺省时为带明确 `remaining` 或 `used` 的 `plan.promptCredits`） | 分别检测 `flexCredits`、`addOnCredits`、`overage` | 各自独立评估并合并风险，不计入 `usable` |
| `cursor` | `plan.usedPercent` | 分别检测 `onDemand`、`usageBased`、`extraUsage`、`overage`、`spend` | 各自独立评估并合并风险，不计入 `usable` |
| `trae*` | `basic.{used,remaining,total}` | `payAsYouGoAmount`、`bonus` | `pay_as_you_go` / `bonus_credits` 不计入 `usable` |
| `kiro`、`qoder*` | 周期计划 `credits.{used,total,remaining}` | `bonus`、`overage`、`extraUsage` | 仅周期计划配额计入 `usable`，`bonus` / `overage` 归入 `extraCredits` |
| `minimaxcode` | `giftedRemaining`（或未拆分的周期 `remaining`） | `purchasedRemaining` | `giftedRemaining <= 0` 且仅余 `purchasedRemaining > 0` 时同步标为 `creditOnly: true`、`usable: false` |
| `github-copilot`、`zcode`、`zed`、`codebuddy*`、`workbuddy*` 及通用平台 | 套餐内 `windows.*`（仅实际解析出窗口后才登记已处理键，不屏蔽 `limited.*` 补漏）/ `packages[]` / `tokenSpend` / `quota` | 分别检测 `overage`、`extraUsage`、`payAsYouGoAmount` 及独立 `credits` | 统一归入 `extraCredits`（显式耗尽 `balance <= 0` 且非 `unlimited` 不标 `actionable`）；无周期窗口证据且仅含附加 `Credit` 时标为 `creditOnly: true`、`usable: false`，不合成 `100%` 套餐 |

- **协议层禁止动作（未经用户明确确认严禁执行）**：
  1. 在任一套餐周期 `usedPercent >= 100` 时以 `ordinaryUsageAllowed: true` 或剩余 `Credit` 为由留在原号续发。
  2. 在参数、配置或桌面端自行开启 `useG1Credits: true`、`AI Credits` / `Extra Usage` 或点击付费确认。
  3. 自行兑换 `resetCreditsAvailable` 重置卡或消费 `bonus` / `purchasedRemaining` 附加包。
  4. 传 `--to <id> --force-current` 切入未核实、无余额或未经用户确认的纯 `Credit` 账号。
- **结构化风险字段语义**：`extraCredits` 区分 `present`（存在记录）、`actionable`（仍有可动用余额或未兑换重置卡）、`autoFallbackRisk`（未显式关闭且有自动回退剩余预算）、`burnRiskActive`（套餐归零/纯余额且存在自动回退风险）与 `priorOverageRecorded`（历史周期已用诊断，不触发确认）；健康 `usable === true` 账号不输出确认字段。

## 多窗口限额与字段防误判

| 常见误判场景 | 真实协议与业务语义 | 规范判定方式 |
| :--- | :--- | :--- |
| 单一长周期窗口（如 `weekly` / `sevenDay`）显示有余量即认为账号可用，或忽略 `status: "failed"` / `"unknown"` / `summary_exhausted: true` | 多窗口平台各独立周期池构成与门（`AND`），且授权失效或缺少状态时 `quota.status` 为 `failed`/`unavailable`/`unknown`；Antigravity 摘要项 `summary_exhausted: true` 表示该池已耗尽 | 要求 `quotaStatus` 非 `failed`/`unavailable`/`unknown`、`creditOnly === false`、无数值解析异常且全部生效套餐窗口 `remainingPercent > 0`（脚本自动汇总为 `usable`、`includedQuotaExhausted` 与 `bottleneckRemainingPercent`） |
| 看到 Team / Enterprise 客户端限额返回 `spendControlReached: true` 或 `individualLimit.remainingPercent: 0` 即判定耗尽 | 关闭超额付费（预算设为 `0`）时上述两项常驻此值，不代表套餐内基础额度耗尽 | 需同时满足 `ordinaryUsageAllowed === true`、`rateLimitReachedType == null` 且各套餐内周期窗口 `usedPercent < 100` 才判定套餐内额度可用 |
| 看到 `ordinaryUsageAllowed === true` 或未抛出 `usageLimitExceeded`，在套餐窗口 `usedPercent >= 100` 且持有 `Credit` 时仍继续执行 | 当账号开启自动扣费 `Credit` 时，套餐周期耗尽不会触发限流拦截，而是静默转为消耗 `Credit` | 只要任一套餐内周期窗口 `usedPercent >= 100`（`remainingPercent <= 0`），无论是否返回允许调用或持有 `Credit`，一律判定耗尽并切号；若 Cockpit 刷新滞后仍报原号可用，确认无外部切号后传 `--current-exhausted` 切走 |
| 仅凭邮箱或 `current_id` 推断同邮箱多工作空间的生效账号 | 同一邮箱和用户 ID 可绑定多个工作空间。列表可能缺少 UUID 映射 | 已知原 Cockpit ID 时传 `--from-account-id`。缺映射时可用 `--from-plan` 区分同邮箱套餐。本地套餐仅在邮箱和工作空间 UUID 均与来源匹配时用于消歧。工作空间改变时，除原号外仍有多个同身份候选须有明确 UUID 映射。详见[来源消歧](drain-and-recovery.md#切号前双重核验载荷)。 |
| 触发限额后未刷新复查直接切走，错过原账号周期额度恢复 | 排空其余会话期间，原账号可能因周期自然到期或额度补充而恢复套餐内周期额度 | 排空后执行实时刷新复查；仅当原账号**套餐内周期额度**恢复（`usable === true` 且各周期窗口 `usedPercent < 100`）时直接恢复原会话（不得因存在 `Credit` 而留在 `0%` 账号） |
| 假定 `request.automation` 的 `switch` 与界面切号一致重启桌面端，或将侧车 / CLI 后台进程误判为桌面主进程 | `automation` 在 `codex`（传 `launch_after_switch = false`）与 `antigravity`（`LocalNoLaunch`）上不会自动重启桌面端；Electron IDE 会派生辅助/Node 进程 | 切号前先探测调用者宿主祖先进程（含 GUI 与 CLI 宿主），再快照默认桌面 GUI 主进程运行态（兼容 macOS `.app` 路径与跨平台隔离 `--user-data-dir`），切号后按原运行态补齐重启或确认新 PID |

## 脚本子命令与返回码契约

在已加载技能根目录（`SKILL.md` 所在目录）执行 `node scripts/cockpit_switch.mjs <subcommand> [options]`（运行 `--help` 查看完整示例）：

| 子命令 | 关键参数签名 | 用途说明 |
| :--- | :--- | :--- |
| `platforms` | `[--live]` | 输出内置及实时受支持的平台标识符（`--live` 向运行中的 Cockpit 服务端校验） |
| `status` | `[--platform <p>] [--refresh] [--strategy <nearest-deadline\|most-remaining\|earliest-reset>] [--offset <n>] [--limit <n>] [--max-chars <512..500000>] [--public-safe]` | 查询账号列表、套餐周期窗口余量、`extraCredits`、`creditProtectionTriggered`、`quotaErrors`、生效身份、桌面运行态及候选排序（`--refresh` 会向 Cockpit 请求实时配额，不发出切号指令） |
| `instances` | `[--platform <p>] [--desktop-exe <path>] [--public-safe]` | 探测目标平台默认桌面端主进程（`wasRunningBeforeSwitch`、`runningInstances`）、多开隔离实例、宿主进程树自保护态与启动入口 |
| `drain-check` | `[--platform <p>] [--active-window-sec <sec>] [--exclude-thread <ids>] [--exclude-conversation <ids>] [--process-names <names>] [--public-safe]` | 检查本地会话日志、受限回环宿主接口（禁止重定向）或指定进程是否仍有运行中会话，返回 `probeSupported`、`drainState`（`confirmed_clear \| running \| unverified`）、`clearToSwitch`、`probeErrors`（目录扫描上限 6 层，超限或读取异常记入 `probeErrors`；无本地探测能力时 `drainState: "unverified"` 且 `clearToSwitch: false`） |
| `switch` | `[--platform <p>] [--strategy <mode> \| --to <id>] [--observed-at <time>] [--from-account-id <id>] [--from-workspace-id <uuid>] [--from-email <email>] [--from-plan <plan>] [--current-exhausted] [--desktop-exe <path>] [--no-restart-instances] [--launch-client] [--restart-timeout-ms <ms>] [--max-chars <512..500000>] [--public-safe] (--allow-switch \| --dry-run)` | 单次调用执行宿主自保护、排空、缓存初筛、按需实时核验、多工作空间与外部切号检查。写盘前持锁复核，写盘后检查回执并按原态重启桌面。`--dry-run` 仅刷新和预览。 |

- **退出码语义**：
  - `0` 表示查询成功、排空确认、预览成功、切号完成或当前账号刷新后可用（`already_switched_externally` / `current_account_still_usable`）。有 `staleQuotaNote` 或 `summaryStale: true` 时仍须先只读核验，确认身份和实时套餐后再对账恢复。
  - `1` 包括参数或通信异常，以及以下[需复核的结果](drain-and-recovery.md#切号前双重核验载荷)。暂停派发与覆写，不自动重切。
    - `external_switch_detected`（套餐不可用、额度未核实或仅有锁竞争、认证重写等信号）和 `external_identity_mismatch`（身份暂不明确）先只读复核。身份唯一一致且实时套餐可用时按需重载续跑，不消耗 `Credit`，否则暂停报告。
    - `switch_receipt_unconfirmed` 先只读核实最终写盘结果，明确后再按上述条件核验恢复。回执与结果仍无法核实时暂停报告。
  - `2`：无可用目标/候选，按 `reason` 区分：`no_usable_accounts`（全池核实耗尽/纯余额，存在可动用 Credit/重置卡时置 `creditConfirmationRequired: true` 并附带含 `recoveryResetAtIncomplete` 的 `accountsWithCreditsOnly[]`）、`no_accounts_configured`、`explicit_target_unusable`（`--force-current` 仅允许已核实且具可动用 Credit 的目标）、`no_eligible_candidates`、`quota_status_unverified`。
  - `3`：存在运行中会话（`sibling_sessions_still_running`）、无本地探测能力且未人工确认（`drain_unverified`）、排空探测异常或扫描超深（`drain_probe_failed`）、系统进程枚举异常（`desktop_probe_failed`）或运行于目标宿主进程树内（`caller_host_session_active`，不可由 `--ignore-running` 绕过）。
  - `4`：凭据已切换落盘（`switched: true`），但运行中桌面客户端重启未完成或发生异常（`switched_but_instance_restart_failed`，含异步 `spawn` 失败）；严禁重跑 `switch`，仅允许重新启动桌面客户端并按恢复提示核验续跑。
- **凭据脱敏与公开安全模式**。默认输出遮盖 `Authorization` / `Proxy-Authorization`、`Cookie` / `Set-Cookie`、自定义认证与 CSRF 请求头、`Bearer`、JSON 敏感键、裸 JWT 和 `sk-...`，将深度超过 5 层的嵌套回执替换为 `[OMITTED_MAX_DEPTH]`，省略 Antigravity 会话标题及主目录前缀，保留本地诊断标识。向外部分享时传入 `--public-safe`（或 `--redact-pii`），进一步掩码邮箱、用户与工作空间 ID、会话文件名和 Windows / POSIX 绝对路径。路径保护覆盖主目录之外的自定义目录、配额错误、自由文本和标准错误输出。未加引号的路径可能含空格，公开模式会连同该行路径后的文字一起遮盖。
