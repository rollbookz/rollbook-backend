/**
 * A polling loop that can be stopped cleanly.
 *
 * It runs `pass`, waits `intervalMs`, and repeats. `stop()` cancels the next
 * pass and resolves once the pass in progress (if any) has finished, so a
 * shutdown never cuts a keeper transaction or a webhook delivery in half.
 */
export class PollLoop {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private current: Promise<unknown> | undefined;

  constructor(
    private readonly pass: () => Promise<unknown>,
    private readonly intervalMs: number,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.run();
  }

  private async run(): Promise<void> {
    if (this.stopped) return;
    this.current = this.pass().catch(() => undefined);
    await this.current;
    this.current = undefined;
    // Checked again here: stop() may have been called during the pass.
    if (!this.stopped) this.timer = setTimeout(() => void this.run(), this.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.current;
  }
}
