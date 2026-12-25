import { WORKER_SUPERVISOR_KEY_SUFFIX } from './queueNames.js';

export const supervisorKey = () => `${process.env.JOB_QUEUE_PREFIX || 'xamigo'}:${WORKER_SUPERVISOR_KEY_SUFFIX}`;

// Lets health checks tell "stopped because there is nothing to do" from
// "worker is missing".
export const readOnDemandWorkerState = async (client, group) => {
  const raw = await client.get(supervisorKey());
  if (!raw) return null;
  try {
    return JSON.parse(raw)?.groups?.[group] || null;
  } catch {
    return null;
  }
};
