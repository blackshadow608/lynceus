// The drawer can close while a check runs. Its caller decides when to repaint.
export function createHealthCheck(request, repaint) {
  let running = false, report = null;
  return {
    get running() { return running; },
    get report() { return report; },
    clear() { report = null; },
    async run() {
      if (running) return;
      running = true;
      try {
        repaint();
        report = await request();
      } catch {
        report = { error: true };
      } finally {
        running = false;
        repaint();
      }
    },
  };
}
