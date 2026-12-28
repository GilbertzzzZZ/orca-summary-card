import {
  DEFAULT_BLOCK_TIMEOUT_MS,
  type BlockCollectContext,
  type BlockCollector,
  type BlockCollectResult
} from '../../core/block-contract.ts'
import { safeTruncateErrorMessage } from '../../core/ipc.ts'
import { collectSideChats, type SideChatsHostAdapter } from './side-chats-collector.ts'
import type {
  CurrentTaskData,
  TasksAndThreadsData,
  TasksAndThreadsSubSection,
  ThreadTreeData
} from './types.ts'

export interface TasksAndThreadsSubCollectors {
  readonly collectCurrentTask?: (ctx: BlockCollectContext) => Promise<CurrentTaskData | null>
  readonly collectThreadTree?: (ctx: BlockCollectContext) => Promise<ThreadTreeData | null>
}

export interface TasksAndThreadsCollectorOptions extends TasksAndThreadsSubCollectors {
  readonly sideChatsHost: SideChatsHostAdapter
}

const SUB_SECTION_LABELS: Record<TasksAndThreadsSubSection, string> = {
  currentTask: 'Current Task',
  sideChats: 'Side chats',
  threadTree: 'Thread Tree'
}

function runSubCollector<T>(fn: () => Promise<T | null>): Promise<T | null> {
  try {
    return Promise.resolve(fn()).then((value) => (value === undefined ? null : value))
  } catch (err) {
    return Promise.reject(err)
  }
}

function buildDegradedReason(
  subErrors: Partial<Record<TasksAndThreadsSubSection, string>>
): string {
  const keys = Object.keys(subErrors) as TasksAndThreadsSubSection[]
  const labels = keys.map((key) => SUB_SECTION_LABELS[key])
  return `${labels.join(', ')} unavailable`
}

/**
 * Creates the Block 4 collector with independent fault isolation across
 * `sideChats`, `currentTask` (Batch 5 slot), and `threadTree` (Batch 5 slot).
 */
export function createTasksAndThreadsCollector(
  options: TasksAndThreadsCollectorOptions
): BlockCollector<TasksAndThreadsData> {
  return {
    id: 'tasks-and-threads',
    refreshOnScopeChange: true,
    keepAliveWhenPanelClosed: false,
    timeoutMs: DEFAULT_BLOCK_TIMEOUT_MS,
    async collect(ctx: BlockCollectContext): Promise<BlockCollectResult<TasksAndThreadsData>> {
      const [sideChatsResult, currentTaskResult, threadTreeResult] = await Promise.allSettled([
        runSubCollector(() => collectSideChats(options.sideChatsHost, ctx.scope)),
        options.collectCurrentTask
          ? runSubCollector(() => options.collectCurrentTask!(ctx))
          : Promise.resolve(null),
        options.collectThreadTree
          ? runSubCollector(() => options.collectThreadTree!(ctx))
          : Promise.resolve(null)
      ])

      const subErrors: Partial<Record<TasksAndThreadsSubSection, string>> = {}

      const sideChats =
        sideChatsResult.status === 'fulfilled' ? sideChatsResult.value : null
      if (sideChatsResult.status === 'rejected') {
        subErrors.sideChats = safeTruncateErrorMessage(sideChatsResult.reason)
      }

      const currentTask =
        currentTaskResult.status === 'fulfilled' ? currentTaskResult.value : null
      if (currentTaskResult.status === 'rejected') {
        subErrors.currentTask = safeTruncateErrorMessage(currentTaskResult.reason)
      }

      const threadTree =
        threadTreeResult.status === 'fulfilled' ? threadTreeResult.value : null
      if (threadTreeResult.status === 'rejected') {
        subErrors.threadTree = safeTruncateErrorMessage(threadTreeResult.reason)
      }

      const hasSubErrors = Object.keys(subErrors).length > 0
      if (currentTask === null && sideChats === null && threadTree === null && !hasSubErrors) {
        return {
          status: 'hidden',
          data: null
        }
      }

      const truncated = Boolean(
        sideChats?.truncated || currentTask?.truncated || threadTree?.truncated
      )
      const data: TasksAndThreadsData = hasSubErrors
        ? { currentTask, sideChats, threadTree, subErrors }
        : { currentTask, sideChats, threadTree }

      return {
        status: hasSubErrors ? 'degraded' : 'ready',
        data,
        ...(hasSubErrors ? { degradedReason: buildDegradedReason(subErrors) } : {}),
        ...(truncated ? { truncated: true } : {})
      }
    }
  }
}
