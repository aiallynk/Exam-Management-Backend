// On-demand worker lifecycle: start a worker process when its queues have
// work, stop it gracefully after a quiet period. All job state stays in
// Redis, so a stopped or crashed worker loses nothing.

const BULLMQ_DELAYED_SCORE_FACTOR = 4096;
const MAX_RESTART_BACKOFF_MS = 60_000;

// `active` counts as work on purpose: a crashed worker leaves its job there,
// and only a running worker can recover it as stalled. Delayed jobs (retry
// backoff, permit re-queue) are only promoted by a running worker too.
export const queuesHaveWork = async (queues, { horizonMs, now = Date.now() }) => {
  for (const queue of queues) {
    const counts = await queue.getJobCounts('waiting', 'prioritized', 'active', 'waiting-children');
    if (Object.values(counts).some((count) => count > 0)) return true;
    const client = await queue.client;
    const [, score] = await client.zrange(queue.toKey('delayed'), 0, 0, 'WITHSCORES');
    if (score !== undefined && Number(score) / BULLMQ_DELAYED_SCORE_FACTOR <= now + horizonMs) return true;
  }
  return false;
};

export const createWorkerSupervisor = ({
  groups,
  hasWork,
  startWorker,
  idleMs = 60_000,
  stopTimeoutMs = 15 * 60_000,
  shutdownTimeoutMs = 170_000,
  log = () => {},
  now = Date.now,
}) => {
  const states = groups.map((group) => ({
    group, child: null, lastBusyAt: 0, startedAt: 0, stoppingSince: null, failures: 0, retryAt: 0, exited: null,
  }));
  let shuttingDown = false;

  const start = (state) => {
    const { name } = state.group;
    const child = startWorker(state.group);
    state.child = child;
    state.startedAt = now();
    let settle;
    state.exited = new Promise((resolve) => { settle = resolve; });
    const onExit = (code, signal) => {
      if (state.child !== child) return;
      const expected = state.stoppingSince !== null;
      state.child = null;
      state.stoppingSince = null;
      if (expected || code === 0) {
        state.failures = 0;
        log('info', `${name} worker stopped`, { code, signal });
      } else {
        if (now() - state.startedAt > MAX_RESTART_BACKOFF_MS) state.failures = 0;
        state.failures += 1;
        const backoffMs = Math.min(MAX_RESTART_BACKOFF_MS, 1000 * 2 ** state.failures);
        state.retryAt = now() + backoffMs;
        log('error', `${name} worker exited unexpectedly; restarting in ${backoffMs}ms if work remains`, { code, signal });
      }
      settle();
    };
    child.once('exit', onExit);
    child.once('error', (error) => { log('error', `${name} worker process error: ${error.message}`); onExit(1, null); });
    log('info', `${name} worker started`, { pid: child.pid });
  };

  const stop = (state) => {
    state.stoppingSince = now();
    state.child.kill('SIGTERM');
  };

  const tickGroup = async (state) => {
    let busy;
    try {
      busy = await hasWork(state.group, idleMs);
    } catch (error) {
      // Unknown queue state (Redis unreachable): leave the worker as it is.
      log('warn', `${state.group.name} queue check failed: ${error.message}`);
      return;
    }
    if (shuttingDown) return;
    if (busy) {
      state.lastBusyAt = now();
      if (!state.child && now() >= state.retryAt) start(state);
    } else if (state.child && state.stoppingSince === null && now() - state.lastBusyAt >= idleMs) {
      log('info', `${state.group.name} worker idle for ${idleMs}ms; stopping`);
      stop(state);
    }
    if (state.child && state.stoppingSince !== null && now() - state.stoppingSince >= stopTimeoutMs) {
      log('error', `${state.group.name} worker did not stop in time; killing`);
      state.child.kill('SIGKILL');
    }
  };

  return {
    tick: () => Promise.all(states.map(tickGroup)),
    snapshot: () => Object.fromEntries(states.map((state) => {
      let status = 'idle';
      if (state.child) status = state.stoppingSince === null ? 'running' : 'stopping';
      else if (state.failures && now() < state.retryAt) status = 'backoff';
      return [state.group.name, status];
    })),
    shutdown: async () => {
      shuttingDown = true;
      await Promise.all(states.filter((state) => state.child).map(async (state) => {
        const { child, exited } = state;
        if (state.stoppingSince === null) stop(state);
        const timer = setTimeout(() => child.kill('SIGKILL'), shutdownTimeoutMs);
        await exited;
        clearTimeout(timer);
      }));
    },
  };
};
