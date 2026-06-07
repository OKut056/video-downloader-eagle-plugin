const state = require('./state');

function ensureItemProcessKeys(queueItem) {
  if (!queueItem) return [];
  if (!Object.prototype.hasOwnProperty.call(queueItem, '_processKeys') || !Array.isArray(queueItem._processKeys)) {
    Object.defineProperty(queueItem, '_processKeys', {
      value: [],
      enumerable: false,
      configurable: true,
      writable: true
    });
  } else {
    const keys = queueItem._processKeys;
    Object.defineProperty(queueItem, '_processKeys', {
      value: keys,
      enumerable: false,
      configurable: true,
      writable: true
    });
  }
  return queueItem._processKeys;
}

function registerQueueProcess(queueItem, key, proc) {
  state.activeProcesses.set(key, proc);
  const keys = ensureItemProcessKeys(queueItem);
  if (!keys.includes(key)) keys.push(key);
  return key;
}

function unregisterQueueProcess(queueItem, key) {
  state.activeProcesses.delete(key);
  const keys = ensureItemProcessKeys(queueItem);
  const idx = keys.indexOf(key);
  if (idx >= 0) keys.splice(idx, 1);
}

function killQueueItemProcesses(queueItem, killProcess) {
  const keys = new Set([queueItem && queueItem.id, ...ensureItemProcessKeys(queueItem)]);
  keys.forEach((key) => {
    if (key === undefined || key === null) return;
    const proc = state.activeProcesses.get(key);
    state.activeProcesses.delete(key);
    if (proc && typeof killProcess === 'function') killProcess(proc);
  });
  ensureItemProcessKeys(queueItem).length = 0;
}

function clearQueueItemProcessKeys(queueItem) {
  ensureItemProcessKeys(queueItem).length = 0;
}

module.exports = {
  clearQueueItemProcessKeys,
  ensureItemProcessKeys,
  killQueueItemProcesses,
  registerQueueProcess,
  unregisterQueueProcess
};
