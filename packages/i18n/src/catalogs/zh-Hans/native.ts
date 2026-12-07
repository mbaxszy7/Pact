import type { LocaleCatalog } from '../../translator.js'
import type { NativeCatalog } from '../en/native.js'

export const zhHansNativeCatalog: LocaleCatalog<NativeCatalog> = {
  // Application Menu
  'native.menu.check_for_updates': '检查更新…',
  'native.menu.edit': '编辑',
  'native.menu.undo': '撤销',
  'native.menu.redo': '重做',
  'native.menu.cut': '剪切',
  'native.menu.copy': '拷贝',
  'native.menu.paste': '粘贴',
  'native.menu.select_all': '全选',
  'native.menu.view': '视图',
  'native.menu.window': '窗口',
  'native.menu.diagnostics': '诊断',
  'native.menu.debug_logging_30m': '调试日志（30 分钟）',
  'native.menu.open_logs_folder': '打开日志文件夹',

  // Tray / Dock / JumpList / Overlay
  'native.presence.group.attention': '需要关注',
  'native.presence.group.running': '运行中',
  'native.presence.group.recent': '最近使用',
  'native.presence.open_app': '打开 {appName}',
  'native.presence.quit_app': '退出 {appName}',
  'native.presence.more_attention': {
    other: '还有 {count} 个会话需要关注…',
  },
  'native.presence.tooltip.attention': {
    other: '{appName} — {count} 个会话需要关注',
  },
  'native.presence.tooltip.running': {
    other: '{appName} — {count} 个会话正在运行',
  },
  'native.presence.overlay.attention': {
    other: '{count} 个会话需要关注',
  },

  // Privacy-strict background OS notifications (never include session/project titles)
  'native.notification.needs_input.title': '{appName}',
  'native.notification.needs_input.body': '有 Agent 正在等待你的输入。',
  'native.notification.needs_input.body_agent': '{agent} 正在等待你的输入。',
  'native.notification.failure.title': '{appName}',
  'native.notification.failure.body': '有 Agent 任务需要关注。',
  'native.notification.failure.body_agent': '{agent} 需要你的关注。',
  'native.notification.completed.title': '{appName}',
  'native.notification.completed.body': '有 Agent 已完成回复。',
  'native.notification.completed.body_agent': '{agent} 已完成回复。',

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
  'native.dialog.terminal_cleanup.message': '无法完整记录后台终端的清理状态。',
  'native.dialog.terminal_cleanup.detail': 'Pact 退出后，部分终端进程可能仍需手动检查。',
  'native.dialog.close': '关闭',
  'native.dialog.choose_project_folder': '选择项目文件夹',
  'native.dialog.choose_cli_executable': '选择 {agent} CLI 可执行文件',
  'native.dialog.choose_images': '附加图片',

  // Placeholder defaults used in native menus when paired placeholder marker is set
  'native.placeholder.session': '新会话',
  'native.placeholder.side_chat': '新侧边对话',
}
