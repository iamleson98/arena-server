/** Lets timers, I/O and page requests run between two synchronous units of work. */
export const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
