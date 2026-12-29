import { createHash, randomUUID } from 'node:crypto'

import type { AgentCollaborationSourceReader, AgentRunInput } from '@pact/agent-runtime'

import {
  collaborationSourceAnyReadSchema,
  type CollaborationSourceReadResult,
  collaborationTaskSchema,
  type CollaborationTurnAuthorization,
  type RuntimeAgentId,
} from '@pact/contracts'

export function fixtureSourceReader(
  identity: AgentCollaborationSourceReader['identity'],
  pageFor: (raw: unknown) => CollaborationSourceReadResult,
): AgentCollaborationSourceReader {
  return {
    identity,
    navigation: () => {
      throw new Error('Unexpected fixture navigation')
    },
    retire: () => undefined,
    read(raw) {
      const request = collaborationSourceAnyReadSchema.parse(raw)
      return {
        submitted: 'explicitGrant',
        request,
        page: {
          ...pageFor(raw),
          binding: {
            submitted: 'explicitGrant',
            callerRunId: identity.runId,
            referenceSha256: null,
            grantSha256: createHash('sha256').update(identity.grant).digest('hex'),
          },
        },
      }
    },
  }
}

function planAuthorization(
  runId: string,
  taskId: string,
  actor: RuntimeAgentId,
): CollaborationTurnAuthorization {
  return { runId, taskId, actor, taskRevision: 0, stage: 'plan', inputSequence: 0 }
}

export function planRunInput(actor: RuntimeAgentId): AgentRunInput {
  const sessionId = randomUUID(),
    runId = randomUUID(),
    messageId = randomUUID(),
    taskId = randomUUID()
  const authorization = planAuthorization(runId, taskId, actor)
  return {
    sessionId,
    runId,
    cwd: '/project',
    model: null,
    effort: null,
    promptEnvelope: {
      version: 'pact-agent-prompt-v1',
      sessionId,
      message: { id: messageId, content: '/plan Verify complete plan delivery.' },
      comments: [],
      sourceGrant: { runId, grant: randomUUID() },
      collaborationAuthorization: authorization,
      collaboration: collaborationTaskSchema.parse({
        protocol: 'native-workflow-v1',
        id: taskId,
        sessionId,
        runId,
        taskMessageId: messageId,
        task: 'Verify complete plan delivery.',
        kind: 'plan',
        revision: 0,
        owner: actor,
        reviewer: actor === 'codex' ? 'claude' : 'codex',
        actor,
        authorization,
        stage: 'plan',
        status: 'running',
        automation: 'active',
        inputSequence: 0,
        handledInputSequence: 0,
        planVersion: 0,
        discussionRounds: 0,
        reviewCycles: 0,
        repairAttempts: 0,
      }),
    },
  }
}

export function phase1ReplyInput(actor: RuntimeAgentId): AgentRunInput {
  const input = planRunInput(actor)
  const { collaboration: task, collaborationAuthorization: auth } = input.promptEnvelope
  const pending = { inputId: input.promptEnvelope.message.id, inputSequence: 2 }
  const planReference = {
    version: 1,
    sourceRunId: randomUUID(),
    sourceMessageId: randomUUID(),
    document: { id: randomUUID(), sha256: 'a'.repeat(64), bytes: 4, chars: 4 },
  }
  Object.assign(auth!, {
    stage: 'reply',
    replyMode: 'read_only',
    inputSequence: 2,
    inputProcessing: { pending },
    planReference,
  })
  Object.assign(task!, {
    stage: 'reply',
    inputSequence: 2,
    inputProcessing: { pending },
    planReference,
    planVersion: 1,
    automation: 'paused',
    authorization: auth,
  })
  return input
}
