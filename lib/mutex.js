/**
 * A promise-chain mutex: tasks passed to the returned function run one at a time, in call order.
 * A rejected task does not break the chain.
 */
export function createMutex() {
  let tail = Promise.resolve();
  return function withLock(task) {
    const result = tail.then(task);
    tail = result.catch(() => {});
    return result;
  };
}
