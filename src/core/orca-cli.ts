import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_MAX_CONCURRENCY = 3
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000
export const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024
export const DEFAULT_FALLBACK_DIRS: readonly string[] = [
  '/opt/homebrew/bin',
  '/usr/local/bin'
]

const FORCE_KILL_GRACE_MS = 250

export const READ_ONLY_GIT_ENV_OVERRIDES = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: 'false',
  GIT_ALLOW_PROTOCOL: ''
} as const

export const READ_ONLY_GIT_PREFIX_ARGS: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0'
]

export type CliErrorCode = 'timeout' | 'aborted' | 'enoent' | 'exec_failed'

export interface CliErrorDetails {
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode?: number | null
  readonly signal?: NodeJS.Signals | null
  readonly stdout?: string
  readonly stderr?: string
  readonly durationMs?: number
  readonly cause?: unknown
}

export class CliError extends Error {
  readonly code: CliErrorCode
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number

  constructor(code: CliErrorCode, message: string, details: CliErrorDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'CliError'
    this.code = code
    this.command = details.command
    this.args = details.args
    this.exitCode = details.exitCode ?? null
    this.signal = details.signal ?? null
    this.stdout = details.stdout ?? ''
    this.stderr = details.stderr ?? ''
    this.durationMs = details.durationMs ?? 0
  }
}

export interface RunCommandOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxBufferBytes?: number
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly fallbackDirs?: readonly string[]
}

export interface RunCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly durationMs: number
  readonly commandUsed: string
}

export interface CliRunnerOptions {
  readonly pool?: SubprocessPool
  readonly maxConcurrency?: number
  readonly timeoutMs?: number
  readonly maxBufferBytes?: number
  readonly fallbackDirs?: readonly string[]
}

export interface CliRunner {
  readonly pool: SubprocessPool
  runCommand(
    command: string,
    args?: readonly string[],
    options?: RunCommandOptions
  ): Promise<RunCommandResult>
  runOrcaJson<T>(args: readonly string[], options?: RunCommandOptions): Promise<T>
  runReadOnlyGit(
    cwd: string,
    args: readonly string[],
    options?: RunCommandOptions
  ): Promise<RunCommandResult>
}

interface QueueEntry {
  start(): void
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

/**
 * Lightweight FIFO concurrency limiter for short-lived subprocesses.
 * Supports cancelling queued entries via AbortSignal before they launch.
 */
export class SubprocessPool {
  readonly maxConcurrency: number
  private active = 0
  private readonly queue: QueueEntry[] = []

  constructor(maxConcurrency: number = DEFAULT_MAX_CONCURRENCY) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError(`maxConcurrency must be a positive integer, got ${maxConcurrency}`)
    }
    this.maxConcurrency = maxConcurrency
  }

  get activeCount(): number {
    return this.active
  }

  get pendingCount(): number {
    return this.queue.length
  }

  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError('', [], signal.reason))
    }

    return new Promise<T>((resolve, reject) => {
      const execute = (): void => {
        this.active += 1
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1
            this.drain()
          })
      }

      if (this.active < this.maxConcurrency) {
        execute()
        return
      }

      const entry: QueueEntry = {
        start: execute,
        signal,
        onAbort: signal
          ? () => {
              const idx = this.queue.indexOf(entry)
              if (idx !== -1) {
                this.queue.splice(idx, 1)
                reject(makeAbortError('', [], signal.reason))
              }
            }
          : undefined
      }

      if (signal && entry.onAbort) {
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      this.queue.push(entry)
    })
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const entry = this.queue.shift()
      if (!entry) {
        return
      }
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      if (entry.signal?.aborted) {
        continue
      }
      entry.start()
    }
  }
}

export const GLOBAL_SUBPROCESS_POOL = new SubprocessPool(DEFAULT_MAX_CONCURRENCY)

export function resolveOrcaCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ORCA_CLI_COMMAND?.trim()
  return configured ? configured : 'orca'
}

export function buildReadOnlyGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ...READ_ONLY_GIT_ENV_OVERRIDES
  }
}

export function buildReadOnlyGitArgs(args: readonly string[]): string[] {
  return [...READ_ONLY_GIT_PREFIX_ARGS, ...args]
}

export function createCliRunner(options: CliRunnerOptions = {}): CliRunner {
  const pool =
    options.pool ??
    (options.maxConcurrency !== undefined
      ? new SubprocessPool(options.maxConcurrency)
      : GLOBAL_SUBPROCESS_POOL)
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const defaultMaxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  const defaultFallbackDirs = options.fallbackDirs ?? DEFAULT_FALLBACK_DIRS

  const run = (
    command: string,
    args: readonly string[] = [],
    runOptions: RunCommandOptions = {}
  ): Promise<RunCommandResult> => {
    const signal = runOptions.signal
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(command, args, signal.reason))
    }

    const effectiveOptions: RequiredExecConfig = {
      cwd: runOptions.cwd,
      env: runOptions.env,
      signal,
      timeoutMs: runOptions.timeoutMs ?? defaultTimeoutMs,
      maxBufferBytes: runOptions.maxBufferBytes ?? defaultMaxBufferBytes,
      fallbackDirs: runOptions.fallbackDirs ?? defaultFallbackDirs
    }

    return pool.run(async () => {
      const startedAt = Date.now()
      try {
        return await execFileOnce(command, args, effectiveOptions, startedAt)
      } catch (err) {
        if (
          err instanceof CliError &&
          err.code === 'enoent' &&
          !effectiveOptions.signal?.aborted &&
          isBareCommand(command)
        ) {
          const fallbackPath = await findExecutableInDirs(command, effectiveOptions.fallbackDirs)
          if (fallbackPath) {
            return await execFileOnce(fallbackPath, args, effectiveOptions, startedAt)
          }
        }
        throw err
      }
    }, signal)
  }

  const runOrcaJson = async <T>(
    args: readonly string[],
    runOptions: RunCommandOptions = {}
  ): Promise<T> => {
    const command = resolveOrcaCommand(runOptions.env)
    const result = await run(command, args, runOptions)
    try {
      return JSON.parse(result.stdout) as T
    } catch (err) {
      throw new CliError('exec_failed', `Failed to parse JSON output from ${result.commandUsed}`, {
        command: result.commandUsed,
        args,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        cause: err
      })
    }
  }

  const runReadOnlyGit = (
    cwd: string,
    args: readonly string[],
    runOptions: RunCommandOptions = {}
  ): Promise<RunCommandResult> => {
    return run('git', buildReadOnlyGitArgs(args), {
      ...runOptions,
      cwd,
      env: buildReadOnlyGitEnv(runOptions.env)
    })
  }

  return {
    pool,
    runCommand: run,
    runOrcaJson,
    runReadOnlyGit
  }
}

const defaultCliRunner = createCliRunner({ pool: GLOBAL_SUBPROCESS_POOL })

export const runCommand = defaultCliRunner.runCommand
export const runOrcaJson = defaultCliRunner.runOrcaJson
export const runReadOnlyGit = defaultCliRunner.runReadOnlyGit

interface RequiredExecConfig {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly maxBufferBytes: number
  readonly fallbackDirs: readonly string[]
}

function isBareCommand(command: string): boolean {
  return command.length > 0 && !command.includes('/') && !command.includes('\\')
}

async function findExecutableInDirs(
  command: string,
  dirs: readonly string[]
): Promise<string | null> {
  for (const dir of dirs) {
    if (!dir) {
      continue
    }
    const candidate = path.join(dir, command)
    try {
      const info = await stat(candidate)
      if (!info.isFile()) {
        continue
      }
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Try next fallback directory.
    }
  }
  return null
}

function makeAbortError(
  command: string,
  args: readonly string[],
  reason: unknown,
  durationMs: number = 0
): CliError {
  const detail = reason instanceof Error ? reason.message : reason ? String(reason) : 'aborted'
  return new CliError(
    'aborted',
    command ? `Command ${command} aborted: ${detail}` : `Subprocess aborted: ${detail}`,
    {
      command,
      args,
      durationMs,
      cause: reason
    }
  )
}

function execFileOnce(
  command: string,
  args: readonly string[],
  config: RequiredExecConfig,
  startedAt: number
): Promise<RunCommandResult> {
  if (config.signal?.aborted) {
    return Promise.reject(makeAbortError(command, args, config.signal.reason, Date.now() - startedAt))
  }

  return new Promise<RunCommandResult>((resolve, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined

    const execOptions: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      maxBuffer: config.maxBufferBytes,
      windowsHide: true,
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      ...(config.env !== undefined ? { env: config.env } : {})
    }

    let child: ReturnType<typeof execFile> | undefined

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      if (forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer)
        forceKillTimer = undefined
      }
      if (config.signal) {
        config.signal.removeEventListener('abort', onAbort)
      }
    }

    const terminateChild = (): void => {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        return
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Process already exited.
        return
      }
      forceKillTimer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL')
          } catch {
            // Best-effort forced termination.
          }
        }
      }, FORCE_KILL_GRACE_MS)
      forceKillTimer.unref()
    }

    const onAbort = (): void => {
      if (settled || aborted) {
        return
      }
      aborted = true
      terminateChild()
    }

    const onTimeout = (): void => {
      if (settled || timedOut) {
        return
      }
      timedOut = true
      terminateChild()
    }

    if (config.signal) {
      config.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (config.timeoutMs > 0 && Number.isFinite(config.timeoutMs)) {
      timeoutTimer = setTimeout(onTimeout, config.timeoutMs)
      timeoutTimer.unref()
    }

    try {
      child = execFile(command, [...args], execOptions, (err, stdout, stderr) => {
        if (settled) {
          return
        }
        settled = true
        cleanup()

        const durationMs = Date.now() - startedAt
        const out = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const errOut = typeof stderr === 'string' ? stderr : String(stderr ?? '')

        if (!err) {
          resolve({
            stdout: out,
            stderr: errOut,
            exitCode: 0,
            durationMs,
            commandUsed: command
          })
          return
        }

        const nodeErr = err as NodeJS.ErrnoException & {
          code?: string | number | null
          signal?: NodeJS.Signals | null
        }

        if (aborted) {
          reject(makeAbortError(command, args, config.signal?.reason, durationMs))
          return
        }

        if (timedOut) {
          reject(
            new CliError(
              'timeout',
              `Command ${command} timed out after ${config.timeoutMs}ms`,
              {
                command,
                args,
                signal: nodeErr.signal ?? null,
                stdout: out,
                stderr: errOut,
                durationMs,
                cause: err
              }
            )
          )
          return
        }

        if (nodeErr.code === 'ENOENT') {
          reject(
            new CliError('enoent', `Command not found: ${command}`, {
              command,
              args,
              stdout: out,
              stderr: errOut,
              durationMs,
              cause: err
            })
          )
          return
        }

        if (nodeErr.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(
            new CliError(
              'exec_failed',
              `Command ${command} exceeded maxBuffer limit (${config.maxBufferBytes} bytes)`,
              {
                command,
                args,
                signal: nodeErr.signal ?? null,
                stdout: out,
                stderr: errOut,
                durationMs,
                cause: err
              }
            )
          )
          return
        }

        const exitCode = typeof nodeErr.code === 'number' ? nodeErr.code : null
        reject(
          new CliError(
            'exec_failed',
            err.message || `Command ${command} failed`,
            {
              command,
              args,
              exitCode,
              signal: nodeErr.signal ?? null,
              stdout: out,
              stderr: errOut,
              durationMs,
              cause: err
            }
          )
        )
      })
    } catch (syncErr) {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(
        new CliError(
          'exec_failed',
          syncErr instanceof Error ? syncErr.message : String(syncErr),
          {
            command,
            args,
            durationMs: Date.now() - startedAt,
            cause: syncErr
          }
        )
      )
    }
  })
}
