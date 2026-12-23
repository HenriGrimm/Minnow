export interface IconOptions {
  /** Sets `--mn-icon-size` (default 18px via `.icon-svg`). */
  size?: number;
  /** Extra classes (e.g. `email-icon`, `email-icon--filled`). */
  className?: string;
}

export type ShellIconName =
  | 'close'
  | 'minimize'
  | 'maximize'
  | 'restore'
  | 'windowClose'
  | 'windowMinimize'
  | 'windowMaximize'
  | 'windowRestore'
  | 'grid'
  | 'bell'
  | 'bellFilled'
  | 'bellOff'
  | 'arrowUp'
  | 'composerSend'
  | 'arrowDown'
  | 'globe'
  | 'folder'
  | 'fileText'
  | 'fileTree';

export type AppIconName =
  | 'appCode'
  | 'appChat'
  | 'appResearch'
  | 'appExpertLab'
  | 'appBenchmark'
  | 'appCompare'
  | 'appScheduler'
  | 'appCalendar'
  | 'appEmail'
  | 'appIssues'
  | 'appModels'
  | 'appBrain'
  | 'appSettings'
  | 'appStats'
  | 'appConsole'
  | 'appServers'
  | 'appAgentActivity'
  | 'appCodeOverview'
  | 'appCodeBrainMap'
  | 'appDevServer';

export type ModeIconName =
  | 'modeGeneral'
  | 'modeBuild'
  | 'modePlan'
  | 'modeSuperPlan'
  | 'modeDebug'
  | 'modeOrchestrate';

export type GitIconName =
  | 'gitPull'
  | 'gitPush'
  | 'gitSync'
  | 'gitFetch'
  | 'gitMerge'
  | 'gitRebase'
  | 'gitStash'
  | 'gitCherryPick'
  | 'gitBranch'
  | 'gitLocal'
  | 'gitWorktree'
  | 'gitGraph'
  | 'gitCommit'
  | 'gitPullRequest'
  | 'gitPullRequestDraft'
  | 'gitPullRequestClosed'
  | 'checksPassed'
  | 'checksFailed';

export type EmailIconName =
  | 'compose'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'star'
  | 'starFilled'
  | 'archive'
  | 'unarchive'
  | 'trash'
  | 'mail'
  | 'mailOpen'
  | 'attach'
  | 'sync'
  | 'spam'
  | 'snooze'
  | 'move'
  | 'dashboard'
  | 'automations'
  | 'lead'
  | 'testConnection'
  | 'signOut';

export type ChromeIconName =
  | 'search'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronUp'
  | 'chevronDown'
  | 'back'
  | 'more'
  | 'menu'
  | 'plus'
  | 'capture'
  | 'picture'
  | 'check'
  | 'help'
  | 'info'
  | 'settings'
  | 'refresh'
  | 'send'
  | 'stop'
  | 'save'
  | 'download'
  | 'upload'
  | 'undo'
  | 'clear'
  | 'expand'
  | 'compress'
  | 'edit'
  | 'fileCode'
  | 'clipboardChecklist'
  | 'addFolder'
  | 'openProject'
  | 'terminal'
  | 'browser'
  | 'devices'
  | 'deviceMobile'
  | 'deviceTablet'
  | 'deviceDesktop'
  | 'designMode'
  | 'dock'
  | 'inspectorPanel'
  | 'mic'
  | 'speaker'
  | 'tools'
  | 'boardView'
  | 'loop'
  | 'sparkles'
  | 'dice'
  | 'thinkingBrain'
  | 'reasoning'
  | 'codeMapInjection'
  | 'contextDocuments'
  | 'inbox'
  | 'moon'
  | 'link'
  | 'plug'
  | 'webhook'
  | 'externalLink'
  | 'pullRequest'
  | 'subIssues'
  | 'comment'
  | 'copy'
  | 'sidebar'
  | 'sort'
  | 'book'
  | 'books'
  | 'openPackage'
  | 'puzzle'
  | 'workflow'
  | 'stopCircle'
  | 'shieldCheck'
  | 'warning'
  | 'lock'
  | 'key'
  | 'bulb'
  | 'pause'
  | 'eye'
  | 'cube'
  | 'modelPool'
  | 'pin'
  | 'filter'
  | 'timeline'
  | 'keyboard'
  | 'palette'
  | 'tags'
  | 'cursor'
  | 'eject'
  | 'clock'
  | 'stopwatch'
  | 'pulse'
  | 'power';

export type BoardIconName =
  | 'boardBuild'
  | 'boardFix'
  | 'boardTest'
  | 'boardGroup';

export type StatusIconName =
  | 'statusPass'
  | 'statusFail'
  | 'statusSkip'
  | 'statusRunning'
  | 'statusPending';

export type BrainIconName =
  | 'brainGraph'
  | 'brainLog'
  | 'brainSchema'
  | 'brainProposals'
  | 'brainMemories'
  | 'brainIngest'
  | 'brainLint';

export type PermissionIconName =
  | 'permManual'
  | 'permAuto'
  | 'permFull'
  | 'localModel'
  | 'fish'
  | 'slashAsk'
  | 'slashPlan'
  | 'slashDebug'
  | 'slashReview'
  | 'slashCompact'
  | 'slashGoal'
  | 'slashLoop'
  | 'slashFollowup'
  | 'slashMcp';

export type MetricIconName =
  | 'metricTps'
  | 'metricTtft'
  | 'metricGen'
  | 'metricTotal'
  | 'metricCtx';

/** All semantic icon names. */
export type IconName =
  | ShellIconName
  | AppIconName
  | ModeIconName
  | GitIconName
  | EmailIconName
  | ChromeIconName
  | BoardIconName
  | StatusIconName
  | BrainIconName
  | MetricIconName
  | PermissionIconName;

/** Uicons class for each semantic name — transcribed from confirmed mapping. */
export const ICON_CLASS: Record<IconName, string> = {
  close: 'fi-rr-cross-small',
  minimize: 'fi-rr-minus-small',
  maximize: 'fi-rr-square',
  restore: 'fi-rr-duplicate',
  windowClose: 'fi-rr-cross',
  windowMinimize: 'fi-rr-window-minimize',
  windowMaximize: 'fi-rr-window-maximize',
  windowRestore: 'fi-rr-window-restore',
  grid: 'fi-rr-apps',
  bell: 'fi-rr-bell',
  bellFilled: 'fi-sr-bell',
  bellOff: 'fi-rr-bell-slash',
  arrowUp: 'fi-rr-arrow-up',
  composerSend: 'fi-rr-arrow-small-up',
  arrowDown: 'fi-rr-arrow-down',
  globe: 'fi-rr-globe',
  folder: 'fi-rr-folder',
  fileText: 'fi-rr-document',
  fileTree: 'fi-rr-folder',

  appCode: 'fi-rr-code-simple',
  appChat: 'fi-rr-comment',
  appResearch: 'fi-rr-search',
  appExpertLab: 'fi-rr-flask',
  appBenchmark: 'fi-rr-chart-simple',
  appCompare: 'fi-rr-columns-3',
  appScheduler: 'fi-rr-calendar-clock',
  appCalendar: 'fi-rr-calendar',
  appEmail: 'fi-rr-envelope',
  appIssues: 'fi-rr-ticket',
  appModels: 'fi-rr-microchip',
  appBrain: 'fi-rr-brain-circuit',
  appSettings: 'fi-rr-settings',
  appStats: 'fi-rr-stats',
  appConsole: 'fi-rr-terminal',
  appServers: 'fi-rr-database',
  appAgentActivity: 'fi-rr-user-robot',
  appCodeOverview: 'fi-rr-square-kanban',
  appCodeBrainMap: 'fi-rr-sitemap',
  appDevServer: 'fi-rr-cloud-code',

  modeGeneral: 'fi-sr-comment-dots',
  modeBuild: 'fi-sr-hammer',
  modePlan: 'fi-sr-clipboard-list',
  modeSuperPlan: 'fi-sr-clipboard-list-check',
  modeDebug: 'fi-sr-bug',
  modeOrchestrate: 'fi-sr-network',

  gitPull: 'fi-rr-cloud-download',
  gitPush: 'fi-rr-cloud-upload',
  gitSync: 'fi-rr-arrows-repeat',
  gitFetch: 'fi-rr-refresh',
  gitMerge: 'fi-rr-code-merge',
  gitRebase: 'fi-rr-code-branch',
  gitStash: 'fi-rr-box-open',
  gitCherryPick: 'fi-rr-cherry',
  gitBranch: 'fi-sr-code-branch',
  gitLocal: 'fi-sr-computer',
  gitWorktree: 'fi-sr-folder-tree',
  gitGraph: 'fi-rr-chart-network',
  gitCommit: 'fi-rr-code-commit',
  gitPullRequest: 'fi-rr-code-pull-request',
  gitPullRequestDraft: 'fi-rr-code-pull-request-draft',
  gitPullRequestClosed: 'fi-rr-code-pull-request-closed',
  checksPassed: 'fi-rr-check-circle',
  checksFailed: 'fi-rr-cross-circle',

  compose: 'fi-rr-pencil',
  reply: 'fi-rr-arrow-turn-down-left',
  replyAll: 'fi-rr-reply-all',
  forward: 'fi-rr-forward',
  star: 'fi-rr-star',
  starFilled: 'fi-sr-star',
  archive: 'fi-rr-box',
  unarchive: 'fi-rr-box-open',
  trash: 'fi-rr-trash',
  mail: 'fi-rr-envelope',
  mailOpen: 'fi-rr-envelope-open',
  attach: 'fi-rr-clip',
  sync: 'fi-rr-refresh',
  spam: 'fi-rr-shield-exclamation',
  snooze: 'fi-rr-alarm-snooze',
  move: 'fi-rr-folder-open',
  dashboard: 'fi-rr-dashboard',
  automations: 'fi-rr-bolt',
  lead: 'fi-rr-chart-network',
  testConnection: 'fi-rr-plug',
  signOut: 'fi-rr-sign-out-alt',

  search: 'fi-rr-search',
  chevronLeft: 'fi-rr-angle-small-left',
  chevronRight: 'fi-rr-angle-small-right',
  chevronUp: 'fi-rr-angle-small-up',
  chevronDown: 'fi-rr-angle-small-down',
  back: 'fi-rr-arrow-left',
  more: 'fi-rr-menu-dots',
  menu: 'fi-rr-menu-burger',
  plus: 'fi-rr-plus-small',
  capture: 'fi-rr-ticket',
  picture: 'fi-rr-picture',
  check: 'fi-rr-check',
  help: 'fi-rr-interrogation',
  info: 'fi-rr-info',
  settings: 'fi-rr-settings-sliders',
  refresh: 'fi-rr-refresh',
  send: 'fi-rr-paper-plane',
  stop: 'fi-rr-square',
  save: 'fi-rr-disk',
  download: 'fi-rr-download',
  upload: 'fi-rr-upload',
  undo: 'fi-rr-undo-alt',
  clear: 'fi-rr-trash',
  expand: 'fi-rr-expand',
  compress: 'fi-rr-compress-alt',
  edit: 'fi-rr-edit',
  fileCode: 'fi-rr-file-code',
  clipboardChecklist: 'fi-rr-clipboard-list-check',
  addFolder: 'fi-rr-add-folder',
  openProject: 'fi-rr-folder-open',
  terminal: 'fi-rr-terminal',
  browser: 'fi-rr-browser',
  devices: 'fi-rr-devices',
  deviceMobile: 'fi-rr-mobile',
  deviceTablet: 'fi-rr-tablet',
  deviceDesktop: 'fi-rr-computer',
  designMode: 'fi-rr-magic-wand',
  dock: 'fi-rr-layout-fluid',
  inspectorPanel: 'fi-rr-sidebar-flip',
  mic: 'fi-rr-microphone',
  speaker: 'fi-rr-volume',
  tools: 'fi-rr-tools',
  boardView: 'fi-rr-layout-fluid',
  loop: 'fi-rr-rotate-right',
  sparkles: 'fi-rr-sparkles',
  dice: 'fi-rr-dice',
  thinkingBrain: 'fi-sr-brain',
  reasoning: 'fi-sr-bulb',
  codeMapInjection: 'fi-rr-sitemap',
  contextDocuments: 'fi-rr-document-signed',
  inbox: 'fi-rr-inbox',
  moon: 'fi-rr-moon',
  link: 'fi-rr-link-alt',
  plug: 'fi-rr-plug',
  webhook: 'fi-rr-webhook',
  externalLink: 'fi-rr-arrow-up-right-from-square',
  pullRequest: 'fi-rr-code-pull-request',
  subIssues: 'fi-rr-sitemap',
  comment: 'fi-rr-comment-alt',
  copy: 'fi-rr-copy-alt',
  sidebar: 'fi-rr-sidebar',
  sort: 'fi-rr-sort-alt',
  book: 'fi-rr-book-alt',
  books: 'fi-rr-books',
  openPackage: 'fi-rr-box-open',
  puzzle: 'fi-rr-puzzle',
  workflow: 'fi-rr-workflow-alt',
  stopCircle: 'fi-rr-stop-circle',
  shieldCheck: 'fi-rr-shield-check',
  warning: 'fi-rr-triangle-warning',
  lock: 'fi-rr-lock',
  key: 'fi-rr-key',
  bulb: 'fi-rr-bulb',
  pause: 'fi-rr-pause',
  eye: 'fi-rr-eye',
  cube: 'fi-rr-cube',
  modelPool: 'fi-rr-layers',
  pin: 'fi-rr-thumbtack',
  filter: 'fi-rr-filter',
  timeline: 'fi-rr-list-timeline',
  keyboard: 'fi-rr-keyboard',
  palette: 'fi-rr-palette',
  tags: 'fi-rr-tags',
  cursor: 'fi-rr-cursor',
  eject: 'fi-rr-eject',
  clock: 'fi-rr-clock',
  stopwatch: 'fi-rr-stopwatch',
  pulse: 'fi-rr-heart-rate',
  power: 'fi-rr-power',

  boardBuild: 'fi-sr-hammer',
  boardFix: 'fi-sr-band-aid',
  boardTest: 'fi-sr-flask',
  boardGroup: 'fi-rr-objects-column',

  statusPass: 'fi-rr-check-circle',
  statusFail: 'fi-rr-cross-circle',
  statusSkip: 'fi-rr-minus-circle',
  statusRunning: 'fi-rr-spinner',
  statusPending: 'fi-rr-clock',

  brainGraph: 'fi-rr-chart-network',
  brainLog: 'fi-rr-list',
  brainSchema: 'fi-rr-table-layout',
  brainProposals: 'fi-rr-layers',
  brainMemories: 'fi-rr-brain',
  brainIngest: 'fi-rr-inbox-in',
  brainLint: 'fi-rr-triangle-warning',

  metricTps: 'fi-rr-bolt',
  metricTtft: 'fi-rr-play',
  metricGen: 'fi-rr-clock',
  metricTotal: 'fi-rr-layers',
  metricCtx: 'fi-rr-scale',

  permManual: 'fi-rr-hand-paper',
  permAuto: 'fi-rr-shield-check',
  permFull: 'fi-rr-unlock',
  localModel: 'fi-rr-microchip',
  fish: 'fi-rr-fish',
  slashAsk: 'fi-rr-interrogation',
  slashPlan: 'fi-rr-list-check',
  slashDebug: 'fi-rr-bug',
  slashReview: 'fi-rr-code-compare',
  slashCompact: 'fi-rr-compress-alt',
  slashGoal: 'fi-rr-bullseye',
  slashLoop: 'fi-rr-refresh',
  slashFollowup: 'fi-rr-arrow-right',
  slashMcp: 'fi-rr-plug-connection',
};

/** Build class list for a Uicons glyph. */
function iconClassList(name: IconName, extraClassName?: string): string {
  const uicon = ICON_CLASS[name];
  const parts = ['fi', uicon, 'icon-svg'];
  if (extraClassName) parts.push(extraClassName);
  return parts.join(' ');
}

/** Create a Uicons `<i>` element tinted via `currentColor`. */
export function createIcon(name: IconName, options: IconOptions = {}): HTMLElement {
  const { size, className } = options;
  const el = document.createElement('i');
  el.className = iconClassList(name, className);
  el.setAttribute('aria-hidden', 'true');
  if (size != null) el.style.setProperty('--mn-icon-size', `${size}px`);
  return el;
}

/** Create the GitHub brand mark with the shared icon size and color. */
export function createGitHubMark({ size, className }: IconOptions = {}): HTMLElement {
  const el = document.createElement('span');
  el.className = className ? `icon-svg ${className}` : 'icon-svg';
  el.setAttribute('aria-hidden', 'true');
  if (size != null) el.style.setProperty('--mn-icon-size', `${size}px`);
  el.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" width="100%" height="100%" display="block"><path d="M12 .75C5.79.75.75 5.79.75 12c0 4.97 3.22 9.18 7.69 10.67.56.1.77-.24.77-.54v-2.1c-3.13.68-3.79-1.33-3.79-1.33-.51-1.3-1.25-1.64-1.25-1.64-1.02-.7.08-.69.08-.69 1.13.08 1.73 1.16 1.73 1.16 1 .1 1.55 2.19 3.28 1.59.1-.72.39-1.2.71-1.48-2.5-.28-5.13-1.25-5.13-5.57 0-1.23.44-2.23 1.16-3.02-.12-.28-.5-1.42.11-2.96 0 0 .95-.3 3.1 1.15a10.8 10.8 0 0 1 5.63 0c2.15-1.46 3.1-1.15 3.1-1.15.61 1.54.23 2.68.11 2.96.72.79 1.16 1.79 1.16 3.02 0 4.33-2.63 5.28-5.14 5.56.4.35.76 1.03.76 2.08v3.08c0 .3.2.65.77.54A11.25 11.25 0 0 0 23.25 12C23.25 5.79 18.21.75 12 .75Z"/></svg>';
  return el;
}

/** Same markup as `createIcon`, for template literals / innerHTML. */
export function iconHtml(name: IconName, options: IconOptions = {}): string {
  const { size, className } = options;
  const cls = iconClassList(name, className);
  const style = size != null ? ` style="--mn-icon-size:${size}px"` : '';
  return `<i class="${cls}" aria-hidden="true"${style}></i>`;
}

/** Apply a different semantic icon to an existing Uicons element. */
export function applyIcon(el: HTMLElement, name: IconName, options: IconOptions = {}): void {
  const uicon = ICON_CLASS[name];
  const keep = Array.from(el.classList).filter(
    (c) => c !== 'fi' && !c.startsWith('fi-rr-') && !c.startsWith('fi-sr-'),
  );
  el.className = ['fi', uicon, ...keep].join(' ');
  if (options.className) {
    for (const c of options.className.split(/\s+/)) {
      if (c) el.classList.add(c);
    }
  }
  if (options.size != null) {
    el.style.setProperty('--mn-icon-size', `${options.size}px`);
  }
}
