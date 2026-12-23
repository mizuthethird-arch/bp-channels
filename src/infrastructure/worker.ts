/** Runs the tasks one after another, again and again. A task that fails does not stop the others. */
export function startWorker(tasks: (() => Promise<unknown>)[], everyMs: number, onError: (error: unknown) => void) {
  let isStopped = false;
  let timer: NodeJS.Timeout | undefined;

  async function run(): Promise<void> {
    for (const task of tasks) await task().catch(onError);
    if (!isStopped) timer = setTimeout(() => (running = run()), everyMs);
  }

  let running = run();
  return {
    async stop(): Promise<void> {
      isStopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
