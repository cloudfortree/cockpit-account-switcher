# 活跃会话排空门禁与切号后恢复参考

返回 [主技能 cockpit-account-switcher](../SKILL.md) | 参阅 [Cockpit 自动化协议与多平台限额参考](protocol-and-quotas.md)

## 目录

- [活跃会话排空核查载荷](#活跃会话排空核查载荷)
- [切号前双重核验载荷](#切号前双重核验载荷)
- [候选账号排序公式](#候选账号排序公式)
- [桌面实例切号重启流程](#桌面实例切号重启流程)
- [长驻服务状态同步](#长驻服务状态同步)
- [残留订阅异常恢复](#残留订阅异常恢复)
- [全池不可用状态与恢复时间](#全池不可用状态与恢复时间)

## 活跃会话排空核查载荷

1. **宿主自切前置守卫**：确认待切换的 `--platform` 不是当前编排代理自身正在执行活跃 Turn 的宿主平台（脚本无条件拦截且不可由 `--ignore-running` 绕过）。
2. **核查客户端风险与受管会话**：
   - 若目标平台为 `codex`，先以无副作用模式核查受管会话与客户端实时限额（均传 `reconcileQuota: false`）：
     ```json
     { "reconcileQuota": false, "waitSeconds": 0 }
     ```
     - **无自动扣费 `Credit` 风险**：凡存在 `status` 为 `"running"`、`"waiting_approval"` 或 `"waiting_input"` 的同账号会话，先处理其待响应项并只读等待至自然结束产出结果（保持 `reconcileQuota: false` 避免提前触发对账）：
       ```json
       { "threadId": "<runningId>", "waitSeconds": 120, "reconcileQuota": false }
       ```
     - **已开启自动扣费 `Credit` 风险（客户端 `credits.hasCredits === true` / `unlimited === true` / `balance > 0` 或脚本返回 `creditBurnWarning: true`）且任一套餐周期窗口归零**：停止派发新 Turn，仅对已核实属于该耗尽账号、仍在发请求的受管会话调用 `codex_interrupt` 干净中断，复跑 `drain-check` 确认无在途请求后立即切号；若脚本返回 `creditRiskStatus: "unknown"`，先补做 `codex_account(reconcileQuota: false)` 核实风险后再决定等待或中断。
   - 若目标为其它平台，先核查当前编排器下属子代理与后台任务中属于该账号的在途调用；若该账号套餐已归零且开启了自动扣费 `Credit`（如 `useG1Credits`、`extraUsage`、按量超额），同样暂停或中断会继续扣费的同账号任务后立刻切号。
3. **核查客户端本地或独立窗口会话**（保留当前工作目录，显式指向脚本路径）：
   ```powershell
   $ScriptPath = "$HOME\.gemini\config\skills\cockpit-account-switcher\scripts\cockpit_switch.mjs"
   $Platform = "codex"
   node $ScriptPath drain-check --platform $Platform --active-window-sec 1800
   ```
   - **内置本地探测平台（`probeSupported: true`）**：
     - `codex`：扫描 `$CODEX_HOME/sessions` 近期 `rollout-*.jsonl`（按 `threadId` 去重取最新）及可选 `--mcp-log-dir`；任意深度子目录、MCP 日志目录或会话文件读取失败均记入 `probeErrors` 并以退出码 `3` 阻断。
     - `antigravity` / `antigravity_ide`：具备 `$ANTIGRAVITY_LS_ADDRESS` 与 `$ANTIGRAVITY_CSRF_TOKEN` 时依次尝试 `GetAllCascadeTrajectories` 与 `ListConversations`（JSON 解析成功才标记探测通过，否则回退或记入 `probeErrors`）。
     - `claude_manager`：扫描 `~/.claude/projects` 近期 `.jsonl` 会话文件（该平台扫描窗口上限为 `300` 秒，输出 `effectiveActiveWindowSec: 300`）。
   - **未内置本地探测的平台（`probeSupported: false`、`manualDrainCheckRecommended: true`）**：不可把“未检测到”视作“已确认空闲”；按需传入 `--process-names` 检查活跃 CLI 进程（枚举失败计入 `probeErrors`）并结合客户端状态确认无同账号在途请求后再切号。

## 切号前双重核验载荷

确认全部同账号活跃对话已排空（`clearToSwitch === true`）后，按平台执行无副作用身份与实时配额复核：

1. **客户端桥接侧只读核验（`codex` 适用，`codex_account`）**：
   ```json
   { "includeRateLimits": true, "includeIdentity": true, "reconcileQuota": false }
   ```
   记录返回的 `account.email`、`account.planType`、`account.workspaceName`、`rateLimits.accountId`（作为 `--from-workspace-id` 传入下一步）、`pendingAccountSwitch`，以及实时套餐窗口 `rateLimits.primary.primary.usedPercent`、`rateLimits.primary.secondary.usedPercent`、`rateLimits.byLimitId.*` 与 `rateLimits.primary.credits.{hasCredits,unlimited,balance}`。只要任一套餐周期窗口 `usedPercent >= 100`，即使 `ordinaryUsageAllowed === true` 且 `credits.hasCredits === true`，也判定原号已耗尽必须切号。对于无独立 MCP 账号接口的平台，先运行 `node scripts/cockpit_switch.mjs status --platform <platform> --refresh` 读取 `currentAccount`（重点核对 `includedQuotaExhausted` 与 `extraCredits`）。
2. **Cockpit 侧单步核验与自动切号（默认直接 `--allow-switch`）**：
   ```powershell
   $ScriptPath = "$HOME\.gemini\config\skills\cockpit-account-switcher\scripts\cockpit_switch.mjs"
   $Platform = "codex"
   $FromAccountId = "<exhaustedCockpitId>"
   $WorkspaceId = "<workspaceUuid>"
   $FromEmail = "<email>"
   $Strategy = "nearest-deadline"
   node $ScriptPath switch --platform $Platform --from-account-id $FromAccountId --from-workspace-id $WorkspaceId --from-email $FromEmail --strategy $Strategy --allow-switch
   ```
   （非多工作空间平台可省略 `--from-workspace-id`；客户端已确认归零而 Cockpit 缓存滞后时追加 `--current-exhausted`，即使发生外部切号也持续排除 `--from-account-id` 原号；排障预览传 `--dry-run`，包括 `already_switched_externally` 在内均仅返回条件式 `onSuccessfulSwitch`。）
   - **`already_switched_externally`**：已唯一核实新激活账号 `usable === true`，跳至 [长驻服务状态同步](#长驻服务状态同步)（若外部切入已耗尽或纯 `Credit` 账号，脚本自动进入 Gate 3 改选其他健康套餐号并附 `externalSwitchLandedOnUnusable: true`）。
   - **`external_identity_mismatch` / `switch_receipt_unconfirmed`**（退出码 `1`）：客户端身份或同邮箱工作空间 UUID 变化且无法唯一匹配已核实 Cockpit 账号行，或切号回执未获确认/分发后超时；仅执行只读身份与额度核验，不触发 `reconcileQuota: true` 自动唤醒或重复写入。
   - **`current_account_still_usable`**：原账号套餐周期额度已恢复，无需切号，直接恢复受限会话（含 `creditGuardNote` / `staleQuotaNote` 时主动复核实时周期窗口）。
   - **`switched: true`**：凭据回执确认（Codex 核对 `client_credentials_applied`）且写盘前二次排空（含相同 Credit 风险分流）与桌面端重启已完成，立刻进入 [长驻服务状态同步](#长驻服务状态同步)。

## 候选账号排序公式

`cockpit_switch.mjs` 平等支持三类自动排序策略及显式目标指定（若用户指定了选号条件则严格按指定项传参；未指定时默认 `nearest-deadline`）。在所有自动排序策略中，**新鲜配额摘要（`summaryStale !== true`）始终优先于过期摘要（`summaryStale: true`）**：

| 策略参数 | 排序目标与数学定义 | 典型适用场景 |
| :--- | :--- | :--- |
| `--strategy nearest-deadline` | 仅在 `usable === true`（套餐内周期额度未耗尽且 `creditOnly === false`）的候选中，按有效期内最近截止点 `min(windowResets..., resetCardExpiresAt)` 升序排列；并列时优先较早长期窗口重置时间与较高瓶颈余量 | 多账号存在不同窗口重置时间点或临期重置卡时，优先消耗临近刷新的**套餐内周期额度**（`resetCardExpiresAt` 仅作只读排序依据，绝不自动兑换重置卡，也不选中套餐已归零的账号） |
| `--strategy most-remaining` | 仅在 `usable === true` 的候选中，按长期窗口剩余百分比 `secondaryRemainingPercent`（单窗口平台取 `bottleneckRemainingPercent`）降序排列，其次按主窗口余量降序 | 希望优先调用长周期套餐余量最充裕的账号、均衡各账号负载水位 |
| `--strategy earliest-reset` | 仅在 `usable === true` 的候选中，按主短期窗口重置时间 `primaryResetAt` 升序排列，其次按瓶颈余量降序 | 仅关注主速率窗口最早恢复顺序的场景 |
| `--to <accountId>` | 直接指定目标 Cockpit `accountId`（同样执行外部身份核验，默认强制要求 `usable === true`；仅在用户明确确认授权消耗 `Credit` 后方可配合 `--force-current` 切入已核实且具备可动用 `Credit` 的目标，仍拒绝 `failed`/`unavailable`/`unknown` 或无余额目标） | 用户点名切换到指定工作空间或特定套餐账号 |

## 桌面实例切号重启流程

对齐 Cockpit-Tools 标准切号与启动实现，`cockpit_switch.mjs` 在 `switch` 全链路中自动维护默认桌面端运行态一致性：

1. **切号前运行态快照（Pre-Switch Snapshot）**：
   - 调用 `Operation::Switch` 前，脚本读取 `~/.cockpit_tools/config.json`（各平台 `*_app_path`、`codex_restart_specified_app_on_switch`、`codex_specified_app_path`）与 `instance_registry.sqlite`（默认实例 `launchMode`、`extraArgs` 及多开实例 `instance_profiles.user_data_dir`），探测当前正在运行的默认桌面 GUI 主进程并记录 `wasRunningBeforeSwitch` 与 `beforePids`（也可单独运行 `node scripts/cockpit_switch.mjs instances --platform <platform>` 只读查看）。
   - **进程边界过滤**：
     - 排除 Electron / Chromium 辅助子进程及 Node 工作进程（含 `--type=*`、`crashpad_handler`、`--ms-enable-electron-run-as-node`、`--node-ipc`、`--import`、扩展目录及 `.js`/`.mjs` 脚本入口），并对同一 GUI 主进程派生的子进程去重。
     - 排除 CLI 与 MCP 后台进程（如 `codex.exe app-server`、`mcp-server`、`exec`、`exec-server`、`resources\codex.exe`、`claude` CLI 或插件内置二进制；Windows 商店版 Codex 桌面 GUI 主程序为 `WindowsApps\OpenAI.Codex*\app\ChatGPT.exe`，macOS 为 `Codex.app` / `ChatGPT.app`）。
     - 排除跨平台（Windows / macOS / Linux）绑定了非默认 `--user-data-dir` 的多开隔离实例（`isolatedMultiInstances`），避免影响固定在其它账号上的独立多开窗口。
     - 豁免当前命令自身所属的宿主祖先进程及其整棵后代子树（`callerHostProtected: true`），并在 `switch` 阶段前置拦截自切请求（退出码 `3`，`reason: "caller_host_session_active"`）。
2. **各平台 `request.automation` 原生切号行为差异**：
   - **停止但不重启（`stops_without_relaunch`：`codex`）**：`automation` 固定向 `switch_codex_account` 传入 `launch_after_switch = Some(false)`；当默认实例 `launchMode === "app"` 时，服务端在写入 `auth.json` 前会关闭正在运行的默认 Codex 桌面端，随后跳过 `startClient`。
   - **仅注入不重启（`injects_without_relaunch` / 条件重启：`antigravity`、`claude_manager` 的 CLI OAuth/ApiKey 模式、关闭 `ghcp_launch_on_switch` 时的 `github-copilot`）**：服务端仅更新磁盘凭据，外部已打开的桌面进程若不重启将继续持有旧内存登录态。
   - **服务端原生重启默认实例（`restarts_default_by_cockpit`：`cursor`、`windsurf`、`zed`、`kiro`、`qoder`、`qoder_cn`、`codebuddy`、`codebuddy_cn`、`workbuddy*`、`trae*`、`zcode`、`minimaxcode`、`claude_manager` 的 `DesktopOAuth`/`DesktopGateway` 模式）**：服务端切号时原生关闭并拉起默认实例（若 `config.json` 未配置路径可能降级为仅落盘告警）。
   - **纯 CLI 平台（`cli_only`：`grok`、`codebuddy_cn_cli`）**：无默认桌面 GUI 实例（除非显式传入 `--desktop-exe`）。
3. **切号后对账与按原态重启（Post-Switch Reconciliation）**：
   - **切号前未运行（`wasRunningBeforeSwitch === false`）**：默认保持关闭（`action: "not_running_before_switch"`），不主动弹出桌面窗口；仅当调用方显式传入 `--launch-client` 时才拉起客户端。
   - **切号前正在运行（`wasRunningBeforeSwitch === true`）**：
     1. 若探测到旧 `beforePids` 已退出且已有新主进程在跑（对服务端原生重启平台额外提供短暂等待窗口以防异步拉起竞态），直接判定 `action: "already_restarted_by_cockpit"`，不重复拉起第二个窗口。
     2. 在关闭残留旧进程前先校验启动目标可达性；确认可达后若旧 `beforePids` 仍在运行，先发送优雅关闭信号（Windows `taskkill /PID`、POSIX `SIGTERM`）等待配置落盘退出，超时未退再强制结束进程树。
     3. 按 Cockpit 标准启动优先级无句柄继承地拉起默认桌面实例：`--desktop-exe` 显式路径 -> Windows 最新注册商店包（默认 `CODEX_HOME` 且无额外参数时通过 `explorer.exe shell:AppsFolder\<PackageFamilyName>!<AppId>` 激活；含自定义 `CODEX_HOME` 或 `extraArgs` 时优先调用 `Invoke-CommandInDesktopPackage`，若受系统开发者模式策略限制且无强制启动参数则自动回退 `shell:AppsFolder`） -> macOS `open -n -a <AppBundle>` -> `config.json` 配置路径、切号前实测路径或 `PATH` 可执行文件脱离终端拉起（Codex 启动前自动清理 `CODEX_ELECTRON_USER_DATA_PATH` 与 `CODEX_CLI_PATH` 环境变量）。
     4. 轮询确认（默认上限 `15000ms`）连续两次采样命中同一新主进程 PID 且旧 PID 已清空后返回 `restarted: true`；若 Codex 启用了 `codex_restart_specified_app_on_switch` 且切号前该附加应用正在运行（或显式传入 `--launch-client`），同步重启 `codex_specified_app_path`。
   - **退出码 `4`（`switched_but_instance_restart_failed`）处置**：此时磁盘凭据已切换完成（`switched: true`），严禁重新选号再次切换；仅需依据 `instanceRestart.error` 修复应用路径或重新拉起桌面端，并继续执行下方长驻服务同步。

## 长驻服务状态同步

Cockpit `switch` 返回 `"effect": "client_credentials_applied"` 并完成桌面实例按原态重启后，持有内存态认证的后台守护服务需同步重载凭据：

- **`codex-app` MCP 长驻桥接**：
  1. 调用 `codex_reconnect({})`，确认返回 `{ "reconnected": true, "connectionId": <newId> }`。
  2. 紧接着调用 `codex_account(includeIdentity: true, includeRateLimits: true, reconcileQuota: true)` 核验已切换至目标健康账号并触发自动对账唤醒，再调用 `codex_status(threadId: "<id>", waitSeconds: 60, reconcileQuota: true)` 核对会话实时终态。
  3. 按重连后的会话状态分流执行，严禁重发前序长段消息或因切号向用户复问是否继续：

| 重连后会话状态 | 自动执行动作 |
| :--- | :--- |
| `running` | 继续跟进现有 Turn（无需重复发消息） |
| 已完成，且原任务仍有既定下一步 | 直接推进下一步任务 |
| 已完成，且原任务全部结束 | 正常整理交付结果 |
| `waiting_quota` 或因止损中断，且存在未完成 Goal | 调用 `codex_goal(threadId: "<id>", action: "set", status: "active")` 恢复执行 |
| `waiting_quota` 或因止损中断，且无未完成 Goal | 调用 `codex_send` 仅发送简短续跑指令（如 `"继续任务"`）或精简增量引导 |
| 存在业务侧 `pendingInputs` / `pendingApprovals` | 沿原业务流程响应，切号本身不引入额外请示 |

- **单次 CLI 进程与桌面 IDE 客户端**：单次 CLI 进程在下次调用时自动读取新凭据；桌面 IDE 客户端按重启回执完成重载后直接按上表逻辑继续推进未完成任务。

## 残留订阅异常恢复

当 `codex-app` 父会话在协作内部子代理期间遭遇 `usageLimitExceeded` 时，主会话虽已进入 `waiting_quota`，但底层 `codex.exe app-server` 内可能残留未关闭的子代理订阅状态，导致调用 `codex_reconnect({})` 报错 `A turn or user request is still active`。按以下顺序无损恢复：

1. 运行 `drain-check` 与 `codex_status(reconcileQuota: false, waitSeconds: 0)`，确认确实无任何真实运行中的用户 Turn。
2. 对本桥接持有的全部已跟踪 `threadId` 逐一调用 `codex_unsubscribe_thread`，确认均返回 `"unloaded": true`。
3. 重试 `codex_reconnect({})`。
4. 若全部会话均已返回 `"unloaded": true` 且核实本桥接所属 `codex.exe app-server` 子进程下无任何业务进程（仅含常驻 `conhost.exe` / `codex-code-mode-host.exe`）但仍报上述错误，终止该空闲 `codex.exe` 子进程；桥接层的 `handleDisconnect` 会完整保留 `waiting_quota` 待恢复上下文，随后调用 `codex_account(reconcileQuota: true)` 即可拉起新连接并无缝续跑。

## 全池不可用状态与恢复时间

当 `cockpit_switch.mjs switch` 退出码为 `2` 时，先按 `reason` 精确分流，避免将技术故障或筛选排除误报为全池耗尽：

- **`no_accounts_configured`**：目标平台在 Cockpit-Tools 中未配置任何账号。
- **`no_eligible_candidates`**：池内仍有健康套餐号但被 `--exclude-account` 或当前号过滤排除；调整筛选条件重查，不进入全池耗尽确认流程。
- **`quota_status_unverified`**：池内任一账号配额拉取失败、不可用或缺少周期窗口证据（查看 `quotaErrors`）；按只读技术故障排查重试，不误判为全池耗尽。
- **`explicit_target_unusable`**：点名目标号无可用套餐（或处于不可用/无余额状态）；向用户汇报原因及可替代健康号（仅当 `creditConfirmationRequired: true` 且用户明确确认后，方可用 `--force-current`）。
- **`no_usable_accounts`（已确认全池套餐耗尽）**：
  - **单账号恢复时刻**：取该账号所有归零窗口重置时间戳的最大值 `recoveryResetAt = max(blockingWindowResets)`；若存在缺少 `resetAt` 的归零窗口，在完整结果、裁剪投影与 `accountsWithCreditsOnly[]` 中均保留 `recoveryResetAtIncomplete: true`（仅视作已知下界）。
  - **全池最早恢复时刻**：取全池最小值 `nextEarliestResetAt = min(account.recoveryResetAt)`（附 `secondsUntilEarliestReset`）。
  - **Credit 人工确认拦截**：仅收录确实无可用套餐且持有可动用 `Credit` 或未兑换重置卡的账号至 `accountsWithCreditsOnly[]` 并置 `creditConfirmationRequired: true`。此时停止新请求、禁止循环轮询、严禁擅用 `Credit` 或兑换重置卡，向用户汇报 `nextEarliestResetAt` 与 `accountsWithCreditsOnly[]` 等待决定。
