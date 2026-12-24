import API from '../api/axios';

const delay = (milliseconds) => new Promise(resolve => setTimeout(resolve, milliseconds));

export const createQueryExecutionId = () => crypto.randomUUID();

export const cancelQueryJob = (jobId) => (
  API.post(`/query-jobs/${encodeURIComponent(jobId)}/cancel`)
);

export const cancelQueryExecution = (executionId) => (
  API.post(`/query-jobs/executions/${encodeURIComponent(executionId)}/cancel`)
);

export const isQueryCancellationError = (error) => {
  if (error?.isQueryCancelled) return true;
  const details = [
    error?.response?.data?.reason,
    error?.response?.data?.message,
    error?.response?.data?.error,
    error?.message,
  ].filter(Boolean).join(' ');
  return /cancel|interrupt/i.test(details);
};

export const isBackgroundQuery = (query) => {
  let clean = String(query || '').trimStart();
  while (clean) {
    if (clean.startsWith('--') || clean.startsWith('#') || clean.startsWith('//')) {
      const lineEnd = clean.indexOf('\n');
      clean = lineEnd === -1 ? '' : clean.slice(lineEnd + 1).trimStart();
    } else if (clean.startsWith('/*')) {
      const commentEnd = clean.indexOf('*/', 2);
      if (commentEnd === -1) return false;
      clean = clean.slice(commentEnd + 2).trimStart();
    } else {
      break;
    }
  }
  return /^(SELECT|WITH|SHOW|EXPLAIN|DESC|DESCRIBE|VALUES|CALL|EXEC(?:UTE)?|DO|BEGIN|DECLARE)\b/i.test(clean)
    || /^db\.(?:getCollection\(['"][^'"]+['"]\)|[a-zA-Z0-9_-]+)\.(?:find|findOne|countDocuments|count|aggregate|distinct)\s*\(/i.test(clean)
    || /^\{[\s\S]*\}$/.test(clean);
};

export const executeQueryJob = async (endpoint, payload, { onQueued, onStatus } = {}) => {
  const [path, search] = endpoint.split('?');
  const submitUrl = `${path}/jobs${search ? `?${search}` : ''}`;
  const submitted = await API.post(submitUrl, payload);
  const jobId = submitted.data?.jobId;
  if (!jobId) throw new Error('The server did not return a background query ID.');
  onQueued?.(jobId, submitted.data?.queryExecutionId || payload.queryExecutionId);

  let interval = 1000;
  while (true) {
    await delay(interval);
    const response = await API.get(`/query-jobs/${encodeURIComponent(jobId)}`);
    const job = response.data;
    onStatus?.(job);
    if (job.status === 'succeeded') return { data: job.result, status: 200 };
    if (job.status === 'failed' || job.status === 'cancelled') {
      const errorData = job.error || { message: 'Query cancelled.' };
      const error = new Error(errorData.message || errorData.error || 'Query failed.');
      error.response = { status: 400, data: errorData };
      error.isQueryCancelled = job.status === 'cancelled';
      throw error;
    }
    interval = Math.min(Math.round(interval * 1.25), 5000);
  }
};
