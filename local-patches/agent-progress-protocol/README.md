# AgentTeams 强制进度协议（fork 本地叠加补丁）

本目录是 `Hwanwool/Agent-Teams-P` 上的一次 **fork-local overlay**，叠加在上游
`main`（基线 `770f87b6063efdc03b418e78a296046fbc6eaa63`）之上。它不是上游功能，
也不是从本仓库 `src/` 重新构建得到的产物。

## 目的与行为

原安装构建的 progress 模块只在约 60 秒无人更新任务时注入一条较软的自动提醒，
成员容易把它当作“知道了、稍后再报”。本次已验证的本地修改只做三件事：

| 文件 | 改动 | 效果 |
| --- | --- | --- |
| `lib/progress.js` | 新增 `MANDATORY_PROGRESS_PROTOCOL`（5 条常驻约定）；`progressReminderText()` 改为强制确认文案 | 明确约每 60 秒主动汇报；收到提醒后下一个工具调用必须是 `agent_teams_update_task(status="in_progress")` 并等待返回；后续每条提醒都是新的强制确认；强调有界小步与不改变范围/验收/质量门禁 |
| `lib/members.js` | 导入 `MANDATORY_PROGRESS_PROTOCOL` 并在 `memberPersona()` 的 `Working rules:` 之前注入 | 每个成员（无论是否有 execution prompt）都带常驻约定；保留原 persona、成员级 guidance 优先级与 profile 截断行为 |
| `lib/scheduler.js` | 导入并在 `assignmentPrompt()` 的依赖结果之前注入 | 自动派发与质量契约 prompt 也带同一约定；原任务/依赖/契约文本不变 |

未改动提醒循环本身：仍是 60 秒默认间隔、待确认期间不重复发送、`update_task`
推进 `task.updatedAt` 后确认并重新计时。**没有新增自动暂停、隔离或硬 watchdog 逻辑。**
已装基础构建中的 `lib/tools.js` / `lib/snapshot.js` 原本已引用这些导出，本叠加层不改它们。

## 基线与为什么不是 `src/` TypeScript

- 公开上游 GitHub `main`（`770f87b6`）以及公开 npm `0.1.34` tarball（经 unpkg 核对：
  `lib/progress.js` 为 404，`lib/tools.js` 没有相关 import）都**不含 progress reporter**。
- 作者机器上实际安装的 `@nanmicoder/dsh-agent-teams@0.1.34` 是较新的本地/定制构建：
  其 `package.json` 仍标 `0.1.34`（SHA-256 `A46C27B3…CD1238`，`license: MIT`），但其
  `lib/` 已包含 `progress.js` 及软提醒版本。本补丁正是相对这个安装基线的最小修改。
- 因此不能诚实地把改动回放到上游 `src/*.ts`（没有对应源模块），也没有伪造 TS 实现、
  修改根目录 `lib/` 构建产物或声称经过上游 `pnpm build`。这里发布的是对已安装构建
  三个文件的原样补丁文件与字节一致的最终文件。

**基线指纹（打补丁之前，三个文件均来自安装构建的备份）：**

| 文件 | SHA-256（大写） |
| --- | --- |
| `lib/progress.js`（base） | `81324613B347F1EE8EFF74A96CBD16AF80DA7A56A226E4A567B92728DB41000A` |
| `lib/members.js`（base） | `97D92C315F2180766160E00768361BB0B9CD57C096CCFDB8616FDFBBE25C25ED` |
| `lib/scheduler.js`（base） | `402692A237218147FA3812CFE43E1C72C836CD9C87884CA469C2F509EEB48963` |

只把本叠加载到与上述指纹完全一致的安装基线上；不匹配时不要覆盖，因为那是未知版本。

## 内容

- `lib/progress.js`、`lib/members.js`、`lib/scheduler.js`：最终验证版本，字节与作者机器上
  验证过的已装文件一致（补丁后哈希见 `verification/SHA256SUMS`）。
- `patches/01-progress.js.patch`、`02-members.js.patch`、`03-scheduler.js.patch`：
  由备份 `.orig` 到最终文件的统一 diff，UTF-8、LF、相对路径 `a/lib/…`、`b/lib/…`，便于审阅。
  已在临时副本从基线 `.orig` 实测：在包含 `lib/` 的目录对三个补丁逐个执行
  `git -c core.autocrlf=false apply -p1 <补丁路径>`，结果三件文件的哈希与下方最终哈希完全一致。
  注意：若全局 `core.autocrlf=true` 且直接 `git apply`，Git 会把结果转成 CRLF，哈希将不匹配；
  请用前述 `-c core.autocrlf=false`，或在任何应用方式后先核对哈希。推荐的字节级应用方式仍是
  直接复制 `lib/` 最终文件；其它 `patch` 工具的换行处理未经本次实测。
- `tests/progress-protocol.test.mjs`：已验证的聚焦测试。相对作者工作区原件唯一改动是去掉
  写死的默认安装目录，改为**必须**设置 `AGENT_TEAMS_PLUGIN_DIR`；所有断言不变。
- `tools/readonly-context-review.mjs`：已验证的独立只读脚本，仅 captain 手动运行，读会话日志
  尾部有限帧并输出机械简报；不写文件/团队状态、不调 LLM、不暂停或恢复成员。它**不是**
  已接入的 `agent_teams_*` 工具，也不是 watchdog，不会自动触发。脚本内 usage 文本仍写原
  工作区路径，实际执行以本目录路径为准。
- `tools/hash-files.mjs`：只读 SHA-256 辅助脚本（原样收录）。
- `verification/VERIFIED.md`：验证摘要；`verification/SHA256SUMS`：本目录随仓库发布文件指纹。

## 应用到安装副本（可选，由操作者手动执行）

以下操作不在本次提交/推送中执行；本次只向 fork 提交本目录，没有改任何已装插件。

1. 先备份安装插件的三个原文件，并确认 base 哈希与上表一致。
2. 从安装插件包根目录（含 `lib/`）复制三个最终文件，例如在 Git Bash/WSL：

   ```sh
   PLUGIN_DIR="${AGENT_TEAMS_PLUGIN_DIR:?set to the installed agent-teams package root}"
   OVERLAY="local-patches/agent-progress-protocol"
   cp "$OVERLAY/lib/progress.js"   "$PLUGIN_DIR/lib/progress.js"
   cp "$OVERLAY/lib/members.js"    "$PLUGIN_DIR/lib/members.js"
   cp "$OVERLAY/lib/scheduler.js"  "$PLUGIN_DIR/lib/scheduler.js"
   AGENT_TEAMS_PLUGIN_DIR="$PLUGIN_DIR" node "$OVERLAY/tests/progress-protocol.test.mjs"
   ```

   PowerShell 可先 `$env:AGENT_TEAMS_PLUGIN_DIR = '…'`，其余对应用 `Copy-Item`。
3. 如需回滚，从第 1 步自己的备份恢复三个文件并核对 base 哈希。

测试会以进程内 ESM hook 仅替换无法解析的 `@deepseek-ai/*` peer imports，然后动态导入
真实已装/已克隆文件，不向插件目录或 profile 写入。仅在本仓库内检查语法可运行
`node --check`；完整测试需要一个已打好补丁并含其余模块的安装包。是否需要重载/重启，
取决于宿主如何加载模块，本次**未重启 DSH，也未声称运行中的旧模块即时生效**。

## 明确未包含 / 非目标

- 不修改上游 `src/`、根目录 `lib/`、`package.json`、版本号或依赖清单；没有上游构建流程产物。
- 未实现“把只读审查接入自动提醒/督办”的内嵌功能；`tools/t3-stage1.mjs` 及任何 t3 未验证
  草稿、活动审查新模块均未纳入。独立只读脚本只作为手动辅助工具提供。
- 不实现硬 watchdog，不新增自动暂停、隔离、抢占或强制 kill；不改变任务/质量门禁契约。
- 不收录宿主全局 `AGENTS.md`、会话日志、团队状态、个人绝对路径、session id 或原始本地
  日志；验证证据为脱敏后的摘要。
- 本次只交付该叠加层并快进推送到 fork；后续更新须用户明确授权，不自动重复推送。

## 许可与归属

原始安装包元数据为 MIT（作者与项目信息见其 `package.json`）；这里的最终 `lib/*.js` 是
其修改版，版权归原作者。仓库其它内容遵循仓库根 `LICENSE`。本目录只记录本地修改与验证。
