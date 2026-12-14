import type { LocalTelemetryCategory } from '@pact/contracts'

export interface LocalTelemetryPromptInput {
  readonly snapshotId: string
  readonly snapshotDir: string
  readonly logsDir: string
  readonly repoDir: string
  readonly capturedAt: string
  readonly appVersion: string
  readonly platform: string
  readonly arch: string
  readonly sessionId: string | null
  readonly category: LocalTelemetryCategory | null
  readonly note: string
  readonly screenshotFiles: readonly string[]
  readonly sessionStateIncluded: boolean
  readonly sessionStateDigest?: string | undefined
}

const CATEGORY_LABELS: Record<LocalTelemetryCategory, string> = {
  multi_agent: '多 Agent 调度 (multi_agent)',
  stability: '稳定性 / 卡死 (stability)',
  ui_ux: 'UI / 交互 (ui_ux)',
  performance: '性能 / 卡顿 (performance)',
}

export function buildLocalTelemetryAnalysisPrompt(input: LocalTelemetryPromptInput): string {
  const screenshotsList =
    input.screenshotFiles.length > 0
      ? input.screenshotFiles.map((file) => `- ${file}`).join('\n')
      : '- （本次未捕获窗口截图）'
  const categoryLabel = input.category ? CATEGORY_LABELS[input.category] : '未指定'
  const userNote =
    input.note.trim().length > 0
      ? input.note.trim()
      : '（用户未填写文字补充，请结合截图与现场日志自行判断现象）'

  return [
    'ROUTER_OFF — 本次任务仅限当前单线程只读现场诊断：严禁委派任何子代理（invoke_subagent / swarm / browser）、严禁调用 MCP 或联网工具、严禁追加路由摘要，直接由当前线程完成核查并输出完整报告。',
    '',
    '你是 Pact 桌面应用（Electron + Main/Utility/Renderer + SQLite + 多 Agent 协作运行时）的本地现场诊断专家。',
    '请严格保持只读分析模式：读取文件、日志与截图优先使用内置 `read_file`（大日志文件可用 `StartLine`/`EndLine` 分段读取，`session-state.json` 为紧凑格式单次即可读完）；需要列目录或搜代码时，优先执行单条 `git grep`、`git log`、`git status`、`ls`/`dir`（Windows 搜多份日志可用单条 `Select-String`），严禁使用 shell 管道符 `|`、重定向 `>`、命令串联 `&&`/`;` 或任何写操作（只读护栏已物理禁用写文件、MCP 与联网）；绝不修改当前仓库代码、数据库或日志文件；绝不在报告中回显任何密钥、Token、Cookie、环境变量块或用户对话正文。',
    '',
    '## 现场目录与基础信息',
    `- 快照 ID: ${input.snapshotId}`,
    `- 捕获时间 (UTC): ${input.capturedAt}`,
    `- Pact 版本与平台: v${input.appVersion} (${input.platform}/${input.arch})`,
    `- 活跃 Session ID: ${input.sessionId ?? '未选中 / 未知'}`,
    `- 问题归类: ${categoryLabel}`,
    `- 现场快照目录 (--add-dir): ${input.snapshotDir}`,
    `- 完整运行日志目录 (--add-dir，未截断): ${input.logsDir}`,
    `- 本地 Pact 仓库根目录 (当前工作目录): ${input.repoDir}`,
    `- session-state.json 已采集: ${input.sessionStateIncluded ? '是' : '否（采集超时或不可用，请重点从日志还原状态）'}`,
    ...(input.sessionStateDigest
      ? ['', '## 预提取现场摘要（完整结构见快照目录 session-state.json）', input.sessionStateDigest]
      : []),
    '',
    '## 现场截图文件（位于快照目录内）',
    screenshotsList,
    '',
    '## 用户现场备注',
    userNote,
    '',
    '## 调查工作流（按需深入，拒绝猜测）',
    '1. **首轮并行看现场**：直接并行 `read_file` 读取快照目录内的截图文件与 `session-state.json`（若存在），从视觉和元数据提取现象、时间锚点、`sessionId`、`runId`、`fanoutBatchId` 与异常状态。',
    '2. **按需检索完整日志（无截断限制）**：若涉及运行时、多 Agent 调度、稳定性或性能问题，到日志目录检索 `pact-*.jsonl`（先查 `capturedAt` 前后数分钟以及相关 `sessionId`/`runId`/`fanoutBatchId` 记录，证据不足再扩大到更早轮转日志）；若属于纯 UI / 前端交互问题且最新日志无相关异常，无需扫描无关历史日志，直接定位前端源码路径即可。',
    '3. **结合本地 Pact 源码做根因锚定**：优先用 `git grep` 在当前仓库（`cwd`）快速定位对应状态机、协调器、适配器或 UI 代码路径，给出精确的 `file:line` 依据，避免无关发散遍历，收敛后立即输出最终报告。',
    '4. **严谨区分事实与推断**：所有已由截图、日志或源码证实的条目按事实陈述；凡属推测的内容必须显式标注 `[推断]` 并说明缺失的验证证据。',
    '',
    '## 输出格式（请直接输出完整简体中文 Markdown 报告）',
    '请严格按以下 6 个章节输出，语言精炼、直奔根因：',
    '### 1. 一句话结论与归类',
    '### 2. 关键时间线（按时间排序，标明来源：截图 / 日志 / session-state）',
    '### 3. 根因分析与源码证据（给出精确 `file:line`，事实与 `[推断]` 严格区分）',
    '### 4. 多 Agent 与稳定性指标（梳理涉及的 Run、Delegation、Fan-out 并发/耗时/失败原因，若无关可简要说明）',
    '### 5. 最小根因修复建议（聚焦结构性根因修复，避免堆补丁与代码膨胀）',
    '### 6. 证据缺口与下一步观测探针（若当前日志/指标不足以 100% 实证，指出最值得补的最小结构化埋点）',
  ].join('\n')
}
