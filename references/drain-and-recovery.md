# 活跃会话排空门禁与切号后恢复参考

返回 [主技能 cockpit-account-switcher](../SKILL.md) | 参阅 [Cockpit 自动化协议与多平台限额参考](protocol-and-quotas.md)

## 目录

- [活跃会话排空核查载荷](#活跃会话排空核查载荷)
- [切号前双重核验载荷](#切号前双重核验载荷)
- [候选账号排序公式](#候选账号排序公式)
- [桌面实例切号重启流程](#桌面实例切号重启流程)
- [长驻服务状态同步](#长驻服务状态同步)
- [可选持久化桥接适配](#可选持久化桥接适配)
- [全池不可用状态与恢复时间](#全池不可用状态与恢复时间)

## 活跃会话排空核查载荷

1. **宿主进程树自保护**：确认待切换的 `--platform` 不是当前编排代理自身正在运行的宿主平台（脚本在 GUI 过滤前先检查调用者祖先进程，涵盖桌面 GUI 与 CLI/daemon 宿主；命中或系统进程枚举失败均以退出码 `3` 阻断，且不可由 `--ignore-running` 绕过）。
2. **核查客户端风险与在途会话**：
   - 先通过当前客户端或可选桥接的只读接口核查同账号活跃会话与实时限额（不触发提前自动恢复）：
     - **无自动扣费 `Credit` 风险（含仅持未兑换重置卡）**：等待同账号其余运行中会话自然完成并产出结果。
     - **已开启自动扣费 `Credit` 风险且任一套餐周期窗口归零**（或脚本返回 `creditBurnWarning: true`）：停止派发新请求，在用户与宿主授权范围内暂停或中断已核实属于该耗尽账号、仍在继续扣费的在途会话，复查排空确认空闲后再切号；若脚本返回 `creditRiskStatus: "unknown"`，先通过客户端只读核验补齐风险判断再决定等待或止损。
3. **执行本地会话排空探测**（基于已加载 `SKILL.md` 所在目录定位脚本，不写死特定宿主路径）：
   ```powershell
   # PowerShell 示例（在技能根目录执行，或将 $SkillRoot 设为已加载 SKILL.md 所在目录）
   $SkillRoot = (Get-Location).Path
   $ScriptPath = Join-Path $SkillRoot "scripts\cockpit_switch.mjs"
   $Platform = "codex"
   node $ScriptPath drain-check --platform $Platform --active-window-sec 1800
   ```
   ```bash
   # POSIX Shell 示例（在技能根目录执行）
   node scripts/cockpit_switch.mjs drain-check --platform codex --active-window-sec 1800
   ```
   - **内置本地探测平台（`probeSupported: true`）**：
     - `codex`：扫描 `$CODEX_HOME/sessions` 近期 `rollout-*.jsonl`（按 `threadId` 去重取最新，扫描深度上限 6 层）及可选 `--mcp-log-dir`；目录超深、读取失败或文件读取异常均记入 `probeErrors` 并以退出码 `3`（`drain_probe_failed`）阻断。
     - `antigravity` / `antigravity_ide`：具备严格本地回环 `$ANTIGRAVITY_LS_ADDRESS` 与 `$ANTIGRAVITY_CSRF_TOKEN` 时依次请求 `GetAllCascadeTrajectories` 与 `ListConversations`（两个请求均强制 `redirect: "error"` 禁止重定向越界，且不输出用户对话标题）。
     - `claude_manager`：扫描 `~/.claude/projects` 近期 `.jsonl` 会话文件（该平台扫描窗口上限为 `300` 秒，输出 `effectiveActiveWindowSec: 300`）。
   - **无内置本地探测的平台（`probeSupported: false`、`drainState: "unverified"`）**：默认 `clearToSwitch: false` 并以退出码 `3`（`drain_unverified`）阻断自动切号，防止把“未检测到”误判为“已确认空闲”；可传入 `--process-names` 探测活跃 CLI 进程，或在人工/宿主侧确认同账号确无在途请求后再传 `--ignore-running`。

## 切号前双重核验载荷

确认全部同账号活跃对话已排空（`drainState === "confirmed_clear"`、`clearToSwitch === true`）后，执行身份与实时配额复核：

1. **客户端侧核验**：读取当前客户端的生效邮箱、套餐类型、工作空间 UUID（如多工作空间平台）及实时周期窗口余量与附加 `Credit` 开关；无独立客户端接口的平台可先运行 `node scripts/cockpit_switch.mjs status --platform <platform> --refresh` 查看 `currentAccount`（注：`--refresh` 会向 Cockpit 请求实时配额，不发出切号指令）。只要任一套餐周期窗口 `usedPercent >= 100`，即使服务端未报限流且持有 `Credit`，也判定原号已耗尽。
2. **Cockpit 侧单步核验与自动切号（默认直接 `--allow-switch`）**：
   ```powershell
   # PowerShell 示例（在技能根目录执行）
   $SkillRoot = (Get-Location).Path
   $ScriptPath = Join-Path $SkillRoot "scripts\cockpit_switch.mjs"
   $Platform = "codex"
   $FromAccountId = "<exhaustedCockpitId>"
   $WorkspaceId = "<workspaceUuid>"
   $FromEmail = "<email>"
   $Strategy = "nearest-deadline"
   node $ScriptPath switch --platform $Platform --from-account-id $FromAccountId --from-workspace-id $WorkspaceId --from-email $FromEmail --strategy $Strategy --allow-switch
   ```
   ```bash
   # POSIX Shell 示例（在技能根目录执行）
   node scripts/cockpit_switch.mjs switch --platform codex \
     --from-account-id "$EXHAUSTED_ACCOUNT_ID" \
     --from-workspace-id "$WORKSPACE_ID" \
     --from-email "$FROM_EMAIL" \
     --strategy nearest-deadline --allow-switch
   ```
   （非多工作空间平台可省略 `--from-workspace-id`；客户端已确认归零而 Cockpit 缓存滞后时追加 `--current-exhausted`，即使发生外部切号也持续排除 `--from-account-id` 原号；排障预览传 `--dry-run`，包括 `already_switched_externally` 在内均仅返回条件式 `onSuccessfulSwitch`。）
   - **`already_switched_externally`**：已唯一证明新激活账号 `usable === true` 且刷新期间本地身份稳定，跳至 [长驻服务状态同步](#长驻服务状态同步)（若外部切入已耗尽或纯 `Credit` 账号，脚本自动进入 Gate 3 改选其他健康套餐号并附 `externalSwitchLandedOnUnusable: true`；若为过期摘要须先核验实时额度再续跑）。
   - **`external_identity_mismatch` / `switch_receipt_unconfirmed`**（退出码 `1`）：客户端身份或同身份多工作空间（含 3 个及以上同身份工作空间缺少正向 UUID 映射、或反向工作空间冲突）无法唯一匹配，刷新期间本地身份消失/变更，或切号回执未获确认/目标字段冲突/分发超时；仅执行只读身份与额度核验，不触发自动唤醒或重复写入。
   - **`current_account_still_usable`**：原账号套餐周期额度已恢复且本地身份稳定，无需切号，直接恢复受限会话（含 `creditGuardNote` / `staleQuotaNote` 时主动复核实时周期窗口）。
   - **`switched: true`**：凭据回执确认且写盘前二次排空（含相同 Credit 风险分流）、二次身份核验与桌面端重启已完成，进入 [长驻服务状态同步](#长驻服务状态同步)。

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
   - 调用 `Operation::Switch` 前，脚本读取 `~/.cockpit_tools/config.json`（各平台 `*_app_path`、`codex_restart_specified_app_on_switch`、`codex_specified_app_path`）与 `instance_registry.sqlite`（默认实例 `launchMode`、`extraArgs` 及多开实例 `instance_profiles.user_data_dir`），先核查调用者祖先进程以执行宿主自保护，再探测运行中的默认桌面 GUI 主进程并记录 `wasRunningBeforeSwitch` 与 `beforePids`（也可单独运行 `node scripts/cockpit_switch.mjs instances --platform <platform>` 查看）。
   - **进程边界过滤**：
     - 排除 Electron / Chromium 辅助子进程及 Node 工作进程（含 `--type=*`、`crashpad_handler`、`--ms-enable-electron-run-as-node`、`--node-ipc`、`--import`、扩展目录及 `.js`/`.mjs` 脚本入口），并对同一 GUI 主进程派生的子进程去重。
     - 排除非宿主祖先的 CLI 与后台子进程；兼容 macOS `.app` 应用包路径与包内 `Contents/MacOS/*` 二进制的统一匹配。
     - 排除跨平台（Windows / macOS / Linux）绑定了非默认 `--user-data-dir` 的多开隔离实例（`isolatedMultiInstances`），避免影响固定在其它账号上的独立多开窗口。
     - 系统进程枚举失败时返回 `processProbeError`，在 `switch` 阶段以退出码 `3`（`desktop_probe_failed`）阻断。
2. **各平台 `request.automation` 原生切号行为差异**：
   - **停止但不重启（`stops_without_relaunch`：`codex`）**：`automation` 向 `switch_codex_account` 传入 `launch_after_switch = Some(false)`；当默认实例 `launchMode === "app"` 时，服务端在写入 `auth.json` 前关闭运行中的默认 Codex 桌面端，随后跳过拉起。
   - **仅注入不重启（`injects_without_relaunch` / 条件重启：`antigravity`、`claude_manager` 的 CLI OAuth/ApiKey 模式、关闭 `ghcp_launch_on_switch` 时的 `github-copilot`）**：服务端仅更新磁盘凭据，外部已打开的桌面进程若不重启将继续持有旧内存登录态。
   - **服务端原生重启默认实例（`restarts_default_by_cockpit`：`cursor`、`windsurf`、`zed`、`kiro`、`qoder`、`qoder_cn`、`codebuddy`、`codebuddy_cn`、`workbuddy*`、`trae*`、`zcode`、`minimaxcode`、`claude_manager` 的 `DesktopOAuth`/`DesktopGateway` 模式）**：服务端切号时原生关闭并拉起默认实例（若 `config.json` 未配置路径可能降级为仅落盘告警）。
   - **纯 CLI 平台（`cli_only`：`grok`、`codebuddy_cn_cli`）**：无默认桌面 GUI 实例（除非显式传入 `--desktop-exe`）。
3. **切号后对账与按原态重启（Post-Switch Reconciliation）**：
   - **切号前未运行（`wasRunningBeforeSwitch === false`）**：默认保持关闭（`action: "not_running_before_switch"`），仅当显式传入 `--launch-client` 时拉起客户端。
   - **切号前正在运行（`wasRunningBeforeSwitch === true`）**：
     1. 若旧 `beforePids` 已退出且已有新主进程在跑，直接判定 `action: "already_restarted_by_cockpit"`，不重复拉起。
     2. 在关闭残留旧进程前先校验启动目标可达性；确认可达后先优雅关闭旧进程（Windows `taskkill /PID`、POSIX `SIGTERM`），超时未退再强制结束。
     3. 按优先级异步拉起并捕获启动异常（含 POSIX `spawn` 的 `error` 事件）：`--desktop-exe` 显式路径 -> Windows 最新注册商店包（`explorer.exe shell:AppsFolder\...` 或 `Invoke-CommandInDesktopPackage`） -> macOS `open -n -a <AppBundle>` -> `config.json` 配置路径、实测路径或 `PATH` 可执行文件（Codex 启动前清理 `CODEX_ELECTRON_USER_DATA_PATH` 与 `CODEX_CLI_PATH`）。
     4. 轮询确认（默认上限 `15000ms`）连续两次采样命中同一新主进程 PID 且旧 PID 已清空后返回 `restarted: true`；若 Codex 启用了 `codex_restart_specified_app_on_switch` 且切号前该附加应用正在运行（或显式传入 `--launch-client`），同步重启 `codex_specified_app_path`。
   - **退出码 `4`（`switched_but_instance_restart_failed`）处置**：此时磁盘凭据已切换完成（`switched: true`），严禁重新选号再次切换；仅需依据 `instanceRestart.error` 修复应用路径或重新拉起桌面端，再执行下方认证重载与恢复。

## 长驻服务状态同步

Cockpit `switch` 确认凭据已落盘并完成桌面实例按原态重启后，持有内存态认证的客户端或守护进程需同步重载凭据：

- **单次 CLI 进程**：下次调用自动读取新凭据；若上一步因过期摘要（`staleQuotaNote`）切入，先核实实时周期额度再继续派发任务。
- **桌面 IDE / 客户端**：确认桌面实例按重启回执完成重载并核对已切换至目标健康账号后，按原任务进度继续推进未完成步骤。
- **持久化后台守护 / MCP 桥接**：通过宿主提供的认证重载/重连接口刷新内存凭据，核验新身份与实时周期额度后，按会话终态分流继续任务：

| 重载后会话状态 | 推荐动作 |
| :--- | :--- |
| `running` | 继续跟进现有 Turn（不重复发消息） |
| 已完成，且原任务仍有既定下一步 | 直接推进下一步任务 |
| 已完成，且原任务全部结束 | 正常整理交付结果 |
| 因限额挂起或因止损中断，且存在未完成任务/Goal | 优先通过宿主恢复机制激活，或发送简短续跑指令（如 `"继续任务"`），不重发前序长段消息 |
| 存在业务侧待确认/待输入项 | 沿原业务流程响应 |

## 可选持久化桥接适配

本节仅适用于**宿主已配置持久化 Codex `app-server` MCP 桥接**的场景；未安装或不使用该类桥接的宿主可直接忽略本节，仅依赖上述核心 CLI 与客户端流程。

- **标准对接步骤（当宿主提供等价工具时）**：
  1. 首次调用某桥接工具前先读取宿主提供的工具参数定义。
  2. 排空前以无自动对账模式核查会话与实时限额（例如 `codex_status(reconcileQuota: false, waitSeconds: 0)` 与 `codex_account(includeIdentity: true, includeRateLimits: true, reconcileQuota: false)`），确认无在途请求或对已核实的同账号扣费会话执行止损中断（如 `codex_interrupt`）。
  3. 核心脚本完成 `switch --allow-switch` 后，依次调用重连与身份对账接口（如 `codex_reconnect({})`、`codex_account(includeIdentity: true, includeRateLimits: true, reconcileQuota: true)` 与 `codex_status(..., reconcileQuota: true)`；若为过期摘要则先用 `reconcileQuota: false` 核验健康后再开启 `reconcileQuota: true`）。
  4. 按上表六态分流恢复挂起会话（如 `codex_goal(action: "set", status: "active")` 或通过 `codex_send` 发送简短续跑指令）。
- **可选故障排查：空闲重连报活跃残留错误**：
  - 若持久化 `app-server` 桥接在无真实用户 Turn 时重连报错（例如提示仍有活跃请求或残留子代理订阅），应先通过 `drain-check` 与桥接状态查询确认确无真实活跃会话，再优先使用桥接公开支持的取消订阅/释放线程接口（如 `codex_unsubscribe_thread`）释放已跟踪会话并重试重连；若仍无法恢复，向用户汇报并按该桥接自身文档重启桥接服务，**不在通用技能流程中强行终止未知后台进程**。

## 全池不可用状态与恢复时间

当 `cockpit_switch.mjs switch` 退出码为 `2` 时，先按 `reason` 精确分流，避免将技术故障或筛选排除误报为全池耗尽：

- **`no_accounts_configured`**：目标平台在 Cockpit-Tools 中未配置任何账号。
- **`no_eligible_candidates`**：池内仍有健康套餐号但被 `--exclude-account` 或当前号过滤排除；调整筛选条件重查，不进入全池耗尽确认流程。
- **`quota_status_unverified`**：池内任一账号配额拉取失败、不可用或缺少周期窗口证据（查看 `quotaErrors`）；按技术故障排查重试，不误判为全池耗尽。
- **`explicit_target_unusable`**：点名目标号无可用套餐（或处于不可用/无余额状态）；向用户汇报原因及可替代健康号（仅当 `creditConfirmationRequired: true` 且用户明确确认后，方可用 `--force-current`）。
- **`no_usable_accounts`（已确认全池套餐耗尽）**：
  - **单账号恢复时刻**：取该账号所有归零窗口重置时间戳的最大值 `recoveryResetAt = max(blockingWindowResets)`；若存在缺少 `resetAt` 的归零窗口，在完整结果、裁剪投影与 `accountsWithCreditsOnly[]` 中均保留 `recoveryResetAtIncomplete: true`（仅视作已知下界）。
  - **全池最早恢复时刻**：取全池最小值 `nextEarliestResetAt = min(account.recoveryResetAt)`（附 `secondsUntilEarliestReset` 与可选 `nextEarliestResetAtIncomplete: true`）。
  - **Credit 人工确认拦截**：仅收录确实无可用套餐且持有可动用 `Credit` 或未兑换重置卡的账号至 `accountsWithCreditsOnly[]` 并置 `creditConfirmationRequired: true`。此时停止新请求、禁止循环轮询、严禁擅用 `Credit` 或兑换重置卡，向用户汇报 `nextEarliestResetAt` 与 `accountsWithCreditsOnly[]` 等待决定。
