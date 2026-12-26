# 活跃会话排空门禁与切号后恢复参考

返回 [主技能 cockpit-account-switcher](../SKILL.md) | 参阅 [Cockpit 自动化协议与多平台限额参考](protocol-and-quotas.md)

## 目录

- [活跃会话排空核查载荷](#活跃会话排空核查载荷)
- [切号前双重核验载荷](#切号前双重核验载荷)
- [可选持久化桥接适配](#可选持久化桥接适配)
- [候选账号排序公式](#候选账号排序公式)
- [桌面实例切号重启流程](#桌面实例切号重启流程)
- [长驻服务状态同步](#长驻服务状态同步)
- [全池不可用状态与恢复时间](#全池不可用状态与恢复时间)

## 活跃会话排空核查载荷

常规归零按[主技能](../SKILL.md#常规自动切号)一次确认、一步切号。`switch` 先检查调用者祖先进程，再在配额刷新前、写盘前各核查一次排空。宿主自身进程树（含 GUI、CLI、daemon）命中或进程枚举失败均以退出码 `3` 阻断，`--ignore-running` 无法绕过宿主保护。

- 已知有在途请求或 `switch` 返回 `reason: "sibling_sessions_still_running"` 时，只核查同账号相关会话。无自动扣费风险（含仅持未兑换重置卡）时**应非阻塞等待自然结束，不要首次受阻就直接中断并打扰用户**：
  - 若 Cockpit 返回 `creditRiskStatus: "unknown"` 且 `creditRiskError: "cockpit_omits_client_credit_flags"`，直接复用第 1 步客户端/桥接只读结果（如 `credits.hasCredits === false` 且无自动回退）；客户端已确认无自动扣费风险时按安全等待处理，不要误把 Cockpit 缺少客户端标志当成“风险未核实”而立刻中断。
  - 核对 `runningSessions[]` 对应会话（及可选桥接状态）是否正在推进还是卡在阻塞审批/提问（含嵌套会话/子任务审批）：确在正常推进时，优先使用宿主完成回调监听或**有限单次延时定时器**（如 `1–3` 分钟重检一次进展，严禁紧凑循环轮询）静默等待，待排空后重新核验与切号；仅在命中需人工拍板的阻塞审批/提问、连续等待无进展或风险/身份/排空确实无法核实时暂停并向用户报告。
- 遇并发切号过渡（如 `external_switch_detected` 仅含 `platform_lock` 或 `cockpit_switch_busy` 信号，或对端切号仍在写入/等待排空过渡中）：先停止覆写并做只读复核；若确认对端尚未落盘且原号仍耗尽、无自动扣费风险，可短时有限延时后再次只读核验，确认已切入可用号则按第 3 步恢复，确属异常或长期卡滞再暂停报告（严禁对已完成外切盲目重切）。
- 已开启自动扣费且套餐归零，或出现 `creditBurnWarning: true` 时，停止派发。在用户与宿主授权范围内暂停或中断已核实仍在扣费的同账号会话，确认空闲后再切号。`creditRiskStatus: "unknown"` 且客户端也无法核实时暂停并报告。
- 仅在手动巡检、排障或非零退出后单独探测，例如在技能根目录运行 `node scripts/cockpit_switch.mjs drain-check --platform codex --active-window-sec 1800`。确认空闲需要 `drainState === "confirmed_clear"` 且 `clearToSwitch === true`。

- **内置本地探测平台（`probeSupported: true`）**：
  - `codex`：扫描 `$CODEX_HOME/sessions` 近期 `rollout-*.jsonl`（按 `threadId` 去重取最新，扫描深度上限 6 层，尾部遇超长记录或损坏 JSONL 时按 fail-closed 保守处理）及可选 `--mcp-log-dir`（也可通过环境变量 `CODEX_MCP_LOG_DIR` 启用，命令行参数优先、两者皆空时停用；适用于按 `<threadId>/<turnId>.jsonl` 逐行记录顶层或 `data` 封装式 Codex `app-server` 事件 `turn/started`、`turn/completed`、`error` 的兼容桥接日志，其中带 `willRetry: true` 的可重试错误及尾部损坏日志仍按运行中处理，无此格式桥接时须留空）；目录超深、读取失败或文件读取异常均记入 `probeErrors` 并以退出码 `3`（`drain_probe_failed`）阻断。
  - `antigravity` / `antigravity_ide`：具备严格本地回环 `$ANTIGRAVITY_LS_ADDRESS` 与 `$ANTIGRAVITY_CSRF_TOKEN` 时依次请求 `GetAllCascadeTrajectories` 与 `ListConversations`（两个请求均强制 `redirect: "error"` 禁止重定向越界，且不输出用户对话标题）。
  - `claude_manager`：扫描 `~/.claude/projects` 近期 `.jsonl` 会话文件（该平台扫描窗口上限为 `300` 秒，输出 `effectiveActiveWindowSec: 300`）。
- **无内置本地探测的平台**默认返回 `probeSupported: false`、`drainState: "unverified"`、`clearToSwitch: false`，以退出码 `3`（`drain_unverified`）阻断自动切号。可用 `--process-names` 探测活跃 CLI 进程，或在人工或宿主确认同账号确无在途请求后再传 `--ignore-running`。
- **进程名探测**按 PID 排除本次脚本及其 `tasklist` 或 `ps` 子进程。其他同名进程仍计入活跃会话。枚举失败或结果无法解析时按未核实处理。宿主祖先进程保护独立执行。

## 切号前双重核验载荷

- **客户端**。一次只读获取生效邮箱、套餐类型、工作空间 UUID（如适用）、周期余量与附加 `Credit` 开关。传 `--from-email` 和 `--from-workspace-id`，个人号工作空间名为空但有 `rateLimits.accountId` 等 UUID 时照传。已知原 Cockpit ID 时加 `--from-account-id`。身份无法核实时暂停自动切号。
- **观察起点**。把发起读取的时间、限额/额度耗尽事件触发时间（例如限流报错时刻或可选桥接记录的等待事件时间）或已有 `observedAtIso` 传给 `--observed-at`。缺失时按脚本启动时刻和来源身份兜底，无需刷新全池，也不要用 `latestSwitchAtIso` 代替。
- **来源消歧**。省略 Cockpit ID 时优先匹配工作空间与邮箱，精确匹配多行即阻断。缺少工作空间映射时按邮箱定位。同邮箱多行可传原套餐 `--from-plan <plan>`，或在本地邮箱和 UUID 仍与两个来源参数一致时用本地套餐。各行套餐须已知且仅一行匹配。已核实外切到另一个邮箱的唯一当前账号时，原邮箱多行不妨碍核验新号。
- **排除与竞争**。客户端确认归零且缓存可能滞后时加 `--current-exhausted`，自动选号和 `--to` 均排除已耗尽来源。写盘前持锁复查排空、身份和[切号记录](protocol-and-quotas.md#切号观察与互斥)。检测到外切即停止覆写，包括切回原号。

```bash
# 在技能根目录执行，使用客户端实时身份。已知原 Cockpit 账号 ID 时追加 --from-account-id
node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --allow-switch
```

| 结果 | 处置 |
| :--- | :--- |
| `already_switched_externally` | 退出码 `0`，`switched: false`。当前号刷新后 `usable: true`，按下方[只读复核与摘要新鲜度](#切号前双重核验载荷)核验恢复。`--dry-run` 仅预览。 |
| `current_account_still_usable` | 原号可用。留意过期摘要与扣费风险，不必换号。 |
| `switched: true` | 退出码 `0` 时同步认证。退出码 `4` 时凭据已落盘，仅修复[桌面重启](#桌面实例切号重启流程)，禁止重切。 |
| `external_switch_detected` / `external_identity_mismatch` | 退出码 `1`，`switched: false`。暂停派发与覆写，结合 `switchDetected`（含 `platform_lock` / `cockpit_switch_busy`）、`localClientIdentity` 与 `currentAccount` 做下方只读复核。身份有歧义时，返回的账号仅供排查。 |
| `target_reauth_required` | 退出码 `1`，`switched: false`，`writeConfirmedAbsent: true`。目标账号在 Cockpit-Tools 中需重新授权，只读核验已确认未写盘；可重登该账号或传 `--exclude-account <targetId>` 改选其他健康套餐号。 |
| `codex_process_probe_failed` | 退出码 `3`，`switched: false`，`writeConfirmedAbsent: true`。Windows Codex 切号前探针在退场等待与最多 2 次只读校验重试后仍失败，已确认未写盘（若首轮已关闭旧桌面会附 `desktopClosedBeforeFailure: true`）。排查提权、卡死或未退净的 `ChatGPT.exe` 进程及 Cockpit 日志后再重试。 |
| `switch_receipt_unconfirmed` | 退出码 `1`。先只读查明回执和最终写盘结果。GUI 切号期间的 `operation_failed` 或探针异常伴随状态变更均不能证明未写盘。确认请求已结束且结果明确（如外切已完成或请求被拒且未写盘）后才做下方复核。仍有待处理写入或结果不明时暂停报告，禁止重试。 |

**只读复核（含 `staleQuotaNote` / `summaryStale: true` 过期摘要核验）**。执行无副作用的只读核查（若使用带自动恢复开关的桥接，须保持关闭），核对客户端、本地凭据与 Cockpit 的生效账号、工作空间和实时套餐余量。身份唯一一致且所有生效套餐窗口均有余量时，直接[同步认证](#长驻服务状态同步)并继续；若属 `platform_lock` 或并发外切过渡且原号仍耗尽、无自动扣费风险，按上方[有限延时复核规则](#活跃会话排空核查载荷)处理，其余情况暂停报告。开启自动回退本身不影响健康套餐，续跑不得消耗 `Credit`。禁止自动重切。

## 可选持久化桥接适配

以下流程仅适用于持有内存认证状态或维护持久化会话池的可选第三方桥接，具体工具名与参数以宿主实际安装的桥接契约为准；未配置桥接时直接使用客户端自身的认证重载能力。

1. **切号前只读一次**。通过桥接的无副作用只读账号接口一次性读取生效身份、工作空间与实时周期限额（关闭自动恢复/续跑副作用）；缺字段时先核对工具参数定义。复用本轮结果直接切号，无需重复排查、刷新全池或拉取无过滤会话列表。
2. **成功且摘要新鲜**。退出码 `0` 且无 `staleQuotaNote`、`summaryStale: true` 时，仅当桥接仍持有旧号时调用其空闲重连/认证重载接口，已确认生效则跳过。随后调用一次带状态对账/恢复能力的账号与限额核查接口确认新号健康，同轮按目标会话 ID 检查原任务状态。
3. **摘要过期或需复核**。即使 `already_switched_externally`，摘要过期也先按第 1 步无副作用只读核验。非零退出先按[结果分流](#切号前双重核验载荷)，回执未明时先核实写盘结果。排障期间查询会话保持无副作用只读模式。若已确认落盘且桥接仍在旧号，重载后再只读核验新号；核验通过直接按第 2 步对账并[恢复会话](#长驻服务状态同步)，无需重复重连。
4. **空闲重连报活跃残留**。先调用桥接的全局会话状态查询接口（核查所有已追踪及嵌套会话/子任务是否持有待决审批或输入）并结合排空诊断：若仍有在途同号任务正常运行且无自动扣费风险，按上方[排空等待规则](#活跃会话排空核查载荷)非阻塞等待其自然结束再重连；若卡在阻塞审批/输入，按对应请求项处理或升级汇报；仅在确认无真实在途请求、仅余陈旧订阅时调用退订/释放接口并重试重连。仍失败时报告并按桥接文档重启服务，不强制终止未知进程。

## 候选账号排序公式

`switch`（含 `--dry-run`）先读全池缓存，再实时核实当前号、本地身份匹配号和来源号。指定 `--to` 时只额外刷新目标。自动选号还刷新异常或过期摘要、归零且重置时间不完整的账号。进入实时刷新阶段和每批重排前按最新时刻补刷已到重置时间的归零账号。

按用户指定策略排序（CLI 当前默认 `nearest-deadline`，可随时改为 `most-remaining`、`earliest-reset` 或 `--to <accountId>`），新鲜摘要优先。每批最多核实两个领先的缓存候选，刷新后重排，直至第一名已实时核实可用。没有候选时补刷剩余账号再判断全池状态。`status --refresh` 始终请求全池实时刷新。

| 策略参数 | 排序目标与数学定义 | 典型适用场景 |
| :--- | :--- | :--- |
| `--strategy nearest-deadline` | 仅在 `usable === true`（套餐内周期额度未耗尽且 `creditOnly === false`）的候选中，按有效期内最近截止点 `min(windowResets..., resetCardExpiresAt)` 升序排列；并列时优先较早长期窗口重置时间与较高瓶颈余量 | 多账号存在不同窗口重置时间点或临期重置卡时，优先消耗临近刷新的**套餐内周期额度**（`resetCardExpiresAt` 仅作只读排序依据，绝不自动兑换重置卡，也不选中套餐已归零的账号） |
| `--strategy most-remaining` | 仅在 `usable === true` 的候选中，按长期窗口剩余百分比 `secondaryRemainingPercent`（单窗口平台取 `bottleneckRemainingPercent`）降序排列，其次按主窗口余量降序 | 希望优先调用长周期套餐余量最充裕的账号、均衡各账号负载水位 |
| `--strategy earliest-reset` | 仅在 `usable === true` 的候选中，按主短期窗口重置时间 `primaryResetAt`（缺失时回退至最近有效截止点 `nearestDeadlineAt`）升序排列，其次按瓶颈余量降序 | 仅关注主速率窗口最早恢复顺序的场景 |
| `--to <accountId>` | 直接指定目标 Cockpit `accountId`（同样执行外部身份核验，默认强制要求 `usable === true`；仅在用户明确确认授权消耗 `Credit` 后方可配合 `--force-current` 切入已核实且具备可动用 `Credit` 的目标，仍拒绝非 `available`/`stale` 的未核实状态或无余额目标） | 用户点名切换到指定工作空间或特定套餐账号 |

## 桌面实例切号重启流程

对齐 Cockpit-Tools 标准切号与启动实现，`cockpit_switch.mjs` 在 `switch` 全链路中自动维护默认桌面端运行态一致性：

1. **切号前运行态快照（Pre-Switch Snapshot）**：
   - 调用 `Operation::Switch` 前，脚本读取 `~/.cockpit_tools/config.json`（各平台 `*_app_path`、`codex_restart_specified_app_on_switch`、`codex_specified_app_path`）与 `instance_registry.sqlite`（默认实例 `launchMode`、`extraArgs` 及多开实例 `instance_profiles.user_data_dir`），先核查调用者祖先进程以执行宿主自保护，再探测运行中的默认桌面 GUI 主进程并记录 `wasRunningBeforeSwitch` 与 `beforePids`（也可单独运行 `node scripts/cockpit_switch.mjs instances --platform <platform>` 查看）。
   - **进程边界过滤**：
     - 排除 Electron / Chromium 辅助子进程及 Node 工作进程（含 `--type=*`、`crashpad_handler`、`--ms-enable-electron-run-as-node`、`--node-ipc`、`--import`、扩展目录及 `.js`/`.mjs` 脚本入口），并对同一 GUI 主进程派生的子进程去重。
     - 排除非宿主祖先的 CLI 与后台子进程。macOS 优先读取进程自身的可执行路径，以最近的独立 `.app` 及其直接 `Contents/MacOS` 主程序识别桌面，排除参数引用的应用和嵌套 Helper。
     - 排除跨平台（Windows / macOS / Linux）绑定了非默认 `--user-data-dir` 的多开隔离实例（`isolatedMultiInstances`），避免影响固定在其它账号上的独立多开窗口。
     - 系统进程枚举失败时返回 `processProbeError`，在 `switch` 阶段以退出码 `3`（`desktop_probe_failed`）阻断。
2. **各平台 `request.automation` 原生切号行为差异**：
   - **停止但不重启（`stops_without_relaunch`，适用于 `codex`、`gemini_desktop`）**。服务端以 `launch = false` 调用 `switch_codex_account` 或 `switch_gemini_desktop_account`，写入前关闭默认桌面端，写入后由脚本按原运行状态重启。macOS 上的 Gemini Desktop 通过 Bundle ID `com.google.GeminiMacOS` 和主程序名识别。若 Windows 上的 `ChatGPT.exe` 退出期间触发 `CODEX_PROCESS_PROBE_FAILED`，脚本先按首次发出请求前的快照确认零变更，再等待进程稳定。稳定后先排空，再按首次基线复核磁盘与实时列表，最多重试 2 次。探针未稳定时停止重试，状态变化或读取异常时返回 `switch_receipt_unconfirmed`。成功后仍按首次切号前的 `wasRunningBeforeSwitch` 决定是否恢复桌面。
   - **仅注入不重启（`injects_without_relaunch` / 条件重启：`antigravity`、`antigravity_ide`、`claude_manager` 的 CLI OAuth/ApiKey 模式、关闭 `ghcp_launch_on_switch` 时的 `github-copilot`）**：服务端按配置仅更新磁盘凭据或条件启动（`v1.6.9` 实际拉起时返回 `effect: "client_started"`），外部已打开的桌面进程若未由服务端重启将继续持有旧内存登录态。
   - **服务端原生重启默认实例（`restarts_default_by_cockpit`：`t3code`、`cursor`、`windsurf`、`zed`、`kiro`、`qoder`、`qoder_cn`、`codebuddy`、`codebuddy_cn`、`workbuddy*`、`trae*`、`zcode`、`minimaxcode`、`claude_manager` 的 `DesktopOAuth`/`DesktopGateway` 模式）**：服务端切号时原生关闭并拉起默认实例（`v1.6.9` 返回 `effect: "client_started"`；若拉起失败则返回 `effect: "client_credentials_applied"` 且 `warnings: ["client_launch_failed"]`，此时脚本跳过原生等待直接接管回退拉起）。
   - **纯 CLI 平台（`cli_only`：`grok`、`codebuddy_cn_cli`）**：无默认桌面 GUI 实例（除非显式传入 `--desktop-exe`）。
3. **切号后对账与按原态重启（Post-Switch Reconciliation）**：
   - **切号前未运行（`wasRunningBeforeSwitch === false`）**：默认保持关闭（`action: "not_running_before_switch"`），仅当显式传入 `--launch-client` 时拉起客户端。
   - **切号前正在运行（`wasRunningBeforeSwitch === true`）**：
     1. 若旧 `beforePids` 已退出且已有新主进程在跑，直接判定 `action: "already_restarted_by_cockpit"`，不重复拉起（当服务端返回 `warnings: ["client_launch_failed"]` 时跳过等待，直接进入回退拉起）。
     2. 在关闭残留旧进程前先校验启动目标可达性；确认可达后先优雅关闭旧进程（Windows `taskkill /PID`、POSIX `SIGTERM`），超时未退再强制结束。
     3. 按优先级异步拉起并捕获启动异常（含 POSIX `spawn` 的 `error` 事件）：`--desktop-exe` 显式路径 -> Windows 最新注册商店包（精确包名优先于通配运行包，使用 `explorer.exe shell:AppsFolder\...` 或 `Invoke-CommandInDesktopPackage`） -> macOS `open -n -a <AppBundle>` 或 `open -n -b <BundleId>` -> `config.json` 配置路径、实测路径或 `PATH` 可执行文件（Codex 启动前清理 `CODEX_ELECTRON_USER_DATA_PATH` 与 `CODEX_CLI_PATH`）。
     4. 轮询确认（默认上限 `15000ms`）连续两次采样命中同一新主进程 PID 且旧 PID 已清空后返回 `restarted: true`；若 Codex 启用了 `codex_restart_specified_app_on_switch` 且切号前该附加应用正在运行（或显式传入 `--launch-client`），同步重启 `codex_specified_app_path`。
   - **退出码 `4`（`switched_but_instance_restart_failed`）处置**：此时磁盘凭据已切换完成（`switched: true`），严禁重新选号再次切换；仅需依据 `instanceRestart.error` 修复应用路径或重新拉起桌面端，再执行下方认证重载与恢复。

## 长驻服务状态同步

确认切号结果及桌面运行状态后，按需同步持有内存认证的客户端或守护进程。

- **单次 CLI 进程**：下次调用自动读取新凭据；若上一步因过期摘要（`staleQuotaNote`）切入，先核实实时周期额度再继续派发任务。
- **桌面 IDE / 客户端**：确认桌面实例按重启回执完成重载并核对已切换至目标健康账号后，按原任务进度继续推进未完成步骤。
- **长驻服务**。按[桥接适配](#可选持久化桥接适配)核验并对账，再看原会话状态。

| 重载后会话状态 | 推荐动作 |
| :--- | :--- |
| `running` | 继续跟进现有 Turn（不重复发消息） |
| 已完成，且原任务仍有既定下一步 | 直接推进下一步任务 |
| 已完成，且原任务全部结束 | 正常整理交付结果 |
| 因限额挂起或因止损中断，仍有未完成任务 | 优先用宿主恢复机制激活。必须发消息、意图明确且无变更时只发简短继续提示（如 `"Continue"` 或与当前对话语言一致的等价短语），有变更仅补简短增量，不重发长文 |
| 存在业务侧待确认/待输入项 | 沿原业务流程响应 |

## 全池不可用状态与恢复时间

当 `cockpit_switch.mjs switch` 退出码为 `2` 时，先按 `reason` 精确分流，避免将技术故障或筛选排除误报为全池耗尽：

- **`no_accounts_configured`**：目标平台在 Cockpit-Tools 中未配置任何账号。
- **`no_eligible_candidates`**：池内仍有健康套餐号但被 `--exclude-account` 或当前号过滤排除；调整筛选条件重查，不进入全池耗尽确认流程。
- **`quota_status_unverified`**：池内任一账号配额拉取失败、不可用或缺少周期窗口证据（查看 `quotaErrors`）；按技术故障排查重试，不误判为全池耗尽。
- **`explicit_target_unusable`**：点名目标号无可用套餐（或处于不可用/无余额状态）；向用户汇报原因及可替代健康号（仅当 `creditConfirmationRequired: true` 且用户明确确认后，方可用 `--force-current`）。
- **`no_usable_accounts`（已确认全池套餐耗尽）**：
  - **单账号恢复时刻**：取该账号所有归零窗口重置时间戳的最大值 `recoveryResetAt = max(blockingWindowResets)`；若存在缺少 `resetAt` 的归零窗口，在完整结果、裁剪投影与 `accountsWithCreditsOnly[]` 中均保留 `recoveryResetAtIncomplete: true`（仅视作已知下界）。
  - **全池最早恢复时刻**：取全池最小值 `nextEarliestResetAt = min(account.recoveryResetAt)`（附 `secondsUntilEarliestReset` 与可选 `nextEarliestResetAtIncomplete: true`）。
  - **Credit 人工确认拦截**：仅收录确实无可用套餐且持有可动用 `Credit` 或未兑换重置卡的账号至 `accountsWithCreditsOnly[]` 并置 `creditConfirmationRequired: true`。此时停止新请求、禁止循环轮询、严禁擅用 `Credit` 或兑换重置卡，向用户汇报 `nextEarliestResetAt` 与 `accountsWithCreditsOnly[]` 等待决定（此处的“禁止循环轮询”针对已确认全池耗尽等待人工决定的场景；`sibling_sessions_still_running` 等在途排空按上方[非阻塞等待规则](#活跃会话排空核查载荷)处理）。
