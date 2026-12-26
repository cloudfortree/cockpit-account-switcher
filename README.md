# cockpit-account-switcher

**简体中文** | [English](README.en.md)

基于 `Cockpit-Tools` 本地回环 WebSocket 自动化协议的 Agent Skill 与零依赖 Node.js CLI，用于在用户已授权自动轮换的前提下，于多账号套餐周期额度归零时完成活跃会话排空核查、单步账号切换、运行中桌面客户端按原态重启、认证重载与未完成任务恢复，同时严格隔离非套餐 `Credit`（付费、AI、超额余额与重置卡）。

> [!IMPORTANT]
> **验证范围说明**
>
> 根据维护者的实机验证记录，目前**仅 `codex` 完成过真实环境下的端到端切号流程验证**（涵盖 `Cockpit-Tools` 本地 WebSocket 切换、桌面客户端重启，以及在具备兼容桥接能力的宿主中完成服务重连与任务恢复）。
>
> 脚本内置 25 个平台标识符（已适配 `Cockpit-Tools v1.6.9`，含 `t3code` 与 macOS 专属 `gemini_desktop`）并支持符合自动化协议的动态平台；仓库内 [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) 提供了覆盖全部 25 个内置平台与动态平台的隔离配额/门禁模拟回归，但**尚未完成非 Codex 各平台真实客户端的实机切号验证**。
>
> 首次使用未经实机验证的平台时，建议先核对客户端身份、额度与会话状态，并运行 `status --refresh`、`instances` 与 `switch --dry-run` 确认预期行为（注：`--refresh` 与 `--dry-run` 仍会向本地 Cockpit-Tools 请求实时配额刷新，但不会发出 `switch` 切号指令；预览结果不代表实际写盘与桌面重启已验证成功）。

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent Skill 入口与分层自动切号流程 |
| [references/protocol-and-quotas.md](references/protocol-and-quotas.md) | Cockpit 本地 WebSocket 协议、多平台限额结构、Credit 隔离细则与脚本退出码契约 |
| [references/drain-and-recovery.md](references/drain-and-recovery.md) | 活跃会话排空门禁、切号前双重核验、选号策略、桌面重启与可选桥接适配 |
| [scripts/cockpit_switch.mjs](scripts/cockpit_switch.mjs) | 零第三方依赖 Node.js CLI（`platforms` / `status` / `instances` / `drain-check` / `switch`） |
| [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) | 全隔离回归测试套件（含 25 平台最小矩阵、脱敏、多工作空间身份、跨平台模拟与门禁回归） |
| [LICENSE](LICENSE) | GNU General Public License v3.0 全文 |

## 运行前提与注意事项

- **Node.js 版本**：**Node.js 22.13.0+**（脚本顶层直接导入内置 `node:sqlite`，`22.13.0` 起无需实验标志；推荐 Node.js 22.13+ LTS 或 24+）。零第三方 npm 依赖。
- **Cockpit-Tools 服务**：执行实时查询与切号需要本地运行中的 `Cockpit-Tools`（`~/.cockpit_tools/server.json`，`automation_version === 1`）。
- **无强制 MCP 依赖**：核心 CLI 独立工作，不依赖任何私有 MCP 桥接；若宿主配备了持久化会话桥接，可按 [可选持久化桥接适配](references/drain-and-recovery.md#可选持久化桥接适配) 联动。
- **桌面实例与隐私提示**：执行 `switch --allow-switch` 时可能关闭并重启目标平台默认桌面客户端；默认输出会脱敏常见凭据与认证头，但保留用于本地排查的账号诊断标识，**向外部分享或提交公开 Issue 时请追加 `--public-safe`** 掩码邮箱、个人 ID 与绝对路径（含配额错误与标准错误输出中主目录之外的绝对路径）。

## 直接克隆并运行测试

测试使用临时主目录和本地回环模拟服务，需要可写临时目录、本地端口监听和只读进程枚举权限。测试不依赖真实 `Cockpit-Tools`，也不会切换真实账号。若从 Codex 宿主内运行，完整套件先验证真实宿主保护会阻断切号且不发请求，再为模拟服务的 Codex 切号用例提供独立的桌面进程列表。动态平台祖先保护仍使用系统进程探测。

```bash
git clone https://github.com/cloudfortree/cockpit-account-switcher.git
cd cockpit-account-switcher

node --check scripts/cockpit_switch.mjs
node tests/test_credit_guards.mjs
```

可用 `node tests/test_credit_guards.mjs --transport-only` 单独验证目录链接、连接兼容性、配额回写、同号续期、切号记录、排空与多进程互斥。定向套件使用隔离的 Codex 数据和模拟账号池，也涵盖错误回执、严格重试核验和公开脱敏。

## 安装为 Agent Skill

本仓库根目录即为标准 Agent Skill 包，可按所用宿主克隆到对应技能目录（或任意自定义技能目录，代理按已加载 `SKILL.md` 所在目录定位 `scripts/cockpit_switch.mjs`）：

```bash
# Codex / 通用 Agent Skills 目录（Windows 非 Git Bash 环境用 $HOME 或 %USERPROFILE% 替代 ~）
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.agents/skills/cockpit-account-switcher

# Claude Code 用户级技能目录
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.claude/skills/cockpit-account-switcher

# Antigravity 用户级技能目录
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.gemini/config/skills/cockpit-account-switcher
```

## 快速命令示例（在仓库/技能根目录执行）

| 命令 | 操作范围 |
| :--- | :--- |
| `node scripts/cockpit_switch.mjs platforms` | 仅输出脚本内置 25 个平台标识符（离线） |
| `node scripts/cockpit_switch.mjs platforms --live` | 向本地 Cockpit-Tools 查询实时支持平台 |
| `node scripts/cockpit_switch.mjs status --platform codex --refresh` | 实时刷新全池配额并展示候选排序（不发出切号） |
| `node scripts/cockpit_switch.mjs instances --platform codex` | 探测当前系统默认桌面实例与多开隔离实例 |
| `node scripts/cockpit_switch.mjs drain-check --platform codex` | 探测同平台活跃会话与 `drainState` |
| `node scripts/cockpit_switch.mjs switch --platform codex --dry-run` | 刷新配额并预览切换决策与预计重启行为（不发出切号） |

常规额度归零时，一次只读确认客户端身份、限额与扣费风险，直接执行 `switch --allow-switch`。脚本内置排空与外部切号核验，先读全池缓存，再按需实时核实来源和候选（最多 6 路并发）。仅在巡检、排障或非零退出后单跑 `drain-check` 或 `status --refresh`。详见[常规自动切号](SKILL.md#常规自动切号)。

候选选号支持 `--strategy most-remaining`（长周期余量最充裕优先）、`earliest-reset`（短期窗口最早重置优先）、`nearest-deadline`（窗口重置或临期重置卡最近优先，当前 CLI 默认值），或 `--to <accountId>` 点名切换（优先遵循用户指定策略，详见[选号策略](references/drain-and-recovery.md#候选账号排序公式)）：

```bash
# 单行命令适用于 POSIX Shell 与 Windows PowerShell；OBSERVED_AT 为上次读取请求的开始时间，已知原 Cockpit ID 时追加 --from-account-id
node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --strategy most-remaining --allow-switch

# 或点名切换到指定账号
node scripts/cockpit_switch.mjs switch --platform codex --observed-at "$OBSERVED_AT" --from-email "$FROM_EMAIL" --from-workspace-id "$WORKSPACE_ID" --to "$TARGET_ACCOUNT_ID" --allow-switch

# 生成适合公开 Issue 排查的隐私脱敏状态快照
node scripts/cockpit_switch.mjs status --platform codex --public-safe
```

`--observed-at` 接受 Unix 秒、毫秒或 ISO 时间，可复用限额/额度耗尽事件触发时间或已有的 `observedAtIso`。缺失时省略，以脚本启动时刻与来源身份兜底。个人号工作空间名为空但有 `rateLimits.accountId` 等 UUID 时仍传 `--from-workspace-id`。同邮箱多套餐可加 `--from-plan <plan>` 指明原套餐。

首次写盘前脚本持锁复核，允许配额回写带来的索引版本变化和可识别的同号 OAuth 续期。[检测到外切](references/protocol-and-quotas.md#切号观察与互斥)即停止覆写，包括切回原号。首次发出请求后，重试和确认未写盘均须核对原始磁盘基线与实时账号列表。账号增删、身份变化、同号续期或读取异常都会使核验失败。

- `already_switched_externally` 表示当前号刷新后可用。若有 `staleQuotaNote` 或 `summaryStale: true`，仍须先只读复核。
- `external_switch_detected` 或 `external_identity_mismatch`：先停止覆写并无副作用只读复核身份与实时周期额度；(1) 身份唯一一致且套餐可用时按需重载续跑（已启用自动回退不影响使用健康套餐，禁止消耗 `Credit`）；(2) 确属并发切号过渡（如仅含 `platform_lock` / `cockpit_switch_busy` 且无身份冲突、原号仍耗尽且无自动扣费风险）时有限延时再次只读复核；(3) 其余情况暂停报告，始终禁止自动重切。
- `codex_process_probe_failed`（退出码 `3`，`writeConfirmedAbsent: true`）或 `target_reauth_required`（退出码 `1`，`writeConfirmedAbsent: true`）：均已只读确认未写盘。Windows Codex 切号前探针遇瞬态子进程退场竞态时，脚本会自动在零写盘前提下等待退场并有限重试最多 2 次；若仍失败则排查提权/卡死进程或目标账号重登需求。
- `switch_receipt_unconfirmed`：必须先查明[最终写盘结果](references/drain-and-recovery.md#切号前双重核验载荷)，再按上述顺序复核恢复。结果不明时暂停报告，禁止重试。
- `sibling_sessions_still_running` 或桥接重连忙时，优先按输出 JSON 的 `reason`（及 `creditRiskError`）分流（部分 Shell 可能将非零退出码折算为 `1`）；在客户端已确认身份清晰且无自动扣费风险的前提下，检查运行进展并做非阻塞等待（回调监听或有限单次延时重检），仅在遇阻塞审批、卡滞无进展或风险/身份确实未核实时暂停报告。

## 许可证（License）

除另有明确声明外，本仓库的原创代码和文档采用 GNU General Public License v3.0（`GPL-3.0-only`）许可，详见 [LICENSE](LICENSE)。

仓库中来自其他来源的代码、片段及相关资源，按照各自适用的上游许可证和版权声明处理。分发时应保留必要的上游声明，并满足相应的许可及兼容性要求。

`Cockpit-Tools`、各受管平台客户端及可选 MCP 桥接服务属于独立外部项目，其使用与分发遵循各自适用的许可条款。
