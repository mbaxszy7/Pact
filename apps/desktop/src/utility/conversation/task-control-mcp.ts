import type { RunTaskControlPort } from '@pact/agent-runtime'

import {
  taskToolNames,
  taskToolDescriptions,
  taskInputSchemas,
  readTaskResultInputSchema,
  readTaskResultOutputSchema,
  listActiveTasksInputSchema,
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
    const result =
      name === 'list_active_tasks'
        ? port.listActiveTasks(listActiveTasksInputSchema.parse(args), signal)
        : name === 'read_task_result'
          ? readTaskResultOutputSchema.parse(
              await port.readTaskResult(readTaskResultInputSchema.parse(args), signal),
            )
          : port.cancelTask(cancelTaskInputSchema.parse(args), { nativeCallId: callId, signal })
    if (signal?.aborted) throw Error('Task control revoked')
    return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: false }
  } catch {
    return {
      content: [{ type: 'text' as const, text: 'Invalid or unauthorized task control call.' }],
      isError: true,
    }
  }
}
