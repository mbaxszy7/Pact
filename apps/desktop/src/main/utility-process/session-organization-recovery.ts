import type { UtilityProcess } from 'electron'

import type {
  RpcResult,
  SessionCatalogChange,
  SessionCreateInput,
  SessionCreationState,
  SessionCreationStateInput,
  SessionGroupDetail,
  SessionGroupDetailInput,
  SessionGroupMutation,
  SessionMembership,
  SessionMembershipInput,
  UtilityResponse,
} from '@pact/contracts'

import type { UtilityRequestPayload, UtilityTransportResult } from './transport-core'

export interface NavigationReadState {
  readonly child: UtilityProcess
  readonly id: string
  readonly type: UtilityResponse['type']
  readonly barrierIds: string[]
}

export function isNavigationReadRequest(type: UtilityRequestPayload['type']): boolean {
  return (
    type === 'session-page.get.request' ||
    type === 'session-groups.get.request' ||
    type === 'session-navigation.locate.request'
  )
}

/**
 * Enforces single-flight navigation reads (`session-page`, `session-groups`, `session-navigation`)
 * on a Utility child port. If an earlier read timed out without a reply, probes the same ordered
 * message port with a synchronous `runtime.health.request` barrier (at most 2 barrier probes) to
 * confirm settlement before dispatching the next navigation read.
 */
export class NavigationReadBarrier {
  private active: NavigationReadState | undefined

  get current(): NavigationReadState | undefined {
    return this.active
  }

  clearForChild(child: UtilityProcess): void {
    if (this.active?.child === child) this.active = undefined
  }

  registerNavigationRead(child: UtilityProcess, id: string, type: UtilityResponse['type']): void {
    this.active = { child, id, type, barrierIds: [] }
  }

  rollbackNavigationRead(id: string): void {
    if (this.active?.id === id) this.active = undefined
  }

  registerBarrierProbe(prior: NavigationReadState, id: string): void {
    prior.barrierIds.push(id)
  }

  rollbackBarrierProbe(prior: NavigationReadState, id: string): void {
    if (prior.barrierIds.at(-1) === id) prior.barrierIds.pop()
  }

  observeResponse(
    source: UtilityProcess,
    requestId: string,
    responseType: UtilityResponse['type'],
  ): void {
    const active = this.active
    if (
      active?.child === source &&
      ((active.id === requestId && active.type === responseType) ||
        (active.barrierIds.includes(requestId) && responseType === 'runtime.health.response'))
    ) {
      this.active = undefined
    }
  }
}

export type SessionGroupMutationRequest = Extract<
  UtilityRequestPayload,
  {
    type:
      | 'session-group.create.request'
      | 'session-group.update.request'
      | 'session-group.move.request'
      | 'session-group.dissolve.request'
      | 'session-group.set.request'
  }
>

type PendingOrganizationRecovery =
  | { readonly kind: 'creation'; readonly projectId: string; readonly sessionId: string }
  | {
      readonly kind: 'group'
      readonly projectId: string
      readonly groupId?: string | undefined
      readonly sessionId?: string | undefined
    }

/**
 * Owns session-organization recovery permission and readback/mutation receipt verification.
 * Arms explicit runtime recovery when a session-creation or session-group mutation settles as
 * `unknown-delivery`, `UNCERTAIN`, or returns an inconsistent receipt; disarms once a matching
 * readback confirms durable state.
 */
export class SessionOrganizationRecoveryState {
  private pending: PendingOrganizationRecovery | undefined

  hasPendingRecovery(): boolean {
    return this.pending !== undefined
  }

  consumePendingRecovery(): boolean {
    if (!this.pending) return false
    this.pending = undefined
    return true
  }

  verifySessionGroupDetail(
    input: SessionGroupDetailInput,
    result: UtilityTransportResult,
  ): RpcResult<SessionGroupDetail> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-group.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (
        !reply.value.exists ||
        (reply.value.group.id === input.groupId && reply.value.group.projectId === input.projectId)
      ) {
        if (
          this.pending?.kind === 'group' &&
          this.pending.projectId === input.projectId &&
          this.pending.groupId === input.groupId &&
          (!this.pending.sessionId || !reply.value.exists)
        ) {
          this.pending = undefined
        }
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  verifySessionMembership(
    input: SessionMembershipInput,
    result: UtilityTransportResult,
  ): RpcResult<SessionMembership> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-membership.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (reply.value.sessionId === input.sessionId && reply.value.projectId === input.projectId) {
        if (
          this.pending?.kind === 'group' &&
          this.pending.projectId === input.projectId &&
          this.pending.sessionId === input.sessionId
        ) {
          this.pending = undefined
        }
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  verifySessionCreationState(
    input: SessionCreationStateInput,
    result: UtilityTransportResult,
  ): RpcResult<SessionCreationState> {
    if (result.kind !== 'response') return { ok: false, error: result.error }
    if (result.response.type === 'session-creation-state.response') {
      const reply = result.response.result
      if (!reply.ok) return reply
      if (
        reply.value.state !== 'present' ||
        (reply.value.session.id === input.sessionId &&
          reply.value.session.projectId === input.projectId &&
          reply.value.groupId === (reply.value.session.groupId ?? null))
      ) {
        if (
          reply.value.state !== 'pending' &&
          this.pending?.kind === 'creation' &&
          this.pending.projectId === input.projectId &&
          this.pending.sessionId === input.sessionId
        ) {
          this.pending = undefined
        }
        return reply
      }
    }
    return {
      ok: false,
      error: { code: 'INTERNAL', message: 'The readback identity could not be verified.' },
    }
  }

  verifySessionGroupMutation(
    request: SessionGroupMutationRequest,
    result: UtilityTransportResult,
  ): RpcResult<SessionGroupMutation> {
    const armRecovery = (): void => {
      const { input } = request
      this.pending = {
        kind: 'group',
        projectId: input.projectId,
        groupId: input.groupId ?? undefined,
        sessionId: 'sessionId' in input ? input.sessionId : undefined,
      }
    }
    if (result.kind === 'not-sent') return { ok: false, error: result.error }
    if (result.kind === 'unknown-delivery') {
      armRecovery()
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    if (result.response.type === 'session-group-change.response') {
      const reply = result.response.result
      if (!reply.ok) {
        if (reply.error.code === 'UNCERTAIN') armRecovery()
        return reply
      }
      const { input } = request
      const { group, session, dissolvedGroupId, sourceScope, targetScope, revision } = reply.value
      const matchesGroup = group?.id === input.groupId && group?.projectId === input.projectId
      const matchesTarget =
        targetScope?.kind === 'group'
          ? targetScope.groupId === input.groupId
          : targetScope?.kind === 'ungrouped' && input.groupId === null
      const matchesSession =
        session?.projectId === input.projectId &&
        (session.groupId ?? null) === input.groupId &&
        Boolean(sourceScope) &&
        matchesTarget
      const changed = revision === input.expectedRevision + 1
      const unchanged = revision === input.expectedRevision
      const onlyGroup =
        matchesGroup && !dissolvedGroupId && !session && !sourceScope && !targetScope
      let matches: boolean
      switch (request.type) {
        case 'session-group.create.request':
          matches =
            changed &&
            !dissolvedGroupId &&
            matchesGroup &&
            (request.input.sessionId
              ? matchesSession &&
                session?.id === request.input.sessionId &&
                sourceScope?.kind === 'ungrouped'
              : onlyGroup)
          break
        case 'session-group.update.request':
          matches =
            changed &&
            onlyGroup &&
            (request.input.name === undefined || group?.name === request.input.name) &&
            (request.input.color === undefined || group?.color === request.input.color) &&
            (request.input.collapsed === undefined || group?.collapsed === request.input.collapsed)
          break
        case 'session-group.move.request':
          matches = (changed || unchanged) && onlyGroup
          break
        case 'session-group.dissolve.request':
          matches =
            changed &&
            !group &&
            !session &&
            dissolvedGroupId === input.groupId &&
            sourceScope?.kind === 'group' &&
            sourceScope.groupId === input.groupId &&
            targetScope?.kind === 'ungrouped'
          break
        case 'session-group.set.request': {
          const sameScope =
            sourceScope?.kind === 'group'
              ? sourceScope.groupId === input.groupId
              : sourceScope?.kind === 'ungrouped' && input.groupId === null
          const matchesDissolve =
            dissolvedGroupId === undefined ||
            (changed &&
              !sameScope &&
              sourceScope?.kind === 'group' &&
              dissolvedGroupId === sourceScope.groupId)
          matches =
            !group &&
            matchesDissolve &&
            matchesSession &&
            session?.id === request.input.sessionId &&
            (sameScope ? unchanged || (changed && Boolean(request.input.placement)) : changed)
          break
        }
      }
      if (matches) return reply
    }
    armRecovery()
    return {
      ok: false,
      error: { code: 'UNCERTAIN', message: 'The Session group receipt could not be verified.' },
    }
  }

  verifyCreateSession(
    input: SessionCreateInput,
    result: UtilityTransportResult,
  ): RpcResult<SessionCatalogChange> {
    const armRecovery = (): void => {
      this.pending = {
        kind: 'creation',
        projectId: input.projectId,
        sessionId: input.sessionId,
      }
    }
    if (result.kind === 'not-sent') return { ok: false, error: result.error }
    if (result.kind === 'unknown-delivery') {
      armRecovery()
      return { ok: false, error: { code: 'UNCERTAIN', message: result.error.message } }
    }
    if (result.response.type === 'session-catalog.response') {
      const reply = result.response.result
      if (!reply.ok) {
        if (reply.error.code === 'UNCERTAIN') armRecovery()
        return reply
      }
      if (reply.value.kind === 'change') {
        const { session, groupRevision } = reply.value
        if (
          session.id === input.sessionId &&
          session.projectId === input.projectId &&
          (session.groupId ?? null) === (input.groupId ?? null) &&
          (input.expectedGroupRevision === undefined ||
            groupRevision === input.expectedGroupRevision + 1)
        ) {
          return { ok: true, value: reply.value }
        }
      }
    }
    armRecovery()
    return {
      ok: false,
      error: { code: 'UNCERTAIN', message: 'The Session creation receipt could not be verified.' },
    }
  }
}
