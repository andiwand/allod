/**
 * Asks `ask` every so often until it answers something else than undefined; then tells
 * `onanswer` once, or `onerror` when asking failed. One question at a time: the server gives an
 * app's answer once, and knows nothing of it after. Returns what stops it, also while a question
 * is under way.
 */
export function poll<T>(
  ask: () => Promise<T | undefined>,
  onanswer: (answer: T) => void,
  onerror: (e: unknown) => void,
  every = 2000,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    timer = setTimeout(async () => {
      try {
        const answer = await ask();
        if (stopped) return;
        if (answer === undefined) next();
        else onanswer(answer);
      } catch (e) {
        if (!stopped) onerror(e);
      }
    }, every);
  };
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
