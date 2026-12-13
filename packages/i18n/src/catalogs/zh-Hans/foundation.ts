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
}
