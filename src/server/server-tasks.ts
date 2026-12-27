/** A socket can close while its query or temporary table cleanup is still using the store. */
export class ServerTasks {
  private readonly pending = new Set<Promise<void>>();

  track(task: Promise<void>): void {
    this.pending.add(task);
    void task.then(() => this.pending.delete(task), (error: unknown) => {
      this.pending.delete(task);
      process.emitWarning(error instanceof Error ? error : new Error(String(error)));
    });
  }

  async drain(): Promise<void> {
    // A finishing request can start another task to release its session.
    while (this.pending.size > 0) await Promise.allSettled(this.pending);
  }
}
