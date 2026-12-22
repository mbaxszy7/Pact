import type { RunTaskControlPort } from '@pact/agent-runtime'

import {
  taskToolNames,
  taskToolDescriptions,
  taskInputSchemas,
  readTaskResultInputSchema,
  readTaskResultOutputSchema,
  listActiveTasksInputSchema,
  listTaskResultsInputSchema,
  listTaskResultsResultSchema,
  cancelTaskInputSchema,
  type TaskToolName,
} from '@pact/contracts'

export const taskToolCatalog = taskToolNames.map((name) => ({
  name,
  description: taskToolDescriptions[name],
  inputSchema: taskInputSchemas[name].toJSONSchema(),
  annotations: {
    readOnlyHint: name !== 'cancel_task',
    destructiveHint: name === 'cancel_task',
    idempotentHint: true,
    openWorldHint: false,
  },
}))

// Authentication and native call correlation belong to the CLI transport.
export async function invokeTaskTool(
  port: RunTaskControlPort | undefined,
  name: TaskToolName,
  args: unknown,
  callId: string | undefined,
  signal?: AbortSignal,
) {
  try {
    if (!port || !callId || signal?.aborted) throw Error('Inactive task control')
    let result
    switch (name) {
      case 'list_active_tasks':
        result = port.listActiveTasks(listActiveTasksInputSchema.parse(args), signal)
        break
      case 'list_task_results':
        result = listTaskResultsResultSchema.parse(
          port.listTaskResults(listTaskResultsInputSchema.parse(args), signal),
        )
        break
      case 'read_task_result':
        result = readTaskResultOutputSchema.parse(
          await port.readTaskResult(readTaskResultInputSchema.parse(args), signal),
        )
        break
      case 'cancel_task':
        result = port.cancelTask(cancelTaskInputSchema.parse(args), {
          nativeCallId: callId,
          signal,
        })
        break
      default:
        name satisfies never
        throw Error('Unknown task control tool')
    }
    if (signal?.aborted) throw Error('Task control revoked')
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: false }
  } catch {
    return {
      content: [{ type: 'text' as const, text: 'Invalid or unauthorized task control call.' }],
      isError: true,
    }
  }
}
