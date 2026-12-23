import type { ViewerTabState } from './file-viewer-tab-store';
import { fileLocationActions, revealFileLabel } from './file-location-actions';

/** Avoid requesting the body of installers and other known non-text formats. */
export function isKnownBinaryPath(path: string): boolean {
  return /\.(?:exe|msi|msix|dll|com|scr|lnk|sys|dmg|pkg|appimage|deb|rpm|apk|bin|so|dylib|wasm|class|jar|iso|zip|7z|rar|tar|gz|xz|bz2|zst|mp[34]|m4a|ogg|wav|flac|mov|webm|avi|mkv|woff2?|ttf|otf|gguf|safetensors)$/i.test(path);
}

/** Reveal selects the file in its folder. Never ask the OS to open the file. */
export function mountBinaryPreview(host: HTMLElement, tab: ViewerTabState): void {
  const message = document.createElement('p');
  message.className = 'file-viewer-status';
  message.textContent = tab.readOnlyBannerText;
  const actions = document.createElement('div');
  actions.className = 'file-tree-readiness-actions';
  const { reveal, copy } = fileLocationActions(tab.path, tab.workspaceRoot);
  for (const [label, action] of [[revealFileLabel(), reveal], ['Copy path', copy]] as const) {
    if (!action) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'file-tree-readiness-action';
    button.textContent = label;
    button.addEventListener('click', action);
    actions.append(button);
  }
  host.replaceChildren(message, actions);
}
