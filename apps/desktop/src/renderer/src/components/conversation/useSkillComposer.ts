import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  agentDisplayName,
  PACT_COMPOSER_SKILLS,
  parseComposerCommandPrefix,
  RETIRED_AGENT_MENTION_ERROR,
  RETIRED_ALL_MENTION_ERROR,
  resolveAdvisorRole,
  resolveConfiguredAgents,
  universalSkillNameSchema,
  type ComposerSkillSelection,
  type NativeSkill,
  type PactComposerSkill,
  type RuntimeAgentId,
  type SkillCatalogPage,
  type CollaborationSession,
  type UniversalSkill,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { formatLocalizedError, isRemoteConnectionFailure } from '../../rpc-result'
import {
  extractBtwSideChatDraft,
  resolveComposerRoute,
  type ComposerDocument,
} from './composer-document'

type PactSkillOption = {
  id: string
  agentId: 'pact'
  name: PactComposerSkill
  description: string
}
export type ComposerSkillOption = NativeSkill | PactSkillOption | UniversalSkill
type Agent = RuntimeAgentId
interface Query {
  sessionId: string
  start: number
  end: number
  text: string
}
export interface ComposerEdit {
  start: number
  end: number
  text: string
}
type Page = SkillCatalogPage & { startOffset: number }
const SKILL_STATIC_ERROR_KEYS: Record<
  string,
  | 'conversation.skill.discovery_unavailable'
  | 'conversation.skill.retired_all'
  | 'conversation.skill.retired_agent'
  | 'conversation.skill.retired_build'
  | 'conversation.skill.too_many'
  | 'conversation.skill.changed_select_again'
  | 'conversation.skill.choose_one_role'
  | 'conversation.skill.choose_one_pact'
> = {
  'Native Skill discovery is unavailable. Open / again to refresh its catalog.':
    'conversation.skill.discovery_unavailable',
  [RETIRED_ALL_MENTION_ERROR]: 'conversation.skill.retired_all',
  [RETIRED_AGENT_MENTION_ERROR]: 'conversation.skill.retired_agent',
  '/build has been retired. Send your request directly to the Lead Agent, or use /plan or /review.':
    'conversation.skill.retired_build',
  'Too many skills selected at once (over capacity).': 'conversation.skill.too_many',
  'The selected skill command changed. Select it again.': 'conversation.skill.changed_select_again',
  'Choose one target role for this message.': 'conversation.skill.choose_one_role',
  'Choose one Pact Skill for this task.': 'conversation.skill.choose_one_pact',
}

function localizeSkillMessage(message: string, t: I18nRuntime['t']): string {
  const key = SKILL_STATIC_ERROR_KEYS[message]
  return key ? t(key) : message
}

const encoder = new TextEncoder()
const agentName = (id: RuntimeAgentId): string => agentDisplayName(id)
const queryAt = (
  sessionId: string,
  value: string,
  cursor: number,
  selections: ComposerSkillSelection[],
): Query | undefined => {
  const match = /(?:^|\s)\/([\p{L}\p{N}_.:-]*)$/u.exec(value.slice(0, cursor))
  if (!match) return undefined
  const start = cursor - match[1]!.length - 1
  if (selections.some((entry) => entry.start < cursor && entry.end > start)) return undefined
  return { sessionId, start, end: cursor, text: match[1]! }
}
const windowPage = (
  page: SkillCatalogPage,
  rows: NativeSkill[],
  startOffset: number,
  backward: boolean,
): Page => {
  const costs = rows.map((row) => encoder.encode(JSON.stringify(row)).byteLength + 1)
  let bytes = costs.reduce((sum, cost) => sum + cost, 2),
    first = 0,
    end = rows.length
  while (end - first > 100 || bytes > 128 * 1_024 - 2_048) {
    if (backward) bytes -= costs[--end]!
    else bytes -= costs[first++]!
  }
  const start = startOffset + first
  return {
    ...page,
    skills: rows.slice(first, end),
    startOffset: start,
    nextOffset: start + end - first < page.total ? start + end - first : null,
  }
}

/** One Composer owns bounded directory pages, request fences and selection edits. */
export function useSkillComposer(input: {
  session: CollaborationSession
  text: string
  selections: ComposerSkillSelection[]
  route?: ComposerDocument['route']
  mention?: ComposerDocument['mention']
  returnedInputOperationId?: ComposerDocument['returnedInputOperationId']
  mainTargetAgentId?: RuntimeAgentId | undefined
  disabled: boolean
  recoveryGeneration?: number | undefined
}) {
  const { t, tKey } = useI18n()
  const recoveryGeneration = input.recoveryGeneration ?? 0
  const isSideChat = Boolean(input.session.parentSessionId)
  const [queryState, setQuery] = useState<Query>()
  const dismissedQuery = useRef<Query | undefined>(undefined)
  const query = queryState?.sessionId === input.session.id ? queryState : undefined
  const [pages, setPages] = useState<Partial<Record<Agent, Page>>>({})
  const [universalCatalog, setUniversalCatalog] = useState<UniversalSkill[]>([])
  const [errors, setErrors] = useState<Partial<Record<Agent, string>>>({})
  const [menuReady, setMenuReady] = useState('')
  const [menuOwner, setMenuOwner] = useState('')
  const [pagingOwner, setPagingOwner] = useState('')
  const [active, setActiveIndex] = useState(0)
  const [revealActive, setRevealActive] = useState(true)
  const [optionStarts, setOptionStarts] = useState<Partial<Record<Agent, number>>>({})
  const [validation, setValidation] = useState<{
    key: string
    warning?: string
    hint?: string
  }>({ key: '' })
  const request = useRef(0)
  const universalFetchRef = useRef<
    | {
        sessionId: string
        key: string
        promise: Promise<Awaited<ReturnType<typeof window.pact.listUniversalSkills>> | undefined>
      }
    | undefined
  >(undefined)
  const fetchUniversalPage = (
    sessionId: string,
    opts?: { query?: string; names?: string[]; offset?: number; generation?: string },
  ) => {
    if (typeof window.pact?.listUniversalSkills !== 'function') return Promise.resolve(undefined)
    const key = JSON.stringify([
      sessionId,
      opts?.query ?? '',
      opts?.names ?? [],
      opts?.offset ?? 0,
      opts?.generation ?? '',
      recoveryGeneration,
    ])
    if (universalFetchRef.current?.key === key) {
      return universalFetchRef.current.promise
    }
    const promise = window.pact
      .listUniversalSkills({
        scope: 'all',
        sessionId,
        offset: opts?.offset ?? 0,
        ...(opts?.query ? { query: opts.query } : {}),
        ...(opts?.names && opts.names.length > 0 ? { names: opts.names } : {}),
        ...(opts?.generation ? { generation: opts.generation } : {}),
      })
      .catch(() => undefined)
      .finally(() => {
        if (universalFetchRef.current?.promise === promise) {
          universalFetchRef.current = undefined
        }
      })
    universalFetchRef.current = { sessionId, key, promise }
    return promise
  }
  const prefix = useMemo(
    () => parseComposerCommandPrefix(input.text, input.selections),
    [input.text, input.selections],
  )
  const activePrimary = input.session.settings.lead.agentId
  const activeSecondary = resolveAdvisorRole(input.session.settings.roles)?.agentId ?? activePrimary
  const configuredAgents = resolveConfiguredAgents(input.session.settings)
  const { route, targets } = resolveComposerRoute(
    { ...input, skills: input.selections },
    activePrimary,
    {
      allowMainRoute: isSideChat,
      secondaryAgentId: activeSecondary,
      roles: input.session.settings.roles,
    },
  )
  const btwHandoffActive = !isSideChat && Boolean(prefix.btw && !prefix.error)
  const btwDraft = useMemo(
    () =>
      btwHandoffActive
        ? extractBtwSideChatDraft({
            text: input.text,
            skills: input.selections,
            route: input.route,
            mention: input.mention,
            returnedInputOperationId: input.returnedInputOperationId,
          })
        : undefined,
    [
      btwHandoffActive,
      input.text,
      input.selections,
      input.route,
      input.mention,
      input.returnedInputOperationId,
    ],
  )
  const btwTargets = btwDraft
    ? resolveComposerRoute(
        {
          text: btwDraft.text,
          skills: btwDraft.skills,
          route: btwDraft.route,
          mention: btwDraft.mention,
        },
        activePrimary,
        {
          allowMainRoute: false,
          secondaryAgentId: activeSecondary,
          roles: input.session.settings.roles,
        },
      ).targets
    : undefined
  const effectiveTargets: Agent[] =
    route.type === 'main' ? [input.mainTargetAgentId ?? activePrimary] : (btwTargets ?? targets)
  const names = [
    ...new Set([
      ...prefix.skills.map((entry) => entry.name),
      ...input.selections.map((entry) => entry.name),
    ]),
  ]
  const key = JSON.stringify([
    input.session.id,
    input.session.settingsRevision,
    route,
    effectiveTargets,
    names,
    input.selections.map((entry) =>
      'agentId' in entry ? [entry.id, entry.agentId] : [entry.id, entry.origin, entry.scope],
    ),
    recoveryGeneration,
  ])
  const open = Boolean(query)
  const menuDelay = query?.text ? 80 : 0
  const menuIdentity = JSON.stringify([input.session.id, input.session.settingsRevision])
  const menuKey = JSON.stringify([menuIdentity, query?.text, recoveryGeneration])
  const paging = pagingOwner === menuKey
  const preferredFirst = effectiveTargets[0] ?? activePrimary
  const agents: Agent[] = [
    preferredFirst,
    ...configuredAgents.filter((agent) => agent !== preferredFirst),
  ]
  const settled = menuReady === menuKey
  // Retain one bounded window while its replacement arrives; never blank it per keystroke.
  const currentPages = menuOwner === menuIdentity ? pages : {}
  const currentUniversal = menuOwner === menuIdentity ? universalCatalog : []
  const search = (query?.text ?? '').toLowerCase()
  const matchedUniversal: UniversalSkill[] = currentUniversal.filter((entry) =>
    `${entry.name} ${entry.description}`.toLowerCase().includes(search),
  )
  const visiblePages: Partial<Record<Agent, Page>> = {}
  for (const agent of agents) {
    const page = currentPages[agent]
    if (page) {
      visiblePages[agent] = {
        ...page,
        skills: page.skills.filter((entry) =>
          `${entry.name} ${entry.description}`.toLowerCase().includes(search),
        ),
      }
    }
  }
  const editingBtwToken = Boolean(
    query && prefix.btw && query.start === prefix.btw.start && query.end === prefix.btw.end,
  )
  const pactOptions: PactSkillOption[] = isSideChat
    ? []
    : PACT_COMPOSER_SKILLS.filter(
        (name) =>
          Boolean(
            query && query.start <= prefix.argumentsStart && (!prefix.btw || editingBtwToken),
          ) && name.includes(search),
      ).map((name) => ({
        id: `pact-${name}`,
        agentId: 'pact',
        name,
        description:
          name === 'plan'
            ? t('conversation.skill.pact_plan_desc')
            : name === 'review'
              ? t('conversation.skill.pact_review_desc')
              : t('conversation.skill.pact_btw_desc'),
      }))
  const MAX_COMPOSER_DOM_OPTIONS = 40
  const maxUniversalOptions = Math.max(
    0,
    agents.length > 0
      ? Math.min(12, MAX_COMPOSER_DOM_OPTIONS - pactOptions.length)
      : MAX_COMPOSER_DOM_OPTIONS - pactOptions.length,
  )
  const universalOptions: UniversalSkill[] = matchedUniversal.slice(0, maxUniversalOptions)
  const remainingNativeDom = Math.max(
    0,
    MAX_COMPOSER_DOM_OPTIONS - pactOptions.length - universalOptions.length,
  )
  const VISIBLE_SKILLS_PER_AGENT =
    agents.length > 0
      ? Math.min(pactOptions.length ? 18 : 20, Math.floor(remainingNativeDom / agents.length))
      : 0
  const options: ComposerSkillOption[] = [
    ...pactOptions,
    ...universalOptions,
    ...agents.flatMap((agent) => visiblePages[agent]?.skills ?? []),
  ]
  const visibleOptions = agents.flatMap((agent) => {
    const start = optionStarts[agent] ?? 0
    return visiblePages[agent]?.skills.slice(start, start + VISIBLE_SKILLS_PER_AGENT) ?? []
  })
  const beforeAgent = (agent: Agent): number => {
    let offset = pactOptions.length + universalOptions.length
    for (const item of agents) {
      if (item === agent) break
      offset += visiblePages[item]?.skills.length ?? 0
    }
    return offset
  }
  const showOptions = (agent: Agent, start: number, activeOffset = 0): void => {
    setRevealActive(true)
    setOptionStarts((current) => ({ ...current, [agent]: start }))
    setActiveIndex(beforeAgent(agent) + start + activeOffset)
  }
  const setActive = (index: number, reveal = true): void => {
    const next = Math.max(0, Math.min(options.length - 1, index))
    const entry = options[next]
    setRevealActive(reveal)
    setActiveIndex(next)
    if (!entry || !('agentId' in entry) || entry.agentId === 'pact') return
    const local = next - beforeAgent(entry.agentId)
    const start = optionStarts[entry.agentId] ?? 0
    if (local < start || local >= start + VISIBLE_SKILLS_PER_AGENT)
      setOptionStarts((current) => ({
        ...current,
        [entry.agentId]: local < start ? local : local - VISIBLE_SKILLS_PER_AGENT + 1,
      }))
  }
  const canMore = (agent: Agent): boolean => {
    const page = currentPages[agent]
    return (
      settled &&
      Boolean(
        page &&
        ((optionStarts[agent] ?? 0) + VISIBLE_SKILLS_PER_AGENT < page.skills.length ||
          page.nextOffset !== null),
      )
    )
  }
  const canPrevious = (agent: Agent): boolean =>
    settled && ((optionStarts[agent] ?? 0) > 0 || (currentPages[agent]?.startOffset ?? 0) > 0)
  const rangeLabel = (agent: Agent): string => {
    const page = currentPages[agent]
    if (!page) return ''
    const start = optionStarts[agent] ?? 0
    return t('conversation.skill.range_of', {
      start: page.startOffset + start + 1,
      end: page.startOffset + Math.min(start + VISIBLE_SKILLS_PER_AGENT, page.skills.length),
      total: page.total,
    })
  }
  const targetLabel = (target: Agent): string =>
    route.type === 'main'
      ? t('conversation.skill.target_main', { agent: agentName(target) })
      : route.type === 'primary'
        ? t('conversation.skill.target_lead', { agent: agentName(target) })
        : route.type === 'role'
          ? `@${route.roleSlug} (${agentName(target)})`
          : route.type === 'agent'
            ? t('conversation.skill.target_selected', { target, agent: agentName(target) })
            : agentName(target)
  const inactiveTarget =
    !input.returnedInputOperationId && route.type !== 'main'
      ? effectiveTargets.find((target) => !configuredAgents.includes(target))
      : undefined
  const inactiveTargetWarning = inactiveTarget
    ? t(
        isSideChat
          ? 'conversation.skill.not_configured_side_chat'
          : 'conversation.skill.not_configured_session',
        { agent: agentName(inactiveTarget) },
      )
    : undefined
  const wrong = btwHandoffActive
    ? undefined
    : input.selections.find(
        (entry): entry is Extract<ComposerSkillSelection, { agentId: RuntimeAgentId }> =>
          'agentId' in entry && !effectiveTargets.includes(entry.agentId),
      )
  const sourceWarning = wrong
    ? t('conversation.skill.wrong_agent', {
        name: wrong.name,
        owner: agentName(wrong.agentId),
        target: targetLabel(effectiveTargets[0]!),
      })
    : undefined
  const retiredAllWarning =
    route.type === 'all' ||
    input.route?.type === 'all' ||
    input.mention?.route.type === 'all' ||
    btwDraft?.route?.type === 'all' ||
    btwDraft?.mention?.route.type === 'all'
      ? t('conversation.skill.retired_all')
      : undefined
  const sideChatCommandError =
    isSideChat && (prefix.pact || prefix.btw)
      ? t('conversation.composer.commands_main_only')
      : undefined

  const loadMenu = useEffectEvent(async (expectedKey: string, alive: () => boolean) => {
    const directory: Partial<Record<Agent, Page>> = {},
      failures: Partial<Record<Agent, string>> = {}
    let nextUniversal: UniversalSkill[] | undefined
    await Promise.all([
      fetchUniversalPage(input.session.id, { query: query?.text ?? '', offset: 0 }).then(
        (result) => {
          if (result?.ok) {
            nextUniversal = result.value.skills.filter(
              (entry) => entry.approved && entry.enabled && !entry.shadowedByProject,
            )
          }
          return undefined
        },
      ),
      ...agents.map(async (agent) => {
        const result = await window.pact.readSkillCatalog({
          sessionId: input.session.id,
          agentId: agent,
          query: query?.text ?? '',
          offset: 0,
          refresh: false,
        })
        if (result.ok) directory[agent] = windowPage(result.value, result.value.skills, 0, false)
        else if (!isRemoteConnectionFailure(result.error)) {
          failures[agent] = localizeSkillMessage(
            formatLocalizedError(result.error, tKey, result.error.message),
            t,
          )
        }
      }),
    ]).catch(() => {
      for (const agent of agents) {
        failures[agent] = t('conversation.skill.load_failed')
      }
    })
    if (alive()) {
      setPagingOwner('')
      setPages(directory)
      if (nextUniversal !== undefined) setUniversalCatalog(nextUniversal)
      setErrors(failures)
      setActiveIndex(0)
      setRevealActive(true)
      setOptionStarts({})
      setMenuOwner(menuIdentity)
      setMenuReady(expectedKey)
    }
  })
  useEffect(() => {
    if (!open || input.disabled) return () => undefined
    const revision = ++request.current
    let closed = false
    // One replaceable timer per Composer coalesces fast typing; close/session change cancels it.
    const timer = window.setTimeout(() => {
      if (!closed) void loadMenu(menuKey, () => !closed && revision === request.current)
    }, menuDelay)
    return () => {
      closed = true
      window.clearTimeout(timer)
    }
  }, [menuKey, input.disabled, open, menuDelay])
  useEffect(() => {
    const sessionId = input.session.id
    return () => {
      void window.pact.cancelSkillCatalog(sessionId).catch(() => undefined)
    }
  }, [input.session.id])

  const verify = useEffectEvent(async (expectedKey: string, alive: () => boolean) => {
    if (
      !names.length ||
      btwHandoffActive ||
      inactiveTargetWarning ||
      sourceWarning ||
      sideChatCommandError
    )
      return
    const deadline = Date.now() + 10_000
    try {
      const universalSelections = input.selections.filter(
        (entry): entry is Extract<ComposerSkillSelection, { origin: 'universal' }> =>
          'origin' in entry,
      )
      const nativeSelections = input.selections.filter(
        (entry): entry is Extract<ComposerSkillSelection, { agentId: RuntimeAgentId }> =>
          'agentId' in entry,
      )
      const selectedOffsets = new Set(input.selections.map((entry) => entry.start))
      const bareNames = [
        ...new Set(
          prefix.skills
            .filter((entry) => !selectedOffsets.has(entry.start))
            .map((entry) => entry.name),
        ),
      ]
      const lookupNames = [
        ...new Set([
          ...universalSelections.map((entry) => entry.name),
          ...bareNames.filter((name) => universalSkillNameSchema.safeParse(name).success),
        ]),
      ]
      const eligibleUniversal = new Map<string, UniversalSkill>()
      if (lookupNames.length > 0 && typeof window.pact?.listUniversalSkills === 'function') {
        for (let batchStart = 0; batchStart < lookupNames.length; batchStart += 40) {
          const batchNames = lookupNames.slice(batchStart, batchStart + 40)
          let offset = 0
          let generation: string | undefined
          for (let page = 0; page < 6; page++) {
            if (Date.now() >= deadline) throw new Error(t('conversation.skill.check_timeout'))
            // oxlint-disable-next-line no-await-in-loop -- Bounded generation-fenced exact-name lookup across pages.
            const result = await fetchUniversalPage(input.session.id, {
              names: batchNames,
              offset,
              ...(generation ? { generation } : {}),
            })
            if (!alive()) return
            if (!result || !result.ok) {
              if (result && isRemoteConnectionFailure(result.error)) {
                setValidation({ key: expectedKey })
                return
              }
              const message = result
                ? localizeSkillMessage(
                    formatLocalizedError(result.error, tKey, result.error.message),
                    t,
                  )
                : t('conversation.skill.verify_failed')
              setValidation(
                universalSelections.length > 0
                  ? { key: expectedKey, warning: message }
                  : { key: expectedKey, hint: message },
              )
              return
            }
            generation = result.value.generation
            for (const skill of result.value.skills) {
              if (skill.approved && skill.enabled && !skill.shadowedByProject) {
                eligibleUniversal.set(skill.name, skill)
              }
            }
            if (result.value.nextOffset === null || result.value.nextOffset <= offset) break
            offset = result.value.nextOffset
          }
        }
      }
      for (const selection of universalSelections) {
        const matched = eligibleUniversal.get(selection.name)
        if (!matched || matched.scope !== selection.scope || matched.contentHash !== selection.id) {
          setValidation({
            key: expectedKey,
            warning: t('conversation.skill.universal_unavailable', { name: selection.name }),
          })
          return
        }
      }
      const nativeNames = [
        ...new Set([
          ...nativeSelections.map((entry) => entry.name),
          ...bareNames.filter((name) => !eligibleUniversal.has(name)),
        ]),
      ]
      if (!nativeNames.length) {
        if (alive()) setValidation({ key: expectedKey })
        return
      }
      for (const target of effectiveTargets) {
        const found = new Map<string, string>()
        let offset = 0,
          generation: string | undefined
        for (let page = 0; page < 83; page++) {
          if (Date.now() >= deadline) {
            if (alive()) {
              setValidation({
                key: expectedKey,
                hint: t('conversation.skill.check_timeout'),
              })
            }
            return
          }
          // oxlint-disable-next-line no-await-in-loop -- One bounded, generation-fenced ordered page reader.
          const result = await window.pact.readSkillCatalog({
            sessionId: input.session.id,
            agentId: target,
            names: nativeNames,
            query: '',
            offset,
            refresh: false,
            ...(generation ? { generation } : {}),
          })
          if (!alive()) return
          if (!result.ok) {
            if (isRemoteConnectionFailure(result.error)) {
              setValidation({ key: expectedKey })
              return
            }
            // Catalog infrastructure / discovery failures are non-blocking hints so users
            // can still send normal text without hitting a hard send-gate failure.
            setValidation({
              key: expectedKey,
              hint: localizeSkillMessage(
                formatLocalizedError(result.error, tKey, result.error.message),
                t,
              ),
            })
            return
          }
          generation = result.value.generation
          for (const entry of result.value.skills) found.set(entry.name, entry.id)
          if (result.value.nextOffset === null) break
          offset = result.value.nextOffset
        }
        const missing = nativeNames.find((name) => !found.has(name))
        if (missing) {
          setValidation({
            key: expectedKey,
            warning: t('conversation.skill.unavailable_for', {
              name: missing,
              target: targetLabel(target),
            }),
          })
          return
        }
        const changed = nativeSelections.find(
          (entry) => entry.agentId === target && found.get(entry.name) !== entry.id,
        )
        if (changed) {
          setValidation({
            key: expectedKey,
            warning: t('conversation.skill.changed_in', {
              name: changed.name,
              target: targetLabel(target),
            }),
          })
          return
        }
      }
      if (alive()) setValidation({ key: expectedKey })
    } catch {
      if (alive())
        setValidation({
          key: expectedKey,
          hint: t('conversation.skill.verify_failed'),
        })
    }
  })
  useEffect(() => {
    let closed = false
    const timer = window.setTimeout(
      () => {
        if (!closed) void verify(key, () => !closed)
      },
      open ? 80 : 0,
    )
    return () => {
      closed = true
      window.clearTimeout(timer)
    }
  }, [key, open])

  const update = (value: string, cursor: number, selections: ComposerSkillSelection[]): void => {
    const next = queryAt(input.session.id, value, cursor, selections)
    const dismissed = dismissedQuery.current
    if (
      next &&
      dismissed &&
      next.sessionId === dismissed.sessionId &&
      next.start === dismissed.start &&
      next.end === dismissed.end &&
      next.text === dismissed.text
    )
      return
    dismissedQuery.current = undefined
    setQuery(next)
    setActiveIndex(0)
    setRevealActive(true)
    setOptionStarts({})
  }
  const choose = (
    entry: ComposerSkillOption,
  ): { start: number; end: number; text: string; skill?: ComposerSkillSelection } | undefined => {
    if (!query) return undefined
    const token = `/${entry.name}`
    if ('agentId' in entry && entry.agentId === 'pact') {
      const replacement = { start: query.start, end: query.end, text: `${token} ` }
      setQuery(undefined)
      return replacement
    }
    if ('origin' in entry) {
      const replacement = {
        start: query.start,
        end: query.end,
        text: `${token} `,
        skill: {
          origin: 'universal' as const,
          id: entry.contentHash,
          scope: entry.scope,
          name: entry.name,
          start: query.start,
          end: query.start + token.length,
        },
      }
      setQuery(undefined)
      return replacement
    }
    const replacement = {
      start: query.start,
      end: query.end,
      text: `${token} `,
      skill: {
        id: entry.id,
        agentId: entry.agentId,
        name: entry.name,
        start: query.start,
        end: query.start + token.length,
      },
    }
    setQuery(undefined)
    return replacement
  }
  const more = async (preferred?: Agent, backward = false): Promise<void> => {
    const agent = preferred ?? agents.find((item) => currentPages[item]?.nextOffset != null)
    if (!agent || !query || paging || !settled) return
    const previous = currentPages[agent]
    if (!previous) return
    const start = optionStarts[agent] ?? 0
    if (backward && start > 0) {
      showOptions(agent, Math.max(0, start - VISIBLE_SKILLS_PER_AGENT))
      return
    }
    if (!backward && start + VISIBLE_SKILLS_PER_AGENT < previous.skills.length) {
      showOptions(agent, start + VISIBLE_SKILLS_PER_AGENT)
      return
    }
    if (backward ? previous.startOffset === 0 : previous.nextOffset === null) return
    const offset = backward ? Math.max(0, previous.startOffset - 50) : previous.nextOffset!
    const revision = request.current
    setPagingOwner(menuKey)
    try {
      const result = await window.pact.readSkillCatalog({
        sessionId: input.session.id,
        agentId: agent,
        query: query.text,
        offset,
        generation: previous.generation,
        refresh: false,
      })
      if (revision !== request.current) return
      if (result.ok) {
        // A backward read can overlap the retained window after eviction; keep only earlier rows.
        const incoming = backward
          ? result.value.skills.slice(0, Math.max(0, previous.startOffset - offset))
          : result.value.skills
        const adjacent = !backward || offset + incoming.length === previous.startOffset
        const combined = backward
          ? adjacent
            ? [...incoming, ...previous.skills]
            : incoming
          : [...previous.skills, ...incoming]
        const next = windowPage(
          result.value,
          combined,
          backward ? offset : previous.startOffset,
          backward,
        )
        setPages((current) => ({ ...current, [agent]: next }))
        const first = backward
          ? Math.max(0, incoming.length - VISIBLE_SKILLS_PER_AGENT)
          : Math.max(0, previous.startOffset + previous.skills.length - next.startOffset)
        showOptions(
          agent,
          first,
          backward ? Math.max(0, Math.min(VISIBLE_SKILLS_PER_AGENT, incoming.length) - 1) : 0,
        )
      } else if (!isRemoteConnectionFailure(result.error)) {
        setErrors((current) => ({
          ...current,
          [agent]: localizeSkillMessage(
            formatLocalizedError(result.error, tKey, result.error.message),
            t,
          ),
        }))
      }
    } catch (caught) {
      if (revision === request.current && !isRemoteConnectionFailure(caught))
        setErrors((current) => ({
          ...current,
          [agent]: t('conversation.skill.load_more_failed'),
        }))
    } finally {
      if (revision === request.current) setPagingOwner('')
    }
  }
  return {
    query,
    options,
    pactOptions,
    universalOptions,
    visibleOptions,
    agents,
    pages: visiblePages,
    errors: settled ? errors : {},
    loading: Boolean(query && !settled) || paging,
    active,
    revealActive,
    setActive,
    update,
    choose,
    more,
    canMore,
    canPrevious,
    rangeLabel,
    close: () => {
      dismissedQuery.current = query
      setQuery(undefined)
      if (universalFetchRef.current?.sessionId === input.session.id) {
        universalFetchRef.current = undefined
      }
      void window.pact.cancelSkillCatalog(input.session.id).catch(() => undefined)
    },
    warning:
      (prefix.error ? localizeSkillMessage(prefix.error, t) : undefined) ??
      retiredAllWarning ??
      sideChatCommandError ??
      inactiveTargetWarning ??
      sourceWarning ??
      (validation.key === key ? validation.warning : undefined),
    ...(validation.key === key && validation.hint ? { hint: validation.hint } : {}),
    checking:
      !btwHandoffActive &&
      names.length > 0 &&
      !retiredAllWarning &&
      !inactiveTargetWarning &&
      !sourceWarning &&
      !sideChatCommandError &&
      validation.key !== key,
    hasMore: settled && agents.some((agent) => currentPages[agent]?.nextOffset != null),
  }
}
