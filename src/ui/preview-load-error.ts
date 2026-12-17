import type { MinnowPreviewLoadFailedDetail } from '../electron';
import type { PreviewSource } from '../state/file-panel';
import { createButton, setButtonLabel } from './components/button';
import { createIcon } from './icon';
import { loopbackAddress } from './preview-reachability';
import type { DevServerListItem } from '../config/dev-servers-api';

const errorViews = new WeakMap<HTMLElement, {
  root: HTMLElement;
  heading: HTMLElement;
  message: HTMLElement;
  code: HTMLElement;
  external: HTMLButtonElement;
  start: HTMLButtonElement;
}>();

/** Bumped per render so a slow dev-server lookup never updates a newer error. */
let startLookup = 0;

export function isAbortedPreviewLoad(failure: MinnowPreviewLoadFailedDetail): boolean {
  return failure.errorCode === -3 || /\bERR_ABORTED\b/.test(failure.errorDescription);
}

export function previewRetrySource(source: PreviewSource, failure: MinnowPreviewLoadFailedDetail): PreviewSource {
  if (source.kind !== 'url' || !failure.url) return source;
  const url = browserUrl(failure.url);
  return url ? { kind: 'url', url } : source;
}

function browserUrl(value?: string): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url.href;
    }
  } catch {
  }
}

function getErrorView(body: HTMLElement, retry: () => void) {
  const existing = errorViews.get(body);
  if (existing) return existing;

  const root = document.createElement('div');
  root.className = 'preview-load-error';
  const content = document.createElement('div');
  content.className = 'preview-load-error__content';
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const heading = document.createElement('h2');
  const message = document.createElement('p');
  const code = document.createElement('code');
  status.append(createIcon('globe', { size: 24 }), heading, message, code);

  const actions = document.createElement('div');
  actions.className = 'preview-load-error__actions';
  const external = createButton({
    label: 'Open in browser',
    iconEnd: 'externalLink',
    variant: 'ghost',
    onClick: () => {
      const url = external.dataset.url;
      if (!url) return;
      if (window.minnow?.app?.openExternal) void window.minnow.app.openExternal(url);
      else window.open(url, '_blank', 'noopener,noreferrer');
    },
  });
  const start = createButton({
    label: 'Start server',
    icon: 'appDevServer',
    variant: 'primary',
    onClick: () => { if (start.dataset.action) void runStartAction(start, retry); },
  });
  start.hidden = true;
  actions.append(start, createButton({ label: 'Try again', icon: 'refresh', onClick: retry }), external);
  content.append(status, actions);
  root.append(content);
  body.append(root);

  const view = { root, heading, message, code, external, start };
  errorViews.set(body, view);
  return view;
}

/** Render renderer-owned recovery UI in place of the failed page. */
export function showPreviewLoadError(
  body: HTMLElement | null,
  failure: MinnowPreviewLoadFailedDetail,
  source: PreviewSource | null,
  retry: () => void,
): void {
  if (!body) return;
  const description = failure.errorDescription.trim();
  const code = description.match(/\bERR_[A-Z0-9_]+\b/)?.[0];
  const externalUrl = source?.kind === 'url' ? browserUrl(failure.url) ?? browserUrl(source.url) : undefined;
  const host = externalUrl ? new URL(externalUrl).host : '';
  const blocked = failure.errorCode === -27 || code === 'ERR_BLOCKED_BY_RESPONSE';

  let message = 'Check the address and try again.';
  if (blocked) {
    message = externalUrl ? 'This site blocks embedded previews. Open it in your browser.' : 'This page blocks embedded previews.';
  }
  else if (code === 'ERR_NAME_NOT_RESOLVED') {
    message = host ? `Couldn’t find ${host}. Check the address and try again.` : 'Check the site address and try again.';
  } else if (code === 'ERR_CONNECTION_REFUSED') {
    message = host ? `Couldn’t connect to ${host}. Check that the server is running.` : 'Check that the server is running.';
  } else if (code === 'ERR_INTERNET_DISCONNECTED') {
    message = 'Check your internet connection and try again.';
  } else if (source?.kind === 'workspace') {
    message = 'Check that the file is available in this workspace and try again.';
  }

  const local = code === 'ERR_CONNECTION_REFUSED' ? loopbackAddress(externalUrl) : null;
  const view = getErrorView(body, retry);
  view.root.hidden = false;
  view.heading.textContent = local ? `Can’t reach ${local.label}` : 'Couldn’t load this page';
  view.message.textContent = local ? 'Nothing is answering on that port. Start the dev server, then the preview loads.' : message;
  view.start.hidden = true;
  delete view.start.dataset.action;
  if (local) void offerStartServer(view.start, local.port);
  view.code.textContent = code ?? (description || `Error ${failure.errorCode}`);
  if (externalUrl) view.external.dataset.url = externalUrl;
  else delete view.external.dataset.url;
  view.external.hidden = !externalUrl;
  body.classList.add('has-load-error');
}

export function clearPreviewLoadError(body: HTMLElement | null): void {
  if (!body) return;
  const view = errorViews.get(body);
  if (view) view.root.hidden = true;
  body.classList.remove('has-load-error');
}

/**
 * "Start server" for the dev server on that port, or "Set up dev server"
 * when none is configured for it.
 */
async function offerStartServer(button: HTMLButtonElement, port: number): Promise<void> {
  const lookup = ++startLookup;
  let servers: DevServerListItem[] = [];
  try {
    const { fetchDevServers } = await import('../config/dev-servers-api');
    servers = await fetchDevServers();
  } catch {
    servers = [];
  }
  if (lookup !== startLookup || !button.isConnected) return;
  const match = servers.find((server) => server.port === port || server.def?.port === port);
  button.dataset.action = match ? `start:${match.id}` : 'setup';
  button.dataset.port = String(port);
  setButtonLabel(button, match ? 'Start server' : 'Set up dev server');
  button.title = match ? `Start ${match.name}` : 'Open Dev servers to add a server for this port';
  button.hidden = false;
}

const START_WAIT_MS = 30_000;

async function runStartAction(button: HTMLButtonElement, retry: () => void): Promise<void> {
  const action = button.dataset.action ?? '';
  if (action === 'setup') {
    const { navigateToCodeDevServers } = await import('../os/router');
    navigateToCodeDevServers();
    return;
  }
  const id = action.replace(/^start:/, '');
  if (!id || button.disabled) return;
  const port = Number(button.dataset.port);
  button.disabled = true;
  setButtonLabel(button, 'Starting…');
  const api = await import('../config/dev-servers-api');
  const started = await api.postDevServerStartById(id).catch((error: unknown) => ({ ok: false, error: String(error) }));
  if (!started.ok) {
    button.disabled = false;
    setButtonLabel(button, 'Start server');
    const { showToast } = await import('./toast');
    showToast(`Could not start the dev server: ${started.error ?? 'unknown error'}`, 'error');
    return;
  }
  // Load as soon as the port answers, rather than after a fixed delay.
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline && button.isConnected) {
    const servers = await api.fetchDevServers().catch(() => [] as DevServerListItem[]);
    const server = servers.find((row) => row.id === id);
    if (server?.status === 'error') break;
    if (server?.portInUse || server?.healthOk || (server?.status === 'running' && server.port === port)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  button.disabled = false;
  setButtonLabel(button, 'Start server');
  retry();
}
