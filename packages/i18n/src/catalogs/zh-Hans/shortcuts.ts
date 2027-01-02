import type { LocaleCatalog } from '../../translator.js'
import type { ShortcutsCatalog } from '../en/shortcuts.js'

export const zhHansShortcutsCatalog: LocaleCatalog<ShortcutsCatalog> = {
  'shortcuts.title': '快捷键',
  'shortcuts.subtitle': '点击任意快捷键即可录制新组合键，修改后自动保存并立即生效。',
  'shortcuts.loading': '正在加载快捷键设置…',
  'shortcuts.load_error': '无法加载快捷键设置。',
  'shortcuts.save_error': '无法保存快捷键更改，请重试。',
  'shortcuts.save_conflict_reloaded': '其他窗口已更新快捷键设置，已自动同步最新配置。',
  'shortcuts.save_newer_version': '当前快捷键配置由更新版本的 Pact 保存，无法覆盖。',
  'shortcuts.restore_defaults': '恢复默认',
  'shortcuts.web_notice':
    '浏览器标签页会保留部分系统快捷键（如 {examples}）。若被浏览器拦截，建议改绑为含 Alt 或 Shift 的组合键。',

  // Terminal policy bar
  'shortcuts.terminal_policy.label': '终端焦点快捷键策略',
  'shortcuts.terminal_policy.description': '选择光标位于终端内时优先响应 Pact 快捷键还是终端输入。',
  'shortcuts.terminal_policy.pact_first': 'Pact 优先',
  'shortcuts.terminal_policy.terminal_first': '终端优先',

  // Search & filter
  'shortcuts.search.placeholder': '搜索功能或按键…',
  'shortcuts.search.aria': '筛选快捷键',
  'shortcuts.search.clear_aria': '清空快捷键筛选',
  'shortcuts.filter.modified': '已修改',
  'shortcuts.filter.modified_count': '已修改 ({count})',
  'shortcuts.empty.no_matches': '没有匹配“{query}”的快捷键。',
  'shortcuts.empty.no_modified': '当前所有快捷键均为默认配置。',

  // Row & recorder interactions
  'shortcuts.row.unassigned': '未绑定',
  'shortcuts.row.modified_aria': '已自定义快捷键',
  'shortcuts.row.record_aria': '修改「{action}」快捷键（当前为 {shortcut}）',
  'shortcuts.row.record_unassigned_aria': '为「{action}」绑定快捷键',
  'shortcuts.row.recording_prompt': '请按下按键…',
  'shortcuts.row.recording_range_prompt': '请按下修饰键 + 1–9…',
  'shortcuts.row.recording_hint': '⌫ 清除 · Esc',
  'shortcuts.row.reset_aria': '将「{action}」重置为默认值（{shortcut}）',
  'shortcuts.row.reset_unassigned_aria': '将「{action}」重置为未绑定',
  'shortcuts.row.reset_tooltip': '恢复默认',
  'shortcuts.row.web_reserved_hint': '可能被浏览器拦截',

  // Rejections & conflict resolution
  'shortcuts.reject.modifier_only': '请同时按下非修饰键。',
  'shortcuts.reject.reserved_system': '{shortcut} 为系统保留快捷键。',
  'shortcuts.reject.reserved_telemetry': '{shortcut} 已被「本地诊断快照」占用。',
  'shortcuts.reject.range_requires_modifier': '请按住 Cmd、Ctrl 或 Alt 并按数字键 1–9。',
  'shortcuts.reject.invalid': '不支持绑定该按键组合。',
  'shortcuts.conflict.message': '{shortcut} 已绑定到「{existing}」。',
  'shortcuts.conflict.replace': '替换绑定',
  'shortcuts.conflict.cancel': '取消',

  // Categories
  'shortcuts.category.workspace': '工作区',
  'shortcuts.category.sessions': '会话',
  'shortcuts.category.composer': '对话与输入框',
  'shortcuts.category.panels': '面板与编辑器',
  'shortcuts.category.terminal': '终端与脚本',
  'shortcuts.category.diff': '变更对比、预览与 Code Lens',
  'shortcuts.category.appearance': '外观',

  // Actions — Workspace
  'shortcuts.action.search_toggle': '搜索工作区',
  'shortcuts.action.app_open_settings': '打开设置',
  'shortcuts.action.app_open_shortcuts': '打开快捷键设置',
  'shortcuts.action.navigation_toggle_sidebar': '切换左侧导航栏',
  'shortcuts.action.inspector_toggle': '切换右侧上下文面板',
  'shortcuts.action.inspector_toggle_expand': '展开或还原上下文面板',
  'shortcuts.action.workspace_focus_next': '切换下一个工作区焦点区域',

  // Actions — Sessions
  'shortcuts.action.session_new': '新建会话',
  'shortcuts.action.session_new_with_options': '新建会话（更多选项）…',
  'shortcuts.action.session_previous': '上一个会话',
  'shortcuts.action.session_next': '下一个会话',
  'shortcuts.action.session_select_by_index': '切换至第 1–9 个会话',
  'shortcuts.action.session_toggle_pin': '置顶或取消置顶会话',
  'shortcuts.action.session_rename': '重命名会话',
  'shortcuts.action.session_archive': '归档会话',

  // Actions — Chat & Composer
  'shortcuts.action.composer_focus': '聚焦消息输入框',
  'shortcuts.action.conversation_add_comment': '为所选消息添加评论',
  'shortcuts.action.composer_stop_run': '停止当前运行',
  'shortcuts.action.composer_steer_queued': '用排队消息立即引导当前运行',
  'shortcuts.action.composer_edit_queued': '取回上一条排队消息重新编辑',
  'shortcuts.action.composer_open_model_roster': '打开模型与角色菜单',
  'shortcuts.action.composer_open_permissions': '打开权限模式菜单',
  'shortcuts.action.composer_open_workspace_menu': '打开工作区与 Worktree 菜单',
  'shortcuts.action.conversation_jump_to_latest': '跳至最新消息',

  // Actions — Panels & Editor
  'shortcuts.action.inspector_plan': '切换计划（Plan）面板',
  'shortcuts.action.inspector_changes': '切换变更（Changes）面板',
  'shortcuts.action.inspector_file': '切换文件预览面板',
  'shortcuts.action.inspector_side_chats': '切换侧边对话面板',
  'shortcuts.action.side_chat_new': '新建侧边对话',
  'shortcuts.action.inspector_session_settings': '切换会话设置面板',
  'shortcuts.action.code_lens_toggle': '打开或关闭 Code Lens',
  'shortcuts.action.editor_open_preferred': '在外部编辑器中打开',

  // Actions — Terminal & Scripts
  'shortcuts.action.terminal_toggle': '切换底部终端面板',
  'shortcuts.action.terminal_new': '新建终端标签页',
  'shortcuts.action.terminal_close': '关闭当前终端标签页',
  'shortcuts.action.terminal_previous_tab': '上一个终端标签页',
  'shortcuts.action.terminal_next_tab': '下一个终端标签页',
  'shortcuts.action.terminal_toggle_maximize': '最大化或还原终端面板',
  'shortcuts.action.terminal_clear': '清空终端屏幕',
  'shortcuts.action.terminal_open_scripts_menu': '打开项目快捷脚本菜单',
  'shortcuts.action.terminal_run_primary_script': '运行主项目脚本',

  // Actions — Diff, Preview & Code Lens
  'shortcuts.action.preview_close_tab': '关闭当前预览或 Code Lens 标签页',
  'shortcuts.action.preview_toggle_html_expand': '展开或还原 HTML 预览',
  'shortcuts.action.diff_previous_file': '上一个变更文件',
  'shortcuts.action.diff_next_file': '下一个变更文件',
  'shortcuts.action.diff_previous_hunk': '上一处差异块',
  'shortcuts.action.diff_next_hunk': '下一处差异块',
  'shortcuts.action.diff_add_comment': '为所选代码添加评论',
  'shortcuts.action.code_lens_quick_open': '在 Code Lens 中快速打开文件',
  'shortcuts.action.code_lens_go_to_symbol': '跳转至文件内符号',
  'shortcuts.action.code_lens_go_to_workspace_symbol': '跳转至工作区符号',
  'shortcuts.action.code_lens_go_to_line': '跳转至指定行',
  'shortcuts.action.code_lens_search_in_project': '在项目中搜索（Code Lens）',
  'shortcuts.action.code_lens_navigate_back': '在 Code Lens 中后退',
  'shortcuts.action.code_lens_navigate_forward': '在 Code Lens 中前进',

  // Actions — Appearance
  'shortcuts.action.appearance_increase_text_size': '增大界面字号',
  'shortcuts.action.appearance_decrease_text_size': '减小界面字号',
  'shortcuts.action.appearance_reset_text_size': '重置界面字号',
}
