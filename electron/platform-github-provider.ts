import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider.js';
import type { AppUpdater } from 'electron-updater';
import type { ProviderRuntimeOptions } from 'electron-updater/out/providers/Provider.js';
import { CancellationToken, newError } from 'builder-util-runtime';
import type { CustomPublishOptions } from 'builder-util-runtime';
import type { OutgoingHttpHeaders } from 'node:http';
import { UPDATER_CHECK_HTTP_TIMEOUT_MS } from './updater-core.js';

/** Keep GitHub's channel/notes/download behavior, but tolerate platform-only betas. */
export class PlatformGitHubProvider extends GitHubProvider {
  private readonly appUpdater: AppUpdater;
  private readonly checkTimeoutMs: number;
  private excludedTags = new Set<string>();
  private atom: string | null = null;

  constructor(options: CustomPublishOptions, updater: AppUpdater, runtime: ProviderRuntimeOptions) {
    super({ provider: 'github', owner: options.owner, repo: options.repo }, updater, runtime);
    this.appUpdater = updater;
    // The publish config we pass to setFeedURL arrives here untouched, so the
    // main process can pin the check budget (see UPDATER_CHECK_HTTP_TIMEOUT_MS).
    const configured = (options as { checkTimeoutMs?: unknown }).checkTimeoutMs;
    this.checkTimeoutMs = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : UPDATER_CHECK_HTTP_TIMEOUT_MS;
  }

  protected override async httpRequest(url: URL, headers?: OutgoingHttpHeaders | null, token?: CancellationToken): Promise<string | null> {
    // Electron's net stack never fires the executor's idle-timeout hook, so a
    // stalled check-phase request would hang forever (MIN-1135). Bound it here:
    // cancel the scoped token (aborts the underlying request when the executor
    // honors tokens) and reject with a clear, reportable error. Downloads do not
    // go through httpRequest, so update downloads keep the full budget.
    const scoped = new CancellationToken(token ?? undefined);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // Settle the race with the clear error first; cancelling afterwards would
        // otherwise reject the request with a CancellationError that wins the race.
        reject(newError(`The update check timed out after ${Math.round(this.checkTimeoutMs / 1000)} seconds.`, 'ERR_UPDATER_CHECK_TIMEOUT'));
        scoped.cancel();
      }, this.checkTimeoutMs);
    });
    const request = this.fetch(url, headers, scoped);
    // The race decides the outcome; a late cancellation rejection must not surface unhandled.
    request.catch(() => {});
    try {
      return await Promise.race([request, timeout]);
    } finally {
      clearTimeout(timer);
      scoped.dispose();
    }
  }

  private async fetch(url: URL, headers: OutgoingHttpHeaders | null | undefined, token: CancellationToken): Promise<string | null> {
    if (!url.pathname.endsWith('/releases.atom')) return super.httpRequest(url, headers, token);
    this.atom ??= await super.httpRequest(url, headers, token);
    return this.atom?.replace(/<entry\b[^>]*>[\s\S]*?<\/entry>/g, entry => {
      const tag = /<link\b[^>]*\bhref="[^"<>]*\/tag\/([^"<>]+)"/.exec(entry)?.[1];
      return tag && this.excludedTags.has(tag) ? '' : entry;
    }) ?? null;
  }

  override async getLatestVersion(): ReturnType<GitHubProvider['getLatestVersion']> {
    this.excludedTags.clear();
    this.atom = null;
    for (let attempt = 0; ; attempt++) {
      try { return await super.getLatestVersion(); }
      catch (error) {
        const failure = error as { code?: string; message?: string };
        // Only missing manifests qualify. Never hide network, malformed feed,
        // checksum or signature failures, and never change stable selection.
        const tag = failure.message?.match(/\/releases\/download\/([^/]+)\//)?.[1];
        if (!this.appUpdater.allowPrerelease || failure.code !== 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'
          || !tag || this.excludedTags.has(tag) || attempt >= 9) throw error;
        this.excludedTags.add(tag);
      }
    }
  }
}
