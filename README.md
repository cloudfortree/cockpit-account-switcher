# cockpit-account-switcher

基于 `Cockpit-Tools` 本地回环 WebSocket 自动化协议的 Agent Skill，用于在多账号套餐周期额度归零时自动完成活跃会话排空核查、单步账号切换、运行中桌面客户端按原态重启、长驻服务重连与未完成任务恢复，同时严格隔离非套餐 `Credit`（付费、AI、超额余额与重置卡）。

> [!IMPORTANT]
> **当前实机验证范围说明**：目前**仅对 `codex` 完成了实机端到端切号流程验证**（涵盖 `Cockpit-Tools` 本地 WebSocket 切换、桌面端重启、`codex-app` MCP 重连与任务恢复）。其余 22 个内置平台（如 `antigravity`、`antigravity_ide`、`claude_manager`、`cursor`、`windsurf`、`github-copilot` 等）及动态透传平台当前仅依据 Cockpit-Tools 公开协议结构实现，并通过了隔离模拟回归，**尚未在真实客户端上完成实机切号验证**。在非 Codex 平台首次实机使用前，请先运行只读 `status --refresh` 与 `switch --dry-run` 核对真实载荷字段与桌面重启行为。

## 目录结构

| 路径 | 说明 |
| :--- | :--- |
| [SKILL.md](SKILL.md) | Agent Skill 入口与自动切号决策流程 |
| [references/protocol-and-quotas.md](references/protocol-and-quotas.md) | Cockpit 本地 WebSocket 协议、多平台限额结构、Credit 隔离规则与脚本退出码契约 |
| [references/drain-and-recovery.md](references/drain-and-recovery.md) | 活跃会话排空门禁、切号前双重核验、选号策略、桌面重启与长驻服务六态恢复 |
| [scripts/cockpit_switch.mjs](scripts/cockpit_switch.mjs) | 零第三方依赖 Node.js CLI（支持 `platforms` / `status` / `instances` / `drain-check` / `switch`） |
| [tests/test_credit_guards.mjs](tests/test_credit_guards.mjs) | 33 项隔离端到端回归测试（使用本地回环模拟 WebSocket 与虚拟会话/身份目录） |
| [LICENSE](LICENSE) | GNU General Public License v3.0 全文 |

## 核心特性

- **自动切号与人工确认清晰分界**：任一套餐内周期窗口归零且池内存在其他 `usable === true` 套餐号时，单步执行 `switch --allow-switch` 并自动衔接重连与续跑；仅在需要动用/开启非套餐 `Credit`、兑换重置卡、切入纯余额账号或已确认全池耗尽时停止派发并等待人工确认。
- **多维安全门禁**：无条件宿主自保护（退出码 `3`）、Gate 1 与写盘前二次排空共用三态 Credit 风险评估（`armed | clear | unknown`）、多工作空间正/反向身份冲突核验、严格切号回执校验、故障/空池与全池耗尽分流、结构化控长截断（`--max-chars 512..500000`）与敏感凭据脱敏。
- **零外部 npm 依赖**：仅使用 Node.js 原生模块（需 Node.js 22.5+，内置 `node:sqlite` 与原生 `WebSocket`/`fetch`）。

## 安装为 Agent Skill

本仓库根目录即为标准 Agent Skill 包，可直接克隆到宿主技能目录使用：

```bash
# Antigravity 用户级技能目录
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.gemini/config/skills/cockpit-account-switcher

# 或 Codex / 通用 Agent Skills 目录
git clone https://github.com/cloudfortree/cockpit-account-switcher.git ~/.agents/skills/cockpit-account-switcher
```

## 快速命令示例

```bash
# 查看支持的平台（--live 实时查询本地 Cockpit-Tools）
node scripts/cockpit_switch.mjs platforms --live

# 只读检查 Codex 账号池周期额度、附加 Credit 风险与候选排序
node scripts/cockpit_switch.mjs status --platform codex --refresh --strategy nearest-deadline

# 只读探测活跃会话与桌面客户端运行态
node scripts/cockpit_switch.mjs drain-check --platform codex
node scripts/cockpit_switch.mjs instances --platform codex

# 可选预览（不改写凭据）
node scripts/cockpit_switch.mjs switch --platform codex --dry-run

# 常规单步切号（内置宿主保护、排空门禁、配额/身份核验与运行中桌面重启）
node scripts/cockpit_switch.mjs switch --platform codex --from-account-id <exhaustedId> --strategy nearest-deadline --allow-switch
```

## 运行隔离回归测试

测试全程在临时目录与本地回环模拟 WebSocket 上运行，不会连接真实 Cockpit-Tools 服务、修改真实账号凭据或操作真实桌面进程：

```bash
node --check scripts/cockpit_switch.mjs
node tests/test_credit_guards.mjs
```

## 许可证（License）

- **本仓库原创代码与文档（默认）**：采用 [GNU General Public License v3.0](LICENSE)（`GPL-3.0-only`）许可协议发布。
- **其它来源代码与外部组件**：如仓库后续引入第三方代码、外部生成产物或派生片段，其许可证均由各自原始来源决定并遵循对应上游声明；本技能在运行时通过本地协议或命令行交互的外部项目（例如 Cockpit-Tools、codex-app MCP 与各受管客户端）均属于独立软件，各自受其自身许可证约束。
