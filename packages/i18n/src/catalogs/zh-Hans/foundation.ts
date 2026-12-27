import type { LocaleCatalog } from '../../translator.js'
import type { FoundationCatalog } from '../en/foundation.js'

export const zhHansFoundationCatalog: LocaleCatalog<FoundationCatalog> = {
  // Canonical placeholder defaults
  'placeholder.session': '新会话',
  'placeholder.side_chat': '新侧边对话',
  'placeholder.terminal': '终端 {index}',

  // Common actions
  'common.cancel': '取消',
  'common.close': '关闭',
  'common.retry': '重试',
  'common.save': '保存',
  'common.saving': '保存中…',
  'common.saved': '已保存',
  'common.not_saved': '未保存',
  'common.delete': '删除',
  'common.edit': '编辑',
  'common.undo': '撤销',
  'common.previous': '上一页',
  'common.next': '下一页',
  'common.reset': '重置',
  'common.resetting': '重置中…',
  'common.checking': '检查中…',
  'common.default': '默认',
  'common.recommended': '推荐',

  // Canonical collaboration notices
  'collaboration.notice.plan_sync_failed': '最新方案尚未同步到 Pact。请先恢复原生来源后再继续。',
  'collaboration.notice.effects_unavailable': '上一轮的后台变更未能完成保存。',
  'collaboration.notice.source_unavailable': '完整回复文本暂不可用。',
  'collaboration.notice.turn_unconfirmed': '无法确认上一轮回复是否已完成。',
  'collaboration.notice.plan_sync_pending': '最新方案尚未完成同步到 Pact。',
  'collaboration.notice.plan_not_saved': 'Agent 已结束运行，但未保存方案。',
  'collaboration.notice.review_verdict_conflict': '审查返回了相互冲突的结论。',
  'collaboration.notice.review_incomplete': '审查未返回完整结果。',
  'collaboration.notice.reply_unconfirmed': '无法确认你的回复是否已送达。',
  'collaboration.notice.newer_message_cancelled': '较新的一条消息已取消。',
  'collaboration.notice.input_withdrawn': '有一条输入已撤回。请先确认当前范围后再继续协作。',
  'collaboration.notice.later_message_withdrawn':
    '后续的一条消息已撤回。请核对上一条回复，如有需要请继续补充说明。',
  'collaboration.notice.paused_user_message': '自动协作已暂停，接下来将优先回复你的消息。',
  'collaboration.notice.paused': '协作已暂停，准备好后可随时继续。',
  'collaboration.notice.question_next': '接下来将优先回答你的问题。',
  'collaboration.notice.message_before_continue': '将在继续协作前先回复你的消息。',
  'collaboration.notice.check_original_question': '继续前请先核对原始问题。',
  'collaboration.notice.question_incomplete': '该问题未能完成回答。',
  'collaboration.notice.question_sources_incomplete': '该问题未能在原始上下文下完成回答。',
  'collaboration.notice.delegation_role_changed': '委派开始前所选角色已变更，请确认后继续规划。',
  'collaboration.notice.workspace_undone_after_review':
    '上次代码审查后工作区文件已被撤销，请重新审查代码后再继续。',
  'collaboration.notice.workspace_restored_after_review':
    '上次代码审查后工作区文件已被恢复，请重新审查代码后再继续。',
  'collaboration.notice.workspace_undone_after_accepted_review':
    '上次审查通过后工作区文件已被撤销，请重新审查代码后再视为已通过。',
  'collaboration.notice.workspace_restored_after_accepted_review':
    '上次审查通过后工作区文件已被恢复，请重新审查代码后再视为已通过。',
  'collaboration.notice.could_not_continue': '协作无法继续。',
  'collaboration.notice.background_work_unconfirmed':
    '先前的后台任务状态未能确认，已暂缓自动推进协作。确认后可继续。',

  // Canonical workspace archive messages
  'archive.blocked.too_many_active_tasks':
    '此会话及侧边对话中正在运行的任务超过 5 个。请等待任务完成后再归档，当前未停止任何任务。',
  'archive.blocked.unsupported_active_work':
    '请等待正在进行的 Agent 操作（恢复、分叉、重建、后台任务或未确认结束的任务）完成后再归档，当前未停止任何任务。',
  'archive.blocked.worktree_busy':
    '请等待当前 Worktree 的 Git 操作完成后再归档，当前未停止任何任务。',
  'archive.blocked.terminals_running': '归档此项目前请先关闭运行中的项目终端，当前未停止任何任务。',
  'archive.receipt.interrupted_on_close':
    'Pact 在此归档完成前已关闭，未自动继续。请检查剩余的后台任务状态。',
  'archive.receipt.remaining_work_ended': '剩余任务已结束。尚未归档，请重新查看并确认归档。',
  'archive.receipt.nothing_archived': '未归档任何内容。',
  'archive.error.receipt_save_failed':
    '归档结果未能保存。重启 Pact 后请检查此操作状态，系统不会自动重复执行。',

  // Local diagnostic snapshot capture (active only when local-telemetry.json is configured)
  'local_telemetry.title': '记录现场快照',
  'local_telemetry.subtitle': '将当前窗口截图与本机运行上下文保存到你的电脑。',
  'local_telemetry.screenshots_label': '现场截图',
  'local_telemetry.screenshots_hint': '已自动抓取当前窗口 · 可直接粘贴或补充最多 {max} 张图',
  'local_telemetry.auto_window_badge': '当前窗口',
  'local_telemetry.add_screenshot': '添加图片',
  'local_telemetry.remove_screenshot': '移除图片',
  'local_telemetry.screenshot_limit_reached': '最多可额外补充 {max} 张截图。',
  'local_telemetry.screenshot_invalid': '仅支持 10 MB 以内的 PNG、JPEG 或 WebP 图片。',
  'local_telemetry.category_label': '归类标签（可选）',
  'local_telemetry.category.multi_agent': '多 Agent 调度',
  'local_telemetry.category.stability': '稳定性 / 卡死',
  'local_telemetry.category.ui_ux': 'UI / 交互',
  'local_telemetry.category.performance': '性能 / 卡顿',
  'local_telemetry.note_label': '发生了什么？（可选）',
  'local_telemetry.note_placeholder': '补充异常现象或复现步骤…',
  'local_telemetry.privacy_summary':
    '仅存本机 · 按需关联完整运行日志 · 结构化元数据不含正文与凭证（截图若含敏感画面可点 × 移除）',
  'local_telemetry.save_only': '仅保存快照',
  'local_telemetry.save_and_analyze': '保存并用 {agent} 分析',
  'local_telemetry.saving': '正在保存快照…',
  'local_telemetry.toast.saved': '现场快照已保存（共 {count} 张截图）。',
  'local_telemetry.toast.analyzing': '快照已保存，{agent} 正在后台结合仓库与日志分析…',
  'local_telemetry.toast.analyzing_hint':
    '关闭此提示不会中断分析；可随时在「设置 → 本地诊断快照」查看进度，完成后会自动提醒。',
  'local_telemetry.toast.queued':
    '快照已保存，已加入 {agent} 后台分析队列，前一项完成后将自动开始分析…',
  'local_telemetry.toast.close_keep_background': '关闭，保持后台分析',
  'local_telemetry.toast.analysis_busy': '快照已保存，当前已有另一项后台分析在运行。',
  'local_telemetry.toast.analysis_done': '{agent} 分析报告已生成（耗时 {seconds} 秒）。',
  'local_telemetry.toast.analysis_failed': '快照已保存，但后台分析未能完成。',
  'local_telemetry.toast.analysis_timeout': '快照已保存，但后台分析超时。',
  'local_telemetry.toast.open_folder': '打开目录',
  'local_telemetry.toast.open_report': '打开分析报告',
  'local_telemetry.error.save_failed': '无法保存现场快照。',
  'local_telemetry.error.expired': '本次抓取已过期，请重新触发抓取后再保存。',
  'local_telemetry.error.quota_exceeded':
    '本次快照大小超出本机配额上限（maxTotalMb），请删减附图或调大配置上限。',
  'local_telemetry.analysis_error.repo_unavailable': '配置的分析代码仓库目录不可用或路径不安全。',
  'local_telemetry.analysis_error.cli_disabled': '{agent} CLI 当前在设置中已禁用。',
  'local_telemetry.analysis_error.cli_not_ready':
    '{agent} CLI 当前尚未就绪，请在设置中确认状态后重试。',
  'local_telemetry.analysis_error.cli_unavailable': '{agent} CLI 就绪检查服务暂不可用。',
  'local_telemetry.analysis_error.storage_budget_exceeded':
    '写入分析报告将超出 maxTotalMb 存储配额，已为你保留基础现场快照。',
  'local_telemetry.analysis_error.output_too_large': '{agent} 输出超过 512 KiB 报告大小上限。',
  'local_telemetry.analysis_error.invalid_output': '{agent} CLI 返回了无法识别或残缺的响应。',
  'local_telemetry.analysis_error.spawn_failed': '无法启动 {agent} CLI。',
  'local_telemetry.analysis_error.cli_execution_failed': '{agent} CLI 执行出错退出。',
  'local_telemetry.analysis_error.queue_full':
    '后台分析排队已满（最多 8 项），已保留基础现场快照。',
  'local_telemetry.analysis_error.write_failed': '无法将分析文件写入磁盘。',
  'local_telemetry.analysis_error.cancelled': '后台分析在完成前已取消。',
  'local_telemetry.analysis_error.timeout': '后台分析长时间无新输出已超时。',
  'local_telemetry.settings.title': '本地诊断快照',
  'local_telemetry.settings.diagnostics_unavailable_title': '本地诊断日志暂不可用',
  'local_telemetry.settings.subtitle':
    '现场截图与诊断报告仅保存在本机。后台分析在活跃输出期间持续运行直至完成，不受固定短超时截断。',
  'local_telemetry.settings.capture_button': '记录现场快照',
  'local_telemetry.settings.open_folder_button': '打开快照文件夹',
  'local_telemetry.settings.section_tasks': '后台分析与近期快照',
  'local_telemetry.settings.empty': '暂无现场快照记录。',
  'local_telemetry.settings.status.running': '正在分析…',
  'local_telemetry.settings.status.queued': '排队等待分析',
  'local_telemetry.settings.status.completed': '报告已生成',
  'local_telemetry.settings.status.saved': '已保存快照',
  'local_telemetry.settings.status.failed': '分析未完成',
  'local_telemetry.settings.status.timeout': '长时间无响应超时',
  'local_telemetry.settings.meta_running': '模型 {model} · 已运行 {seconds} 秒',
  'local_telemetry.settings.meta_running_unknown_model': '已运行 {seconds} 秒',
  'local_telemetry.settings.meta_queued': '等待前一项分析完成后自动接续 · 模型 {model}',
  'local_telemetry.settings.meta_queued_unknown_model': '等待前一项分析完成后自动接续',
  'local_telemetry.settings.meta_completed': '耗时 {seconds} 秒完成',
  'local_telemetry.settings.meta_completed_ready': '分析报告已就绪',
  'local_telemetry.settings.meta_saved': '仅现场快照（未运行后台分析）',
}
