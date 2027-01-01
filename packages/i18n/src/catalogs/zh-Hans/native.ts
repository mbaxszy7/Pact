import type { LocaleCatalog } from '../../translator.js'
import type { NativeCatalog } from '../en/native.js'

export const zhHansNativeCatalog: LocaleCatalog<NativeCatalog> = {
  // Application Menu
  'native.menu.check_for_updates': '检查更新…',
  'native.menu.settings': '设置…',
  'native.menu.close_window': '关闭窗口',
  'native.menu.undo': '撤销',
  'native.menu.redo': '重做',
  'native.menu.diagnostics': '诊断',
  'native.menu.debug_logging_30m': '调试日志（30 分钟）',
  'native.menu.open_logs_folder': '打开日志文件夹',
  'native.menu.capture_snapshot': '记录现场快照…',
  'native.menu.open_snapshots_folder': '打开快照文件夹',

  // Tray / Dock / JumpList / Overlay
  'native.presence.group.attention': '需要关注',
  'native.presence.group.running': '运行中',
  'native.presence.group.recent': '最近会话',
  'native.presence.exiting': 'Pact 正在退出…',
  'native.presence.unavailable': '会话状态暂不可用',
  'native.presence.loading': '正在加载会话…',
  'native.presence.empty': '暂无最近打开的会话',
  'native.presence.view_all': '在 Pact 中查看全部…',
  'native.presence.show_app': '显示 {appName}',
  'native.presence.exit': '退出',
  'native.presence.state.starting': '启动中 · ',
  'native.presence.state.approval': '需要批准 · ',
  'native.presence.state.input': '需要输入 · ',
  'native.presence.state.recovery': '恢复中 · ',
  'native.presence.tooltip.exiting': '{appName}\n正在退出…',
  'native.presence.tooltip.summary': {
    other: '{appName}\n{running} 个运行中 · {attention} 个需要关注',
  },
  'native.presence.overlay.unread': {
    other: '{count} 条未读会话通知',
  },
  'native.presence.overlay.unread_overflow': '99+ 条未读会话通知',
  'native.presence.jumplist.open': '打开 {title}',

  // Privacy-strict background OS notifications (never include session/project titles)
  'native.notification.needs_input.body': '{agent} 需要你的输入',
  'native.notification.failure.body': '{agent} 未能完成任务',
  'native.notification.completed.body': '{agent} 已完成回复',

  // Native dialogs & file pickers
  'native.dialog.startup_failed.title': '{productName} 无法启动',
  'native.dialog.startup_failed.runtime': 'Pact 无法启动后台服务。请退出并检查数据文件夹后再试。',
  'native.dialog.startup_failed.database_in_use':
    '另一个 Pact 进程正在使用此数据。请先关闭该进程，再打开此副本。',
  'native.dialog.startup_failed.database_incompatible_newer':
    '当前版本的 Pact 无法打开现有数据。请尝试使用更新版本的 Pact 打开。',
  'native.dialog.startup_failed.database_incompatible': '当前版本的 Pact 无法打开现有数据。',
  'native.dialog.startup_failed.database_backup_failed':
    'Pact 在升级数据前无法创建备份。请检查可用磁盘空间和文件夹权限。',
  'native.dialog.startup_failed.database_migration_failed':
    'Pact 无法升级你的数据。你的原始数据和备份均已安全保留。',
  'native.dialog.startup_failed.database_storage_failed':
    'Pact 无法打开数据文件夹。请检查该文件夹是否存在且可访问。',
  'native.dialog.startup_failed.detail_partial_backup':
    '你的原始数据是安全的。未完成的备份文件已单独保留，不会覆盖原始数据。',
  'native.dialog.startup_failed.detail_backup':
    '你的数据和恢复备份均已安全保留。可打开数据文件夹查看。',
  'native.dialog.startup_failed.detail_safe':
    '你的数据是安全的。Pact 将退出，不会修改或清除现有数据。',
  'native.dialog.startup_failed.open_data_folder': '打开数据文件夹',
  'native.dialog.startup_failed.quit': '退出',
  'native.dialog.startup_retry.message': 'Pact 无法加载窗口设置。',
  'native.dialog.startup_retry.detail_running':
    '已保存的设置完好无损。点击「重试」等待后台服务就绪后再试。',
  'native.dialog.startup_retry.detail_stopped':
    '后台服务已停止，已保存的设置完好无损。请退出 Pact 后重新打开。',
  'native.dialog.retry': '重试',
  'native.dialog.exit_pact': '退出 Pact',
  'native.dialog.cancel': '取消',
  'native.dialog.ok': '好',
  'native.dialog.close': '关闭',
  'native.dialog.closing.title': 'Pact 正在关闭',
  'native.dialog.closing.message': 'Pact 正在等待后台任务退出。',
  'native.dialog.closing.detail': '清理仍在进行中，完成后将自动关闭。',
  'native.dialog.fallback_quit.title': '退出 Pact？',
  'native.dialog.fallback_quit.message': '退出 Pact 可能会中断正在进行的任务。',
  'native.dialog.fallback_quit.active_items': '进行中的任务：{count}',
  'native.dialog.fallback_quit.default_detail':
    'Pact 界面暂不可用。已保存的对话与文件仍保留在本机。',
  'native.dialog.terminal_cleanup.message': '无法完整记录后台终端的清理状态。',
  'native.dialog.terminal_cleanup.detail': 'Pact 退出后，部分终端进程可能仍需手动检查。',
  'native.dialog.add_project.title': '添加项目',
  'native.dialog.add_project.button': '添加项目',
  'native.dialog.choose_cli_executable': '选择 {agent} 可执行文件',
  'native.dialog.choose_cli.filter': '可执行文件',
  'native.dialog.choose_images': '添加图片',
  'native.dialog.choose_images.filter': '图片',
  'native.dialog.choose_skill_folder.title': '选择技能文件夹',
  'native.dialog.choose_skill_folder.button': '检查文件夹',
  'native.dialog.open_link_failed.title': '无法打开链接',
  'native.dialog.open_link_failed.body': '请尝试在浏览器中打开该链接。',

  // Placeholder defaults used in native menus when paired placeholder marker is set
  'native.placeholder.session': '新会话',
  'native.placeholder.side_chat': '新侧边对话',
}
