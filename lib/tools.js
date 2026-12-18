import { KeyedMutex } from './util.js'
import { FS_ERRNO_CODES, OUTPUT_SCHEMA, logWarn, toFailure, toLosslessJson } from './tool-shared.js'
import { createHistoryHandlers } from './tool-history.js'
import { createRewindHandlers } from './tool-rewind.js'
import { createToolDefinitions } from './tool-definitions.js'

export { TOOL_NAMES } from './tool-shared.js'
export { createBranchResumer, reconcileBranchingPlans } from './branch-resume.js'

function defineToolRuntime(runtime) {
  const {
    ctx, store, snapshotter, sessionQuery, sessionController, config, dataDir, logger,
    branchLock, restoreLock,
  } = runtime

  function registerDefinition(definition) {
    if (!ctx?.tools || typeof ctx.tools.register !== 'function') {
      throw new Error('context-rewind: the DSH tools service is unavailable')
    }
    return ctx.tools.register(definition, { source: 'context-rewind', plugin: 'dsh-context-rewind' })
  }

  function wrapExecute(name, handler) {
    return async (args, exec) => {
      try {
        const value = await handler(args && typeof args === 'object' ? args : {}, exec)
        return toLosslessJson(value)
      } catch (error) {
        if (!FS_ERRNO_CODES.has(error?.code)) logWarn(logger, `${name} failed`, error)
        return toLosslessJson(toFailure(error))
      }
    }
  }

  const output = {
    schema: OUTPUT_SCHEMA,
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
    },
  }

  const history = createHistoryHandlers({
    store, snapshotter, sessionQuery, sessionController, config, dataDir, logger,
    branchLock, restoreLock,
  })
  const rewind = createRewindHandlers({
    store, snapshotter, sessionQuery, sessionController, config, dataDir, logger,
    branchLock, restoreLock,
  })
  const definitions = createToolDefinitions({ wrapExecute, output, ...history, ...rewind })
  const disposers = definitions.map((definition) => registerDefinition(definition))
  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch (error) {
        logWarn(logger, 'tool disposer failed', error)
      }
    }
  }
}

/**
 * Register the six tools and return a disposer. Also used by the test harness
 * through a fake tool service.
 */
export function registerContextRewindTools(runtime) {
  const state = {
    ...runtime,
    logger: runtime.logger ?? runtime.config?.logger ?? null,
    branchLock: runtime.branchLock ?? new KeyedMutex(),
    restoreLock: runtime.restoreLock ?? new KeyedMutex(),
    pending: runtime.pending ?? new Map(),
  }
  const dispose = defineToolRuntime(state)
  return {
    dispose,
    pending: state.pending,
    branchLock: state.branchLock,
    restoreLock: state.restoreLock,
  }
}
