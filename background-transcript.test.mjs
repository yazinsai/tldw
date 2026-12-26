import test from 'node:test';
import assert from 'node:assert/strict';

let onMessage = null;
let keepAlives = 0;

globalThis.chrome = {
  runtime: {
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    onMessage: { addListener(fn) { onMessage = fn; } },
    sendMessage: async () => {},
    async getPlatformInfo() { keepAlives += 1; return {}; }
  },
  storage: {
    local: {
      async get(query) {
        return query && typeof query === 'object' && !Array.isArray(query)
          ? { ...query, clipscriptApiKey: 'csk_live_test', aiApiKey: 'test' }
          : {};
      },
      async set() {},
      async remove() {}
    }
  },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {} },
  tabs: { async sendMessage() {} }
};

await import('./background.js');

// Runs one summary request against a fake Clipscript, moving a mocked clock.
async function summarize(t, clipscript) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const started = Date.now();
  const calls = [];
  keepAlives = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (!String(url).startsWith('https://clipscript.uk/')) return new Response('nope', { status: 500 });
    const seconds = (Date.now() - started) / 1000;
    calls.push({ seconds, method: init.method || 'GET' });
    return clipscript(seconds, init.method || 'GET', calls);
  });

  let settled = false;
  const result = new Promise(resolve => {
    onMessage({ action: 'GET_SUMMARY', videoId: 'jNQXAC9IVRw', videoTitle: 'x' }, {}, resolve);
  }).then(value => { settled = true; return value; });

  while (!settled) {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    if (!settled) t.mock.timers.tick(1000);
  }
  return { result: await result, calls, seconds: (Date.now() - started) / 1000 };
}

const job = status => Response.json({ id: 'job1', status, ...(status === 'complete' && { transcript: 'words' }) });

// The AI step fails on purpose here, so an AI error means the transcript arrived.
function gotTranscript(result) {
  return !/Clipscript|captions/i.test(result.error || '');
}

test('waits minutes for a long video within 10 requests a minute', async t => {
  const { result, calls } = await summarize(t, (seconds, method) =>
    job(method === 'POST' || seconds < 185 ? 'running' : 'complete'));
  assert.ok(gotTranscript(result), result.error);
  for (const { seconds } of calls) {
    const inMinute = calls.filter(c => c.seconds >= seconds && c.seconds < seconds + 60).length;
    assert.ok(inMinute <= 10, `${inMinute} requests in a minute`);
  }
});

test('a 429 waits for Retry-After and stays awake instead of giving up', async t => {
  const { result, calls } = await summarize(t, (seconds, method) => {
    if (seconds < 60) return Response.json({ error: 'concurrency_limit_reached' }, { status: 429, headers: { 'Retry-After': '60' } });
    return job(method === 'POST' ? 'queued' : 'complete');
  });
  assert.ok(gotTranscript(result), result.error);
  assert.deepEqual(calls.map(c => c.method), ['POST', 'POST', 'GET']);
  assert.ok(keepAlives >= 6);
});

test('gives up after ten minutes', async t => {
  const { result, seconds } = await summarize(t, () => job('running'));
  assert.match(result.error, /timed out/);
  assert.ok(seconds >= 600 && seconds < 630, `${seconds}s`);
});
