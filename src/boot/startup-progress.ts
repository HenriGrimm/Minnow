/** The splash is the document's existing loader, never a second window. */
export function showStartupProgress() {
  const read = window.minnow?.diagnostics?.getStartupTimings;
  const status = document.getElementById('appLoaderStatus');
  const track = document.getElementById('appLoaderSteps');
  if (!read || !status || !track) return;
  track.hidden = false;
  let step = 0;
  function advance(next: number, message: string) {
    if (next <= step || !status || !track || document.getElementById('appLoaderRetry')
      || document.documentElement.classList.contains('app-ready')) return;
    step = next;
    status.textContent = message;
    track.style.setProperty('--step', String(step));
  }
  advance(1, 'Starting Minnow…');
  async function update() {
    const rows = await read!().catch(() => []);
    if (step >= 4 || !status?.isConnected || document.getElementById('appLoaderRetry')) return;
    if (rows.some(row => row.label === 'Session store checked')) advance(3, 'Starting local services…');
    else if (rows.some(row => row.label === 'Full session check started')) advance(2, 'Checking chat history…');
    else if (rows.some(row => row.label === 'Reusing recent session check')) advance(2, 'Opening chat history…');
    window.setTimeout(update, 450);
  }
  void update();
  return {
    hostReady: () => advance(4, 'Loading conversations…'),
    sessionsReady: () => advance(5, 'Opening workspace…'),
  };
}
