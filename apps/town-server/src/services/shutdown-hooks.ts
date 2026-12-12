/**
 * Shutdown that reports itself and cannot hang forever.
 *
 * Measured on x79: every `systemctl restart ai-town-os` logged
 * `State 'stop-sigterm' timed out. Killing.` and then `status=9/KILL`, and
 * `/var/log/ai-town-os.log` held no shutdown line at all. The handler awaited nine subsystems
 * in sequence with no timeout and no logging, so whichever one wedged was unidentifiable —
 * and the process could only be stopped by force.
 *
 * Three properties now:
 *   * every step is named in the log, so a hang names itself;
 *   * every step is bounded, so one wedged subsystem cannot block the rest;
 *   * the whole walk has a deadline shorter than the unit's `TimeoutStopSec=25`, so the
 *     process exits on its own instead of being SIGKILLed.
 *
 * Lives outside `index.ts` because the entry file is wiring only, and it is cleaner to test.
 */

/** The subsystems a stop has to close. Everything optional, so a test can pass a subset. */
export interface ShutdownTargets {
  readonly closeHttp: () => Promise<unknown>;
  /** Synchronous `stop()` calls: notifiers, tickers, pollers. */
  readonly stopLoops: () => void;
  readonly stopEventQueue: () => Promise<unknown>;
  readonly shutdownSupervisor: () => Promise<unknown>;
  readonly closeInternalProxy?: () => Promise<unknown>;
  readonly endPool: () => Promise<unknown>;
}

export interface ShutdownOptions {
  /** Per-step ceiling. A wedged subsystem is reported and skipped. */
  readonly stepBudgetMs?: number;
  /** Whole-walk ceiling; must stay below the service unit's `TimeoutStopSec`. */
  readonly deadlineMs?: number;
  /** Where the step lines go. `console.log` by default, one JSON object per line. */
  readonly log?: (line: string) => void;
  /** Called instead of `process.exit`, so a test can observe the decision. */
  readonly exit?: (code: number) => void;
}

/** Installs SIGTERM/SIGINT handlers that run one bounded, logged shutdown. */
export function installShutdownHandlers(
  targets: ShutdownTargets,
  options: ShutdownOptions = {},
): { shutdown: () => Promise<void> } {
  const stepBudgetMs = options.stepBudgetMs ?? 4_000;
  const deadlineMs = options.deadlineMs ?? 20_000;
  const log = options.log ?? ((line: string) => console.log(line));
  const exit = options.exit ?? ((code: number) => process.exit(code));

  let shuttingDown = false;
  const emit = (payload: Record<string, unknown>): void => {
    log(JSON.stringify(payload));
  };

  const step = async (
    label: string,
    run: () => unknown,
    budgetMs = stepBudgetMs,
  ): Promise<void> => {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        Promise.resolve().then(() => run()),
        new Promise<void>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${label} did not finish within ${String(budgetMs)}ms`)),
            budgetMs,
          );
          timer.unref();
        }),
      ]);
      emit({ msg: 'shutdown step ok', label, ms: Date.now() - startedAt });
    } catch (err) {
      emit({
        msg: 'shutdown step failed',
        label,
        ms: Date.now() - startedAt,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const shutdown = async (): Promise<void> => {
    // systemd may deliver the signal more than once; a second delivery must not restart the walk.
    if (shuttingDown) return;
    shuttingDown = true;
    emit({ msg: 'shutdown begin' });

    await step('http', targets.closeHttp);
    await step('loops', targets.stopLoops);
    await step('eventQueue', targets.stopEventQueue, 6_000);
    await step('supervisor', targets.shutdownSupervisor, 6_000);
    if (targets.closeInternalProxy) {
      await step('internalProxy', targets.closeInternalProxy);
    }
    await step('pool', targets.endPool);
    emit({ msg: 'shutdown complete' });
  };

  const stopAndExit = (): void => {
    const deadline = setTimeout(() => {
      emit({ msg: 'shutdown deadline reached, exiting hard' });
      exit(1);
    }, deadlineMs);
    deadline.unref();
    void shutdown().then(
      () => exit(0),
      (err: unknown) => {
        emit({
          msg: 'shutdown threw',
          reason: err instanceof Error ? err.message : String(err),
        });
        exit(1);
      },
    );
  };

  process.once('SIGINT', stopAndExit);
  process.once('SIGTERM', stopAndExit);
  return { shutdown };
}
