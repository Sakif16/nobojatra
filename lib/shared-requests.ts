/**
 * One request for everyone asking the same thing at the same moment.
 *
 * A caller who gives up stops waiting at once. The request itself is only
 * cancelled when nobody is waiting for it any more.
 */
export function createSharedRequests<T>() {
  const running = new Map<string, { answer: Promise<T>; controller: AbortController; waiting: number }>();

  return function share(key: string, start: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);

    let request = running.get(key);
    if (!request) {
      const controller = new AbortController();
      request = { answer: start(controller.signal), controller, waiting: 0 };
      running.set(key, request);
      const started = request;
      const finish = () => {
        if (running.get(key) === started) running.delete(key);
      };
      request.answer.then(finish, finish);
    }

    const { answer, controller } = request;
    const joined = request;
    joined.waiting += 1;

    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        joined.waiting -= 1;
        if (joined.waiting === 0) {
          // Someone who asks from now on starts again.
          if (running.get(key) === joined) running.delete(key);
          controller.abort();
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      answer.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
    });
  };
}
