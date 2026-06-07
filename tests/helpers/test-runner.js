const fs = require('fs');
const path = require('path');

function assert(condition, message) {
  if (!condition) throw new Error(message || 'Assertion failed');
}

function equal(actual, expected, message) {
  if (actual !== expected) {
    throw new Error((message || 'Values differ') + '\n  expected: ' + expected + '\n  actual:   ' + actual);
  }
}

function includes(value, needle, message) {
  const haystack = String(value);
  if (!haystack.includes(needle)) {
    throw new Error((message || 'Missing expected text') + '\n  expected to include: ' + needle + '\n  actual: ' + haystack);
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeJson(filePath, value) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function createRunner() {
  const tests = [];
  return {
    test(name, fn) {
      tests.push({ name, fn });
    },
    async run() {
      const startedAt = Date.now();
      const results = [];
      let failed = 0;
      for (const item of tests) {
        const itemStartedAt = Date.now();
        try {
          await item.fn();
          const ms = Date.now() - itemStartedAt;
          results.push({ name: item.name, ok: true, ms });
          console.log('ok   ' + item.name + ' (' + ms + 'ms)');
        } catch (error) {
          failed += 1;
          const ms = Date.now() - itemStartedAt;
          results.push({ name: item.name, ok: false, ms, error: error.message });
          console.error('fail ' + item.name + ' (' + ms + 'ms)');
          console.error('     ' + error.message.replace(/\n/g, '\n     '));
        }
      }
      const summary = { ok: failed === 0, total: tests.length, failed, ms: Date.now() - startedAt, results };
      console.log('\n' + (summary.ok ? 'PASS' : 'FAIL') + ' ' + summary.total + ' test(s), ' + failed + ' failed, ' + summary.ms + 'ms');
      if (!summary.ok) process.exitCode = 1;
      return summary;
    }
  };
}

module.exports = {
  assert,
  equal,
  includes,
  ensureDir,
  writeJson,
  createRunner
};
