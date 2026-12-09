// "Did this just happen?" memory with a hard size cap (oldest entries drop first).
function createRecent(windowMs, maxEntries = 2000) {
  const marks = new Map();
  return {
    has(key) {
      const at = marks.get(key);
      return at !== undefined && Date.now() - at < windowMs;
    },
    mark(key) {
      marks.delete(key);
      marks.set(key, Date.now());
      while (marks.size > maxEntries) marks.delete(marks.keys().next().value);
    },
    forget(key) {
      marks.delete(key);
    }
  };
}

module.exports = { createRecent };
