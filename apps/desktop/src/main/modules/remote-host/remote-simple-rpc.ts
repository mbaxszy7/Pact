import type { RemoteAllowedRpcMethod, RpcResult } from '@pact/contracts'

import {
  commentDraftRemoveInputSchema,
  conversationQueueActionInputSchema,
  conversationQueueEnabledInputSchema,
  conversationQueueReturnInputSchema,
  conversationReturnedInputActionSchema,
  conversationStopInputSchema,
  createSessionGroupInputSchema,
  createSideChatInputSchema,
  discardEmptySideChatInputSchema,
  dissolveSessionGroupInputSchema,
  listSideChatsInputSchema,
  locateSessionNavigationInputSchema,
  moveSessionGroupInputSchema,
  nativeInputReadSchema,
  nativeInputRespondSchema,
  nativePermissionRespondInputSchema,
  nativeSessionResolveInputSchema,
  projectArchiveInputSchema,
  projectContextInputSchema,
  projectNameChangeSchema,
  providerUsageReadInputSchema,
  providerUsageUtilityCancelInputSchema,
  providerUsageUtilityRefreshInputSchema,
  readSideChatReceiptInputSchema,
  resolveLeadHandoffProposalInputSchema,
  revokeDelegationPolicyInputSchema,
  roleDelegationRespondInputSchema,
  sessionArchiveInputSchema,
  sessionCatalogPageInputSchema,
  sessionChangeStepsListInputSchema,
  sessionCreationStateInputSchema,
  sessionForkInputSchema,
  sessionGroupDetailInputSchema,
  sessionGroupPageInputSchema,
  sessionLeadModelSaveInputSchema,
  sessionMarkReadInputSchema,
  sessionMembershipInputSchema,
  sessionPageInputSchema,
  sessionPermissionSaveInputSchema,
  sessionPinInputSchema,
  sessionRenameInputSchema,
  sessionSidebarHiddenInputSchema,
  sessionSpeedSaveInputSchema,
  setSessionGroupInputSchema,
  updateSessionGroupInputSchema,
  workspaceArchiveOperationInputSchema,
  workspaceArchivePrepareInputSchema,
  workspaceChangesReadInputSchema,
} from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

type RpcHandler = (
  client: UtilityProcessClient,
  input: unknown,
) => Promise<RpcResult<unknown>> | RpcResult<never>

function rule<T>(
  schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } },
  message: string,
  invoke: (client: UtilityProcessClient, input: T) => Promise<RpcResult<unknown>>,
): RpcHandler {
  return (client, input) => {
    const parsed = schema.safeParse(input)
    return parsed.success
      ? invoke(client, parsed.data)
      : { ok: false, error: { code: 'VALIDATION', message } }
  }
}

// Only audited, single-input calls with no additional policy or result projection.
const routes: Readonly<Partial<Record<string, RpcHandler>>> = {
  'project-context.read.request': rule(
    projectContextInputSchema,
    'Invalid project context input.',
    (client, input) => client.readProjectContext(input),
  ),
  'project-catalog.rename.request': rule(
    projectNameChangeSchema,
    'Invalid project rename input.',
    (client, input) => client.renameProject(input),
  ),
  'project-catalog.archive.request': rule(
    projectArchiveInputSchema,
    'Invalid project archive input.',
    (client, input) => client.archiveProject(input),
  ),
  'project-catalog.restore.request': rule(
    projectArchiveInputSchema,
    'Invalid project restore input.',
    (client, input) => client.restoreProject(input),
  ),
  'workspace-archive.prepare.request': rule(
    workspaceArchivePrepareInputSchema,
    'Invalid workspace archive prepare input.',
    (client, input) => client.prepareWorkspaceArchive(input),
  ),
  'workspace-archive.read.request': rule(
    workspaceArchiveOperationInputSchema,
    'Invalid workspace archive read input.',
    (client, input) => client.readWorkspaceArchive(input),
  ),
  'workspace-archive.cancel.request': rule(
    workspaceArchiveOperationInputSchema,
    'Invalid workspace archive cancel input.',
    (client, input) => client.cancelWorkspaceArchive(input),
  ),
  'native-session.resolve.request': rule(
    nativeSessionResolveInputSchema,
    'Invalid native session resolve input.',
    (client, input) => client.resolveNativeSession(input),
  ),
  'session-catalog.get.request': rule(
    sessionCatalogPageInputSchema,
    'Invalid session catalog input.',
    (client, input) => client.getSessionCatalog(input),
  ),
  'session-page.get.request': rule(
    sessionPageInputSchema,
    'Invalid session page input.',
    (client, input) => client.getSessionPage(input),
  ),
  'session-groups.get.request': rule(
    sessionGroupPageInputSchema,
    'Invalid session groups input.',
    (client, input) => client.getSessionGroups(input),
  ),
  'session-group.get.request': rule(
    sessionGroupDetailInputSchema,
    'Invalid session group input.',
    (client, input) => client.getSessionGroup(input),
  ),
  'session-membership.get.request': rule(
    sessionMembershipInputSchema,
    'Invalid session membership input.',
    (client, input) => client.getSessionMembership(input),
  ),
  'session-navigation.locate.request': rule(
    locateSessionNavigationInputSchema,
    'Invalid locate session input.',
    (client, input) => client.locateSessionNavigation(input),
  ),
  'session-creation.state.request': rule(
    sessionCreationStateInputSchema,
    'Invalid session creation state input.',
    (client, input) => client.getSessionCreationState(input),
  ),
  'session-group.create.request': rule(
    createSessionGroupInputSchema,
    'Invalid create session group input.',
    (client, input) => client.createSessionGroup(input),
  ),
  'session-group.update.request': rule(
    updateSessionGroupInputSchema,
    'Invalid update session group input.',
    (client, input) => client.updateSessionGroup(input),
  ),
  'session-group.move.request': rule(
    moveSessionGroupInputSchema,
    'Invalid move session group input.',
    (client, input) => client.moveSessionGroup(input),
  ),
  'session-group.dissolve.request': rule(
    dissolveSessionGroupInputSchema,
    'Invalid dissolve session group input.',
    (client, input) => client.dissolveSessionGroup(input),
  ),
  'session-group.set.request': rule(
    setSessionGroupInputSchema,
    'Invalid set session group input.',
    (client, input) => client.setSessionGroup(input),
  ),
  'session.rename.request': rule(
    sessionRenameInputSchema,
    'Invalid rename session input.',
    (client, input) => client.renameSession(input),
  ),
  'session.mark-read.request': rule(
    sessionMarkReadInputSchema,
    'Invalid mark read input.',
    (client, input) => client.markSessionRead(input),
  ),
  'session.archive.request': rule(
    sessionArchiveInputSchema,
    'Invalid archive session input.',
    (client, input) => client.archiveSession(input),
  ),
  'session-sidebar-hidden.set.request': rule(
    sessionSidebarHiddenInputSchema,
    'Invalid sidebar hidden input.',
    (client, input) => client.setSessionSidebarHidden(input),
  ),
  'session-pin.set.request': rule(
    sessionPinInputSchema,
    'Invalid session pin input.',
    (client, input) => client.setSessionPinned(input),
  ),
  'session-permission.save.request': rule(
    sessionPermissionSaveInputSchema,
    'Invalid save session permission input.',
    (client, input) => client.saveSessionPermission(input),
  ),
  'session-speed.save.request': rule(
    sessionSpeedSaveInputSchema,
    'Invalid save session speed input.',
    (client, input) => client.saveSessionSpeed(input),
  ),
  'session-lead-model.save.request': rule(
    sessionLeadModelSaveInputSchema,
    'Invalid save session Lead model input.',
    (client, input) => client.saveSessionLeadModel(input),
  ),
  'session.fork.request': rule(
    sessionForkInputSchema,
    'Invalid fork session input.',
    (client, input) => client.forkSession(input),
  ),
  'conversation.stop.request': rule(
    conversationStopInputSchema,
    'Invalid conversation stop input.',
    (client, input) => client.stopConversation(input),
  ),
  'conversation.returned-input.request': rule(
    conversationReturnedInputActionSchema,
    'Invalid returned input action.',
    (client, input) => client.resolveReturnedInput(input),
  ),
  'conversation.queue.steer.request': rule(
    conversationQueueActionInputSchema,
    'Invalid queue steer input.',
    (client, input) => client.steerQueuedConversationMessage(input),
  ),
  'conversation.queue.return.request': rule(
    conversationQueueReturnInputSchema,
    'Invalid queue return input.',
    (client, input) => client.returnQueuedConversationMessage(input),
  ),
  'conversation.queue.remove.request': rule(
    conversationQueueActionInputSchema,
    'Invalid queue remove input.',
    (client, input) => client.removeQueuedConversationMessage(input),
  ),
  'conversation.queue.resume.request': rule(
    conversationQueueActionInputSchema,
    'Invalid queue resume input.',
    (client, input) => client.resumeConversationQueue(input),
  ),
  'conversation.queue.enabled.request': rule(
    conversationQueueEnabledInputSchema,
    'Invalid queue enabled input.',
    (client, input) => client.setConversationQueueEnabled(input),
  ),
  'conversation.resolve-lead-handoff.request': rule(
    resolveLeadHandoffProposalInputSchema,
    'Invalid lead handoff input.',
    (client, input) => client.resolveLeadHandoffProposal(input),
  ),
  'delegation.respond.request': rule(
    roleDelegationRespondInputSchema,
    'Invalid delegation respond input.',
    (client, input) => client.respondRoleDelegation(input),
  ),
  'delegation.policy.revoke.request': rule(
    revokeDelegationPolicyInputSchema,
    'Invalid delegation revoke input.',
    (client, input) => client.revokeDelegationPolicy(input),
  ),
  'native-permission.respond.request': rule(
    nativePermissionRespondInputSchema,
    'Invalid native permission input.',
    (client, input) => client.respondNativePermission(input),
  ),
  'native-input.read.request': rule(
    nativeInputReadSchema,
    'Invalid native input read.',
    (client, input) => client.readNativeInput(input),
  ),
  'native-input.respond.request': rule(
    nativeInputRespondSchema,
    'Invalid native input respond.',
    (client, input) => client.respondNativeInput(input),
  ),
  'native-input.opened.request': rule(
    nativeInputReadSchema,
    'Invalid native input opened.',
    (client, input) => client.confirmNativeInputURL(input),
  ),
  'comment-draft.remove.request': rule(
    commentDraftRemoveInputSchema,
    'Invalid comment draft remove.',
    (client, input) => client.removeCommentDraft(input),
  ),
  'side-chat.create.request': rule(
    createSideChatInputSchema,
    'Invalid side chat create input.',
    (client, input) => client.createSideChat(input),
  ),
  'side-chat.create-receipt.request': rule(
    readSideChatReceiptInputSchema,
    'Invalid side chat receipt input.',
    (client, input) => client.readCreateSideChatReceipt(input),
  ),
  'side-chat.list.request': rule(
    listSideChatsInputSchema,
    'Invalid side chat list input.',
    (client, input) => client.listSideChats(input),
  ),
  'side-chat.discard-empty.request': rule(
    discardEmptySideChatInputSchema,
    'Invalid side chat discard input.',
    (client, input) => client.discardEmptySideChat(input),
  ),
  'side-chat.sync-main-receipt.request': rule(
    readSideChatReceiptInputSchema,
    'Invalid side chat sync receipt input.',
    (client, input) => client.readSyncSideChatReceipt(input),
  ),
  'workspace-changes.read.request': rule(
    workspaceChangesReadInputSchema,
    'Invalid workspace changes read input.',
    (client, input) => client.readWorkspaceChanges(input),
  ),
  'session-change-steps.list.request': rule(
    sessionChangeStepsListInputSchema,
    'Invalid change steps request.',
    (client, input) => client.listSessionChangeSteps(input),
  ),
  'provider-usage.get.request': rule(
    providerUsageReadInputSchema,
    'Invalid provider usage input.',
    (client, input) => client.getProviderUsage(input),
  ),
  'provider-usage.refresh.request': rule(
    providerUsageUtilityRefreshInputSchema,
    'Invalid provider usage refresh input.',
    (client, input) => client.refreshProviderUsage(input),
  ),
  'provider-usage.cancel.request': rule(
    providerUsageUtilityCancelInputSchema,
    'Invalid provider usage cancel input.',
    (client, input) => client.cancelProviderUsage(input),
  ),
} satisfies Partial<Record<RemoteAllowedRpcMethod, RpcHandler>>

export function dispatchSimpleRemoteRpc(
  client: UtilityProcessClient,
  method: string,
  input: unknown,
) {
  if (!Object.hasOwn(routes, method)) return undefined
  return routes[method]?.(client, input)
}
