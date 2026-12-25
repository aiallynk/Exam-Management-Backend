import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { createWorkerSupervisor, queuesHaveWork } from '../services/jobs/workerSupervisorService.js';
import { removeFinishedJob } from '../services/jobs/finishedJobCleanup.js';

const fakeChild = () => {
  const child = new EventEmitter();
  child.signals = [];
  child.kill = (signal) => child.signals.push(signal);
  return child;
};

const harness = () => {
  const state = { time: 1_000_000, busy: false, children: [] };
  state.supervisor = createWorkerSupervisor({
    groups: [{ name: 'knowledge' }],
    hasWork: async () => { if (state.fail) throw new Error('redis down'); return state.busy; },
    startWorker: () => { const child = fakeChild(); state.children.push(child); return child; },
    idleMs: 60_000,
    now: () => state.time,
  });
  state.advance = async (ms) => { state.time += ms; await state.supervisor.tick(); };
  return state;
};

test('starts one worker when work appears and stops it after 60s of inactivity', async () => {
  const h = harness();
  await h.advance(0);
  assert.equal(h.children.length, 0);

  h.busy = true;
  await h.advance(3000);
  await h.advance(3000);
  assert.equal(h.children.length, 1);

  h.busy = false;
  await h.advance(59_000);
  assert.deepEqual(h.children[0].signals, []);
  await h.advance(1000);
  await h.advance(1000);
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);

  h.children[0].emit('exit', 0, null);
  assert.equal(h.supervisor.snapshot().knowledge, 'idle');
});

test('work arriving while a worker drains starts a new one after it exits', async () => {
  const h = harness();
  h.busy = true;
  await h.advance(0);
  h.busy = false;
  await h.advance(60_000);
  h.busy = true;
  await h.advance(3000);
  assert.equal(h.children.length, 1);
  h.children[0].emit('exit', 0, null);
  await h.advance(3000);
  assert.equal(h.children.length, 2);
});

test('a crashed worker is restarted with backoff', async () => {
  const h = harness();
  h.busy = true;
  await h.advance(0);
  h.children[0].emit('exit', 1, null);
  assert.equal(h.supervisor.snapshot().knowledge, 'backoff');
  await h.advance(1000);
  assert.equal(h.children.length, 1);
  await h.advance(1500);
  assert.equal(h.children.length, 2);
});

test('an unreadable queue never stops a running worker', async () => {
  const h = harness();
  h.busy = true;
  await h.advance(0);
  h.fail = true;
  await h.advance(600_000);
  assert.deepEqual(h.children[0].signals, []);
});

test('shutdown signals workers and waits for them to exit', async () => {
  const h = harness();
  h.busy = true;
  await h.advance(0);
  const done = h.supervisor.shutdown();
  assert.deepEqual(h.children[0].signals, ['SIGTERM']);
  h.children[0].emit('exit', 0, null);
  await done;
});

// The tests below use a real Redis and are skipped when none is configured.
const redisUrl = process.env.TEST_REDIS_URL;

test('queue probe and finished-job cleanup against Redis', { skip: redisUrl ? false : 'TEST_REDIS_URL not set' }, async () => {
  const connection = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  const prefix = `xamigo-test-${process.pid}`;
  const queue = new Queue('probe', { connection, prefix });
  const busy = () => queuesHaveWork([queue], { horizonMs: 60_000 });
  const workerConnection = connection.duplicate();
  let worker;
  try {
    assert.equal(await busy(), false);

    await queue.add('job', {}, { jobId: 'prioritised', priority: 5 });
    assert.equal(await busy(), true, 'prioritized jobs are work');
    await queue.drain(true);

    await queue.add('job', {}, { jobId: 'later', delay: 3_600_000 });
    assert.equal(await busy(), false, 'a far-off delayed job lets the worker stop');
    await queue.add('job', {}, { jobId: 'soon', delay: 5000 });
    assert.equal(await busy(), true, 'a retry that is due soon keeps it running');
    await queue.drain(true);

    worker = new Worker('probe', async (job) => { if (job.data.fail) throw new Error('boom'); }, { connection: workerConnection, prefix });
    const finished = (event) => new Promise((resolve) => worker.once(event, resolve));
    let settled = finished('completed');
    await queue.add('job', {}, { jobId: 'done' });
    await settled;
    settled = finished('failed');
    await queue.add('job', { fail: true }, { jobId: 'broken' });
    await settled;
    await worker.close();

    assert.equal(await removeFinishedJob(queue, 'done'), false, 'completed jobs stay unless asked');
    assert.equal(await removeFinishedJob(queue, 'broken'), true);
    assert.equal(await removeFinishedJob(queue, 'done', { includeCompleted: true }), true);

    await queue.add('job', {}, { jobId: 'waiting' });
    assert.equal(await removeFinishedJob(queue, 'waiting', { includeCompleted: true }), false, 'queued work is never removed');
    await queue.add('job', {}, { jobId: 'waiting' });
    assert.equal((await queue.getJobCounts('waiting')).waiting, 1, 'concurrent submissions deduplicate');
  } finally {
    await worker?.close();
    await queue.obliterate({ force: true });
    await queue.close();
    workerConnection.disconnect();
    connection.disconnect();
  }
});
