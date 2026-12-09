const test = require('node:test');
const assert = require('node:assert');
const helpers = require('./helpers');

helpers.setup();
const { createRecent } = require('../src/utils/recent');
const { rateLimit } = require('../src/utils/rateLimit');
const scheduler = require('../src/jobs/scheduler');

test('recent: remembers inside the window, forgets, and never exceeds its cap', () => {
  const r = createRecent(60 * 1000, 3);
  r.mark('a');
  assert.ok(r.has('a'));
  r.forget('a');
  assert.ok(!r.has('a'));
  ['a', 'b', 'c', 'd'].forEach(k => r.mark(k));
  assert.ok(!r.has('a'), 'oldest entry was dropped');
  assert.ok(r.has('b') && r.has('c') && r.has('d'));
});

function run(limiter, ctx) {
  let passed = false;
  limiter(ctx, () => { passed = true; });
  return passed;
}

test('rateLimit: blocks a flooding user, never blocks payments or other users', () => {
  const limiter = rateLimit({ max: 3, windowMs: 60 * 1000 });
  const msg = id => ({ updateType: 'message', from: { id }, message: { text: 'hi' } });
  const results = [1, 2, 3, 4, 5].map(() => run(limiter, msg(10)));
  assert.deepStrictEqual(results, [true, true, true, false, false]);
  assert.ok(run(limiter, msg(11)), 'other users are unaffected');
  assert.ok(run(limiter, { updateType: 'message', from: { id: 10 }, message: { successful_payment: {} } }));
  assert.ok(run(limiter, { updateType: 'pre_checkout_query', from: { id: 10 } }));
  assert.ok(run(limiter, { updateType: 'chat_join_request', from: { id: 10 } }));
});

test('rateLimit: answers a flooding button tap so the spinner stops', () => {
  const limiter = rateLimit({ max: 1, windowMs: 60 * 1000 });
  const answers = [];
  const tap = { updateType: 'callback_query', from: { id: 20 }, callbackQuery: { id: 'q1' },
    telegram: { answerCbQuery: id => { answers.push(id); return Promise.resolve(); } } };
  assert.ok(run(limiter, tap));
  assert.ok(!run(limiter, tap));
  assert.deepStrictEqual(answers, ['q1']);
});

test('scheduler: tasks run one at a time, a failing task does not stop the others', async () => {
  const log = [];
  let active = 0;
  let overlap = false;
  const task = name => async () => {
    active += 1; overlap = overlap || active > 1;
    log.push(name);
    await new Promise(r => setTimeout(r, 30));
    active -= 1;
    if (name === 'bad') throw new Error('x');
  };
  const origError = console.error;
  console.error = () => {};
  scheduler.every('bad', 60 * 1000, task('bad'));
  scheduler.every('good', 60 * 1000, task('good'));
  await new Promise(r => setTimeout(r, 1400));
  console.error = origError;
  scheduler.stop();
  assert.deepStrictEqual(log, ['bad', 'good']);
  assert.strictEqual(overlap, false);
});
