import type { LocaleCatalog } from '../../translator.js'
import type { FoundationCatalog } from '../en/foundation.js'

export const zhHansFoundationCatalog: LocaleCatalog<FoundationCatalog> = {
  // Language settings & switchers
  'settings.nav.default_session': '默认会话',
  'settings.nav.general': '通用',
  'settings.nav.appearance': '外观',
  'settings.nav.about_updates': '关于与更新',
  'settings.general.title': '通用',
  'settings.general.language.title': '语言',
  'settings.general.language.description': '选择 Pact 的界面显示语言。',
  'settings.general.language.follow_system': '跟随系统',
  'settings.general.language.follow_system_resolved': '当前为 {language}',
  'settings.general.language.reconcile_prompt':
    '无法确认已保存的语言设置。修改前请先检查已保存设置。',
  'settings.general.language.reconcile_action': '检查已保存语言',
  'settings.general.language.retry_action': '重试检查',

  // Canonical placeholder defaults
  'placeholder.session': '新会话',
  'placeholder.side_chat': '新侧边对话',
  'placeholder.terminal': '终端 {index}',

  // Locale controller / repository structured errors
  'locale.error.unavailable': '语言设置暂时不可用。',
  'locale.error.conflict': '语言设置已在别处更改（版本 {revision}），请重试。',
  'locale.error.uncertain': '无法确认语言更改结果，正在读取已保存的设置。',
  'locale.error.invalid': '语言更新参数无效。',

  // Canonical collaboration notices
  'collaboration.notice.plan_sync_failed':
    '最新方案尚未同步到 Pact。请先恢复已保存的原生来源再继续。',
  'collaboration.notice.effects_unavailable': '上一轮的后台变更未能完成保存。',
  'collaboration.notice.source_unavailable': '完整回复文本暂不可用。',
  'collaboration.notice.turn_unconfirmed': '无法确认本轮是否已完成。',
  'collaboration.notice.plan_sync_pending': '最新方案尚未完成同步到 Pact。',
  'collaboration.notice.plan_not_saved': 'Agent 已结束运行，但未保存方案。',
  'collaboration.notice.review_verdict_conflict': '本次审查返回了冲突的结论。',
  'collaboration.notice.review_incomplete': '本次审查未返回完整结果。',
  'collaboration.notice.reply_unconfirmed': '无法确认你的回复是否已生效。',
  'collaboration.notice.newer_message_cancelled': '较新的消息已取消。',
  'collaboration.notice.input_withdrawn': '有一条输入已撤回。继续协作前请先确认当前范围。',
  'collaboration.notice.later_message_withdrawn':
    '后续消息已撤回。请检查上一条回复；如果该输入仍需确认，请发送补充消息。',
  'collaboration.notice.paused_user_message': '自动协作已暂停，接下来将优先回复你的消息。',
  'collaboration.notice.paused': '协作已暂停，准备好后可继续。',
  'collaboration.notice.question_next': '接下来将优先回答你的问题。',
  'collaboration.notice.message_before_continue': '将在继续协作前优先回复你的消息。',
  'collaboration.notice.check_original_question': '继续前请先检查原始问题。',
  'collaboration.notice.question_incomplete': '该问题未完整完成。',
  'collaboration.notice.question_sources_incomplete': '该问题未能在原始来源下完整完成。',
  'collaboration.notice.delegation_role_changed':
    '委派开始前所选角色已变更。准备好后可继续制定方案。',
  'collaboration.notice.workspace_undone_after_review':
    '上次代码审查后工作区文件已被撤销更改。继续前请重新审查代码。',
  'collaboration.notice.workspace_restored_after_review':
    '上次代码审查后工作区文件已从检查点恢复。继续前请重新审查代码。',
  'collaboration.notice.workspace_undone_after_accepted_review':
    '上次通过代码审查后工作区文件已被撤销更改。在将这些变更视为已通过前，请重新审查代码。',
  'collaboration.notice.workspace_restored_after_accepted_review':
    '上次通过代码审查后工作区文件已从检查点恢复。在将这些变更视为已通过前，请重新审查代码。',
  'collaboration.notice.could_not_continue': '协作暂时无法继续。',

  // Canonical workspace archive messages
  'archive.blocked.too_many_active_tasks':
    '此会话及其侧边对话中共有超过 5 个活跃任务。请等待任务完成后再归档，本次未停止任何任务。',
  'archive.blocked.unsupported_active_work':
    '请等待活跃的 Agent 工作（恢复、分叉、重建上下文、后台任务或未确认结束状态）完成后再归档，本次未停止任何任务。',
  'archive.blocked.worktree_busy':
    '请等待当前 Worktree 的 Git 操作完成后再归档，本次未停止任何任务。',
  'archive.blocked.terminals_running': '归档此项目前请先关闭运行中的项目终端，本次未停止任何任务。',
  'archive.receipt.interrupted_on_close':
    'Pact 在此归档完成前已关闭，未自动继续。请检查剩余的原生工作状态。',
  'archive.receipt.remaining_work_ended': '剩余工作已结束。本次未执行归档，请重新确认后再归档。',
  'archive.receipt.nothing_archived': '未执行归档。',
  'archive.error.receipt_save_failed':
    '无法保存归档结果。请在重启 Pact 后检查此次操作，它不会自动重复执行。',
}
