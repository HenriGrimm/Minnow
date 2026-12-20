import { createIcon, type IconName } from './icon';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { markPreviewOccluder } from './preview-occlusion';
import '../styles/workspace-deck.css';

const names: IconName[] = ['folder','globe','appCode','appBrain','appServers','appModels','appConsole',
  'appCalendar','appIssues','gitBranch','star','lead','bell','grid','mail','fileText','modeDebug','modeBuild'];
const colors = ['clay','apricot','pollen','moss','kelp','tide','dusk','fig','blush','pebble'];
const prefix = 'minnow.workspace-icon.v1:';
const key = (path: string) => prefix + normalizeWorkspacePath(path);
const favicons = new Map<string, string>();
type Choice = { name?: IconName; color?: string; image?: string };

export function rememberFavicon(path: string, url?: string) {
  if (url?.startsWith('data:image/')) favicons.set(key(path), url);
  else favicons.delete(key(path));
}

function read(path: string): Choice {
  try {
    const value = JSON.parse(localStorage.getItem(key(path)) || '{}');
    if (names.includes(value.name) && colors.includes(value.color)) return value;
    if (typeof value.image === 'string' && value.image.startsWith('data:image/png;base64,')) return value;
  } catch { /* Missing or invalid preference: use project identity. */ }
  return {};
}

export function workspaceGlyph(path: string, label: string, choice = read(path)): HTMLElement {
  const glyph = document.createElement('span');
  glyph.className = 'ws-glyph';
  glyph.setAttribute('aria-hidden','true');
  if (choice.name) {
    glyph.append(createIcon(choice.name, { size: 16 }));
    glyph.style.color = `var(--mn-label-${choice.color})`;
  } else {
    const url = choice.image || favicons.get(key(path));
    const initials = Array.from(label.trim()).slice(0, 2).join('');
    glyph.textContent = initials;
    if (url) {
      const image = document.createElement('img');
      image.alt = '';
      image.hidden = true;
      image.addEventListener('error', () => image.remove(), { once: true });
      image.addEventListener('load', () => {
        if (glyph.firstChild?.nodeType === 3) glyph.firstChild.remove();
        image.hidden = false;
      }, { once: true });
      glyph.append(image);
      image.src = url;
    }
  }
  return glyph;
}

export async function notificationIcon(path: string, label: string) {
  const choice = read(path);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const url = choice.image || favicons.get(key(path));
  if (!choice.name && url) {
    const image = new Image();
    image.src = url;
    await image.decode();
    ctx.drawImage(image, 0, 0, 64, 64);
  } else {
    const glyph = workspaceGlyph(path, label, choice);
    glyph.hidden = true;
    document.body.append(glyph);
    const style = getComputedStyle(glyph.firstElementChild ?? glyph, '::before');
    const symbol = choice.name ? style.content.slice(1,-1) : glyph.textContent;
    ctx.font = (choice.name ? '48px ' : 'bold 32px ') + style.fontFamily;
    ctx.fillStyle = getComputedStyle(glyph).color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(symbol || '', 32, 32, 64);
    glyph.remove();
  }
  return canvas.toDataURL();
}

export function changeWorkspaceIcon(path: string, label: string, changed?: () => void) {
  const dialog = document.createElement('dialog');
  dialog.className = 'ws-picker';
  dialog.setAttribute('aria-label', 'Workspace icon');
  markPreviewOccluder(dialog, 'dialog');
  const header = document.createElement('strong');
  const heading = document.createElement('div');
  heading.textContent = 'Workspace icon';
  const project = document.createElement('small');
  project.textContent = label;
  heading.append(project);
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Search icons';
  search.setAttribute('aria-label', search.placeholder);
  const grid = document.createElement('div');
  grid.className = 'ws-grid';
  const palette = document.createElement('div');
  palette.className = 'ws-palette';
  const feedback = document.createElement('div');
  feedback.setAttribute('role','status');
  let choice = read(path);
  let color = choice.color || 'tide';
  const button = (title: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = title;
    b.title = title;
    b.setAttribute('aria-label', title);
    b.onclick = run;
    return b;
  };
  function render() {
    header.replaceChildren(workspaceGlyph(path, label, choice), heading);
    for (const b of grid.querySelectorAll('button')) {
      b.hidden = !b.title.toLowerCase().includes(search.value.trim().toLowerCase());
      b.style.color = `var(--mn-label-${color})`;
      b.setAttribute('aria-pressed', String(b.dataset.name === choice.name));
    }
    for (const b of palette.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.title === color));
    feedback.textContent = grid.querySelector('button:not([hidden])') ? '' : 'No matching icons';
  }
  for (const name of names) {
    const b = button(name.replace(/^(app|mode)/,'').replace(/([a-z])([A-Z])/g,'$1 $2'), () => {
      choice = { name, color }; render();
    });
    b.dataset.name = name;
    b.replaceChildren(createIcon(name));
    grid.append(b);
  }
  for (const swatch of colors) {
    const b = button(swatch, () => {
      color = swatch;
      if (choice.name) choice.color = color;
      render();
    });
    b.textContent = '';
    b.style.color = `var(--mn-label-${swatch})`;
    palette.append(b);
  }
  search.oninput = render;
  const file = document.createElement('input');
  file.type = 'file';
  file.accept = 'image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon';
  file.hidden = true;
  const save = button('Save', () => {
    try {
      if (choice.name || choice.image) localStorage.setItem(key(path), JSON.stringify(choice));
      else localStorage.removeItem(key(path));
    } catch { feedback.textContent = 'Icon could not be saved. Check local storage.'; return; }
    dialog.close();
    window.dispatchEvent(new Event('minnow:workspace-icons'));
    changed?.();
  });
  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    save.disabled = true;
    const url = URL.createObjectURL(selected);
    try {
      if (selected.size > 2 * 1024 * 1024) throw new Error();
      const image = new Image();
      image.src = url;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 96;
      const ratio = 96 / Math.max(image.naturalWidth, image.naturalHeight);
      const w = image.naturalWidth * ratio, h = image.naturalHeight * ratio;
      canvas.getContext('2d')!.drawImage(image, (96-w)/2, (96-h)/2, w, h);
      choice = { image: canvas.toDataURL() };
      render();
    } catch { feedback.textContent = 'Choose a valid image under 2 MB.'; }
    finally { URL.revokeObjectURL(url); save.disabled = false; }
  };
  const actions = document.createElement('div');
  actions.className = 'ws-actions';
  const sources = document.createElement('div');
  sources.className = 'ws-sources';
  const reset = button('Use project favicon', () => { choice = {}; render(); });
  const upload = button('Upload image', () => file.click());
  reset.prepend(createIcon('globe', { size: 14 }));
  upload.prepend(createIcon('upload', { size: 14 }));
  sources.append(reset, upload);
  actions.append(button('Cancel', () => dialog.close()), save);
  dialog.append(header, search, grid, palette, feedback, file, sources, actions);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  render();
  dialog.showModal();
}
