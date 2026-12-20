// Extra program globals for timeout tests (RuntimeOptions.globalsModule): block(ms) holds the thread in one
// synchronous host call, as a slow capability would, so PsychoScript's own timer cannot stop it.
export default {
  block(ms: number): number {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Busy-wait on purpose.
    }
    return ms;
  },
};
