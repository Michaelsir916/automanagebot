// One timer for every background task. Tasks run one at a time, so they can
// never overlap, and a failing task is logged and simply retried next turn.
const tasks = [];
let timer = null;
let stopped = false;

function every(name, intervalMs, fn, delayMs = 0) {
  tasks.push({ name, intervalMs, fn, next: Date.now() + delayMs });
  if (!timer) schedule();
}

function schedule() {
  if (stopped || timer || tasks.length === 0) return;
  const wait = Math.max(1000, Math.min(...tasks.map(t => t.next)) - Date.now());
  timer = setTimeout(runDue, wait);
  timer.unref();
}

async function runDue() {
  timer = null;
  const now = Date.now();
  for (const task of tasks) {
    if (task.next > now) continue;
    try {
      await task.fn();
    } catch (err) {
      console.error(`[${task.name}] failed:`, err.message);
    }
    task.next = Date.now() + task.intervalMs;
  }
  schedule();
}

function stop() {
  stopped = true;
  clearTimeout(timer);
  timer = null;
}

module.exports = { every, stop };
