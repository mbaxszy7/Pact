import { parentPort, workerData } from 'node:worker_threads'

import type { NativeForkFileResult } from './native-fork-files'

import { executeClaudeNativeFork, type ClaudeForkWorkerHost } from './claude-native-fork'
import { executeCodexNativeFork, type CodexForkWorkerHost } from './codex-native-fork'
import { isNativeForkWorkerInput, isObject, UUID_PATTERN } from './native-transcript-io'

const measureTraffic =
  workerData !== null && typeof workerData === 'object' && workerData.measure === true

async function postReply(reply: Record<string, unknown>): Promise<void> {
  if (measureTraffic) {
    const { measureNativeWorkerReply } = await import('./native-json-worker-measurement')
    const ipcMeasurement = await measureNativeWorkerReply(reply)
    parentPort!.postMessage({ ...reply, ipcMeasurement })
  } else parentPort!.postMessage(reply)
}

function createWorkerClaudeHost(): ClaudeForkWorkerHost {
  return {
    requestPlanCheckpointReply: () =>
      new Promise<unknown>((resolve, reject) => {
        if (!parentPort) {
          reject(new Error('Native Fork worker port is unavailable.'))
          return
        }
        const receive = (message: unknown) => {
          parentPort!.off('message', receive)
          resolve(message)
        }
        parentPort.on('message', receive)
        void postReply({ type: 'plan_checkpoint_request' }).catch((error: unknown) => {
          parentPort!.off('message', receive)
          reject(error)
        })
      }),
    publishForkCandidate: async (result: NativeForkFileResult) => {
      if (!parentPort) throw new Error('Native Fork worker port is unavailable.')
      await new Promise<void>((resolve, reject) => {
        const receive = (message: unknown) => {
          parentPort!.off('message', receive)
          if (isObject(message) && message.type === 'candidate_committed') resolve()
          else reject(new Error('Candidate persistence was not acknowledged.'))
        }
        parentPort!.on('message', receive)
        void postReply({ type: 'candidate', result }).catch((error: unknown) => {
          parentPort!.off('message', receive)
          reject(error)
        })
      })
    },
  }
}

function createWorkerCodexHost(): CodexForkWorkerHost {
  return {
    resolveHistoryReference: (nativeSessionId: string) =>
      new Promise<unknown>((resolve, reject) => {
        if (!parentPort || !UUID_PATTERN.test(nativeSessionId)) {
          reject(new Error('Invalid native history parent identity.'))
          return
        }
        const receive = (message: unknown) => {
          parentPort!.off('message', receive)
          if (!isObject(message) || message.type !== 'history_reference_resolved') {
            reject(new Error('Native history parent resolution was not acknowledged.'))
            return
          }
          resolve(message.reference)
        }
        parentPort.on('message', receive)
        void postReply({ type: 'history_reference', nativeSessionId }).catch((error: unknown) => {
          parentPort!.off('message', receive)
          reject(error)
        })
      }),
  }
}

if (parentPort) {
  const input: unknown = measureTraffic ? workerData.input : workerData
  if (!isNativeForkWorkerInput(input)) throw new Error('Invalid native Fork worker input.')
  void (
    input.provider === 'claude'
      ? executeClaudeNativeFork(input, createWorkerClaudeHost())
      : executeCodexNativeFork(input, createWorkerCodexHost())
  ).then(
    (result) => postReply({ type: 'result', result }),
    (error: unknown) =>
      postReply({
        type: 'error',
        error: error instanceof Error ? error.message : 'Native Fork file inspection failed.',
        code: error instanceof Error ? Reflect.get(error, 'code') : undefined,
      }),
  )
}
