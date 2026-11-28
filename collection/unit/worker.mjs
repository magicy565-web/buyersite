import { KnowledgeError, requireText } from '../agent/contracts.mjs';

function boundedInteger(value, label, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new KnowledgeError(
      'JOB_INVALID_INPUT',
      `${label} must be between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

function errorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
    ? error.code
    : 'JOB_EXECUTION_FAILED';
}

async function settledWithin(promise, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute one tenant's durable queue through a fresh unit for every attempt.
 * The unit must apply writeGuard inside every transaction that mutates knowledge.
 * The optional AbortSignal lets adapters stop IO promptly; fencing also protects
 * writes from adapters that cannot abort an already issued request.
 */
export function createUnitWorker({ jobs, createUnit, workerId, leaseMs = 60_000, pollMs = 1000 }) {
  workerId = requireText(workerId, 'workerId', 200);
  boundedInteger(leaseMs, 'leaseMs', 1000, 600_000);
  boundedInteger(pollMs, 'pollMs', 10, 60_000);
  if (
    typeof createUnit !== 'function' ||
    !jobs ||
    [
      'claim',
      'renew',
      'assertLease',
      'complete',
      'fail',
      'getJob',
      'updateProgress',
      'enqueueDue',
    ].some((method) => typeof jobs[method] !== 'function')
  ) {
    throw new KnowledgeError(
      'JOB_INVALID_INPUT',
      'A job store and synchronous unit factory are required',
    );
  }

  let started = false;
  let stopped = false;
  let pollTimer;
  let inFlight = null;
  let active = null;
  let lastErrorCode = null;

  function loseLease(attempt) {
    attempt.leaseLost = true;
    clearInterval(attempt.heartbeat);
    attempt.controller.abort();
  }

  async function execute() {
    if (stopped) return null;
    jobs.enqueueDue();
    const claimed = jobs.claim({ workerId, leaseMs });
    if (!claimed) return null;
    const { token, ...job } = claimed;
    const lease = { id: job.id, token };
    const attempt = { lease, controller: new AbortController(), leaseLost: false, heartbeat: null };
    active = attempt;
    let unit;
    let result;
    let failure;
    const writeGuard = () => {
      if (attempt.leaseLost) {
        throw new KnowledgeError(
          'JOB_LEASE_LOST',
          'This worker no longer owns the active job lease',
        );
      }
      return jobs.assertLease(lease);
    };
    const progress = (value) => {
      writeGuard();
      return jobs.updateProgress({ ...lease, progress: value });
    };

    attempt.heartbeat = setInterval(
      () => {
        try {
          jobs.renew({ ...lease, leaseMs });
        } catch (error) {
          lastErrorCode = errorCode(error);
          loseLease(attempt);
        }
      },
      Math.max(250, Math.floor(leaseMs / 3)),
    );
    attempt.heartbeat.unref();

    try {
      unit = createUnit({ writeGuard });
      if (!unit || typeof unit.executeJob !== 'function' || typeof unit.close !== 'function') {
        throw new KnowledgeError('JOB_INVALID_UNIT', 'The unit must provide executeJob and close');
      }
      writeGuard();
      result = await unit.executeJob(job, { progress, signal: attempt.controller.signal });
    } catch (error) {
      failure = error;
    } finally {
      try {
        if (typeof unit?.close === 'function') await unit.close();
      } catch (error) {
        failure ??= error;
      }
      clearInterval(attempt.heartbeat);
      attempt.controller.abort();
    }

    try {
      // A cancelled or replaced attempt can observe the current public state,
      // but it must never turn that state into success or a fresh retry.
      if (attempt.leaseLost) return jobs.getJob(job.id);
      writeGuard();
      if (failure) {
        lastErrorCode = errorCode(failure);
        return jobs.fail({ ...lease, errorCode: lastErrorCode });
      }
      lastErrorCode = null;
      return jobs.complete({ ...lease, result: result ?? {} });
    } catch (error) {
      if (error?.code === 'JOB_LEASE_LOST') {
        loseLease(attempt);
        return jobs.getJob(job.id);
      }
      // Invalid or oversized results are ordinary failed attempts as well.
      lastErrorCode = errorCode(error);
      return jobs.fail({ ...lease, errorCode: lastErrorCode });
    } finally {
      if (active === attempt) active = null;
    }
  }

  function runOnce() {
    if (stopped) return Promise.resolve(null);
    if (inFlight) return inFlight;
    inFlight = Promise.resolve()
      .then(execute)
      .catch((error) => {
        lastErrorCode = errorCode(error);
        throw new KnowledgeError(lastErrorCode, 'The worker could not finish its queue operation');
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  async function tick() {
    if (!started || stopped) return;
    try {
      await runOnce();
    } catch {
      // The durable queue retains the attempt; status exposes only a safe code.
    } finally {
      if (started && !stopped) pollTimer = setTimeout(tick, pollMs);
    }
  }

  function start() {
    if (stopped)
      throw new KnowledgeError('JOB_WORKER_STOPPED', 'Create a new worker after shutdown');
    if (!started) {
      started = true;
      pollTimer = setTimeout(tick, 0);
    }
    return api;
  }

  function relinquishActive() {
    if (!active) return;
    const attempt = active;
    loseLease(attempt);
    try {
      jobs.fail({ ...attempt.lease, errorCode: 'JOB_WORKER_STOPPED', retryDelayMs: 0 });
    } catch (error) {
      // A different owner, cancellation or expiry has already fenced us. If the
      // queue is unavailable, stopping renewal also bounds ownership by the TTL.
      lastErrorCode = errorCode(error);
    }
  }

  async function stop({ wait = true, timeoutMs = 30_000 } = {}) {
    if (typeof wait !== 'boolean') {
      throw new KnowledgeError('JOB_INVALID_INPUT', 'wait must be a boolean');
    }
    boundedInteger(timeoutMs, 'timeoutMs', 0, 300_000);
    stopped = true;
    started = false;
    clearTimeout(pollTimer);
    const pending = inFlight;
    if (pending && (!wait || !(await settledWithin(pending, timeoutMs)))) relinquishActive();
    // Observe a detached attempt so bounded shutdown never leaks a rejection.
    if (pending) void pending.catch(() => {});
    return { stopped: true, active: Boolean(inFlight) };
  }

  const api = {
    runOnce,
    start,
    stop,
    status: () => ({
      running: started && !stopped,
      active_job_id: active?.lease.id ?? null,
      last_error_code: lastErrorCode,
    }),
  };
  return api;
}
