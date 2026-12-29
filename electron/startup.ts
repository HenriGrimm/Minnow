/** Only fixed milestones cross into Settings. No paths, URLs or profile data. */
const backendStages = {
  bootstrap: 'Runtime modules loaded',
  layout: 'Data folders ready',
  verify: 'Full session check started',
  reopen: 'Reusing recent session check',
  sessions: 'Session store checked',
  workspace: 'Workspace path resolved',
  providers: 'Providers ready',
  indexes: 'Memory and Brain ready',
  integrations: 'Language servers and MCP ready',
  services: 'Servers and plugins ready',
  runtime: 'Runtime initialized',
  routes: 'Server modules loaded',
  listening: 'Local server listening',
  remote: 'Remote access settings checked',
};

export class StartupTimeline {
  private readonly entries = new Map<string, number>();

  mark(label: string): void {
    if (!this.entries.has(label)) this.entries.set(label, Math.round(process.uptime() * 1000));
  }

  backendStage(message: unknown): void {
    if (!message || typeof message !== 'object' || !('type' in message) || message.type !== 'startup'
      || !('stage' in message) || typeof message.stage !== 'string'
      || !Object.hasOwn(backendStages, message.stage)) return;
    this.mark(backendStages[message.stage as keyof typeof backendStages]);
  }

  snapshot(): { label: string; elapsedMs: number }[] {
    return Array.from(this.entries, ([label, elapsedMs]) => ({ label, elapsedMs }));
  }
}
