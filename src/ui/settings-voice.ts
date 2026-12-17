/**
 * Settings → Voice: dictation, read aloud, the microphone and speaker, and
 * the speech models on disk. One status card says whether voice is ready
 * and holds the only download progress; Try it is the whole health check.
 */

import '../styles/settings-voice.css';
import { StreamEventSource } from '../api/stream-event-source';
import { detectConfigServer, isServerStorageMode } from '../config/storage-mode';
import { listProviders } from '../providers/store';
import { appendSettingsGroup } from './settings-layout';
import { appendSettingsOfflineHint, createSettingsInputRow, createSettingsSelectRow } from './settings-controls';
import { createSettingsToggleRow } from './settings-switch';
import { loadVoiceSettings, saveVoiceSettings, type VoiceSettings, type VoiceSettingsPatch } from '../voice/config';
import { ListenFailure, ListenSession } from '../voice/input';
import { speak, stopSpeaking } from '../voice/output';
import { watchSystemVoices, type SystemVoice } from '../voice/system-voice';
import { shortcutLabel } from './composer-voice';
import { notify } from './toast';

interface ModelStatus {
  id: string;
  kind: 'dictation' | 'speech';
  label: string;
  detail: string;
  licence: string;
  attribution: string;
  downloadBytes: number;
  diskBytes: number;
  phase: 'missing' | 'queued' | 'downloading' | 'unpacking' | 'installed' | 'paused' | 'error';
  received: number;
  total: number;
  error: string | null;
}

interface SpeechVoice { id: string; name: string; accent: string; gender: string }

interface VoiceStatus {
  engine: { running: boolean; starting: boolean };
  models: ModelStatus[];
  dictation: { language: string; model: string | null; ready: boolean; supported: boolean };
  readAloud: { ready: boolean };
  wanted: string[];
  voices: SpeechVoice[];
  languages: { code: string; name: string }[];
}

interface LegacyStatus { bytes: number }

const SAMPLE_TEXT = 'Hi, this is how replies will sound when Minnow reads them to you.';
const PAUSE_CHOICES = [1, 1.5, 2, 3, 5];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function option(label: string, value: string): HTMLOptionElement {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  return node;
}

function formatMb(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Dictation and read aloud on this computer", or each with where it runs. */
function describeEngines(settings: VoiceSettings): string {
  const dictation = settings.dictation.enabled ? (settings.dictation.engine === 'device' ? 'device' : 'provider') : null;
  const reading = settings.readAloud.enabled ? settings.readAloud.engine : null;
  if (dictation === 'device' && reading === 'device') return 'Dictation and read aloud on this computer';
  const where = { device: 'on this computer', provider: 'through a provider', system: 'with the system voice' } as const;
  const parts = [
    dictation ? `dictation ${where[dictation]}` : '',
    reading ? `read aloud ${where[reading]}` : '',
  ].filter(Boolean).join(' · ');
  return parts.charAt(0).toUpperCase() + parts.slice(1);
}

async function fetchStatus(): Promise<VoiceStatus | null> {
  const res = await fetch(`/api/voice/status?locale=${encodeURIComponent(navigator.language)}`, { cache: 'no-store' }).catch(() => null);
  return res?.ok ? ((await res.json()) as VoiceStatus) : null;
}

async function post(path: string, body: unknown = {}): Promise<Response | null> {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
}

/** Lets each control save its field and re-render the parts that depend on it. */
class VoicePage {
  settings!: VoiceSettings;
  status: VoiceStatus | null = null;
  legacy: LegacyStatus | null = null;
  private feed: StreamEventSource | null = null;
  private statusCard!: HTMLElement;
  private storageGroup!: HTMLElement;
  private readAloudBody!: HTMLElement;
  private providerBody!: HTMLElement;
  private dictationNote!: HTMLElement;
  private trial: ListenSession | null = null;

  constructor(private readonly mount: HTMLElement) {}

  async render(): Promise<void> {
    this.mount.replaceChildren();
    await detectConfigServer();
    if (!isServerStorageMode()) {
      appendSettingsOfflineHint(this.mount, 'Open Minnow to set up voice.');
      return;
    }
    const [settings, status] = await Promise.all([loadVoiceSettings(), fetchStatus()]);
    this.settings = settings;
    this.status = status;

    const lead = el('p', 'settings-section-lead', 'Dictation and read aloud run on this computer. Nothing you say leaves it unless you choose a provider below.');
    this.mount.append(lead);

    this.statusCard = el('div', 'voice-status-card');
    this.statusCard.dataset.settingsSearchKey = 'voice.status';
    this.mount.append(this.statusCard);
    this.renderStatusCard();

    this.renderDictation();
    this.renderReadAloud();
    this.renderDevices();
    this.renderProviders();
    this.storageGroup = el('div');
    this.mount.append(this.storageGroup);
    this.renderStorage();

    this.watch();
    void this.loadLegacy();
  }

  private async save(patch: VoiceSettingsPatch): Promise<void> {
    const saved = await saveVoiceSettings(patch);
    if (saved) this.settings = saved;
    else notify({ tone: 'error', source: 'Voice', title: 'Could not save the voice setting', message: 'Minnow did not answer. Try again.' });
    const status = await fetchStatus();
    if (status) this.status = status;
    this.renderStatusCard();
    this.renderStorage();
  }

  private watch(): void {
    this.feed?.close();
    const feed = new StreamEventSource('/api/voice/events');
    feed.onmessage = (event: MessageEvent<string>) => {
      if (!this.mount.isConnected) {
        feed.close();
        return;
      }
      try {
        const snapshot = JSON.parse(event.data) as Pick<VoiceStatus, 'engine' | 'models'>;
        if (!this.status) return;
        const wasInstalled = this.installedIds();
        this.status = { ...this.status, ...snapshot };
        const nowInstalled = this.installedIds();
        // A model finished: readiness depends on the settings, so ask again.
        if (nowInstalled !== wasInstalled) void fetchStatus().then((s) => { if (s) { this.status = s; this.renderStatusCard(); this.renderStorage(); } });
        this.renderStatusCard();
      } catch {
        // A malformed push changes nothing.
      }
    };
    this.feed = feed;
  }

  private installedIds(): string {
    return (this.status?.models ?? []).filter((m) => m.phase === 'installed').map((m) => m.id).join(',');
  }

  // ── Status card ─────────────────────────────────────────────────────────

  private renderStatusCard(): void {
    const card = this.statusCard;
    if (!card) return;
    card.replaceChildren();
    const status = this.status;
    const settings = this.settings;
    const dot = el('span', 'voice-status-card__dot');
    const body = el('div', 'voice-status-card__body');
    const title = el('div', 'voice-status-card__title');
    const detail = el('div', 'voice-status-card__detail');
    const actions = el('div', 'voice-status-card__actions');
    body.append(title, detail);
    card.append(dot, body, actions);

    if (!status) {
      card.dataset.state = 'error';
      title.textContent = 'Voice could not be reached';
      detail.textContent = 'Minnow’s voice service did not answer.';
      actions.append(this.button('Try again', () => void this.render()));
      return;
    }
    const wanted = status.models.filter((m) => status.wanted.includes(m.id));
    const failed = wanted.find((m) => m.phase === 'error');
    const active = wanted.filter((m) => m.phase === 'downloading' || m.phase === 'unpacking' || m.phase === 'queued');
    const paused = wanted.some((m) => m.phase === 'paused');
    const missing = wanted.filter((m) => m.phase !== 'installed');
    const engines = describeEngines(settings);

    if (!settings.dictation.enabled && !settings.readAloud.enabled) {
      card.dataset.state = 'off';
      title.textContent = 'Voice is off';
      detail.textContent = 'Turn on dictation or read aloud below.';
      return;
    }
    if (settings.dictation.enabled && !status.dictation.supported) {
      card.dataset.state = 'error';
      title.textContent = `Dictation in ${languageName(status.dictation.language)} needs a provider`;
      detail.textContent = 'On-device dictation hears English and 24 European languages. Choose another language, or a provider under “Use a provider instead”.';
    } else if (failed) {
      card.dataset.state = 'error';
      title.textContent = 'Voice could not download';
      detail.textContent = failed.error ?? 'The download failed.';
      actions.append(this.button('Try again', () => void this.download(), 'primary'));
    } else if (active.length) {
      card.dataset.state = 'busy';
      const total = missing.reduce((sum, m) => sum + (m.total || m.downloadBytes), 0);
      const received = missing.reduce((sum, m) => sum + (m.phase === 'installed' ? 0 : m.received), 0);
      const unpacking = active.some((m) => m.phase === 'unpacking');
      title.textContent = unpacking ? 'Getting voice ready · unpacking' : 'Getting voice ready';
      detail.textContent = `${formatMb(received)} of ${formatMb(total)} · you can use voice now; it waits for the download.`;
      const bar = el('div', 'voice-status-card__progress');
      const fill = el('span');
      fill.style.width = `${total ? Math.round((received / total) * 100) : 0}%`;
      bar.append(fill);
      body.append(bar);
      actions.append(this.button('Pause', () => void post('/api/voice/models/pause')));
    } else if (paused || missing.length) {
      card.dataset.state = 'idle';
      const size = missing.reduce((sum, m) => sum + m.downloadBytes, 0);
      title.textContent = paused ? 'Voice download paused' : 'Voice downloads on first use';
      detail.textContent = `${formatMb(size)} for ${missing.map((m) => m.label.toLowerCase()).join(' and ')}.`;
      actions.append(this.button(paused ? 'Resume' : 'Download now', () => void this.download(), 'primary'));
    } else {
      card.dataset.state = 'ready';
      title.textContent = 'Ready';
      const language = settings.dictation.enabled && settings.dictation.engine === 'device'
        ? ` · ${languageName(status.dictation.language)}` : '';
      detail.textContent = `${engines}${language}`;
    }
    if (card.dataset.state !== 'off') actions.append(this.button(this.trial ? 'Stop' : 'Try it', () => void this.toggleTrial()));
    if (this.trialPanel) card.after(this.trialPanel);
  }

  private async download(): Promise<void> {
    await post('/api/voice/models/download', { locale: navigator.language });
  }

  private button(label: string, onClick: () => void, variant?: 'primary' | 'danger'): HTMLButtonElement {
    const btn = el('button', 'settings-action-btn', label);
    btn.type = 'button';
    if (variant === 'primary') btn.classList.add('settings-action-btn--primary');
    if (variant === 'danger') btn.classList.add('settings-action-btn--mn-danger');
    btn.addEventListener('click', onClick);
    return btn;
  }

  // ── Try it ──────────────────────────────────────────────────────────────

  private trialPanel: HTMLElement | null = null;

  private async toggleTrial(): Promise<void> {
    if (this.trial) {
      const session = this.trial;
      const text = await session.stop();
      this.trial = null;
      this.renderStatusCard();
      const heard = text.trim();
      this.setTrialText(heard ? heard : 'Nothing was heard. Check the microphone below.', !heard);
      if (heard && this.settings.readAloud.enabled) speak(heard, { label: 'Reading it back' });
      return;
    }
    stopSpeaking();
    this.trialPanel ??= el('div', 'voice-trial');
    this.trialPanel.replaceChildren(el('div', 'voice-trial__meter'), el('p', 'voice-trial__text'));
    this.statusCard.after(this.trialPanel);
    this.setTrialText('Say something…', true);
    let committed = '';
    const meter = this.trialPanel.querySelector<HTMLElement>('.voice-trial__meter')!;
    const session = new ListenSession({
      purpose: 'dictation',
      audio: this.settings.audio,
      onLevel: (level) => meter.style.setProperty('--voice-level', level.toFixed(3)),
      onState: ({ engine, progress }) => {
        if (engine === 'downloading') this.setTrialText(`Getting dictation ready… ${Math.round(progress * 100)}%. Keep talking.`, true);
        else if (engine === 'loading') this.setTrialText('Getting dictation ready… Keep talking.', true);
      },
      onPartial: (_u, text) => this.setTrialText(`${committed} ${text}`.trim(), false),
      onFinal: (final) => {
        committed = `${committed} ${final.text}`.trim();
        this.setTrialText(committed, false);
      },
      onError: (error) => {
        this.trial = null;
        this.setTrialText(error.message, true);
        this.renderStatusCard();
      },
    });
    this.trial = session;
    this.renderStatusCard();
    try {
      await session.start();
    } catch (error) {
      this.trial = null;
      this.setTrialText(error instanceof ListenFailure ? error.message : 'The microphone could not start.', true);
      this.renderStatusCard();
    }
  }

  private setTrialText(text: string, muted: boolean): void {
    const node = this.trialPanel?.querySelector<HTMLElement>('.voice-trial__text');
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('voice-trial__text--muted', muted);
  }

  // ── Dictation ───────────────────────────────────────────────────────────

  private renderDictation(): void {
    const group = appendSettingsGroup(this.mount, 'Dictation', 'Speak into any composer: words appear as you talk.', 'voice.dictation', { emphasis: true });
    const d = this.settings.dictation;

    group.append(createSettingsToggleRow('Dictation', {
      id: 'settingsVoiceDictation',
      checked: d.enabled,
      searchKey: 'voice.dictation.enabled',
      description: `Click the mic, or press ${shortcutLabel()}: hold to talk, tap to toggle.`,
      onChange: (checked) => void this.save({ dictation: { enabled: checked } }),
    }).row);

    const languages = this.status?.languages ?? [];
    const systemCode = (navigator.language || 'en').slice(0, 2).toLowerCase();
    const options = [
      { value: '', label: `Same as this computer (${languageName(systemCode)})` },
      ...languages.map((l) => ({ value: l.code, label: languageName(l.code) })),
    ];
    const { row: languageRow, select: languageSelect } = createSettingsSelectRow('Language', {
      id: 'settingsVoiceLanguage',
      searchKey: 'voice.dictation.language',
      options,
      onChange: (value) => void this.save({ dictation: { language: value } }).then(() => this.renderDictationNote()),
    });
    languageSelect.value = d.language;
    group.append(languageRow);

    group.append(createSettingsToggleRow('Higher accuracy', {
      id: 'settingsVoiceHighAccuracy',
      checked: d.highAccuracy,
      searchKey: 'voice.dictation.highAccuracy',
      description: 'Uses the larger multilingual model for English too: a little slower to start.',
      onChange: (checked) => void this.save({ dictation: { highAccuracy: checked } }).then(() => this.renderDictationNote()),
    }).row);

    this.dictationNote = el('p', 'voice-note');
    group.append(this.dictationNote);
    this.renderDictationNote();

    const pause = createSettingsToggleRow('Stop listening when I pause', {
      id: 'settingsVoiceStopOnPause',
      checked: d.stopOnPause,
      searchKey: 'voice.dictation.stopOnPause',
      onChange: (checked) => {
        pauseSelect.disabled = !checked;
        void this.save({ dictation: { stopOnPause: checked } });
      },
    });
    group.append(pause.row);
    const { row: pauseRow, select: pauseSelect } = createSettingsSelectRow('Pause length', {
      id: 'settingsVoicePauseSeconds',
      searchKey: 'voice.dictation.pauseSeconds',
      options: PAUSE_CHOICES.map((s) => ({ value: String(s), label: `${s} s` })),
      onChange: (value) => void this.save({ dictation: { pauseSeconds: Number(value) } }),
    });
    pauseSelect.value = String(PAUSE_CHOICES.includes(d.pauseSeconds) ? d.pauseSeconds : 2);
    pauseSelect.disabled = !d.stopOnPause;
    group.append(pauseRow);
  }

  private renderDictationNote(): void {
    const note = this.dictationNote;
    const status = this.status;
    if (!note || !status) return;
    const model = status.models.find((m) => m.id === status.dictation.model);
    if (this.settings.dictation.engine === 'provider') {
      note.textContent = 'Dictation goes to the provider chosen under “Use a provider instead”.';
    } else if (!model) {
      note.textContent = `${languageName(status.dictation.language)} is not available on this computer. Choose a provider under “Use a provider instead”.`;
    } else {
      const size = model.phase === 'installed' ? 'installed' : `${formatMb(model.downloadBytes)} download`;
      note.textContent = `${model.label} · ${model.detail} · ${size}`;
    }
  }

  // ── Read aloud ──────────────────────────────────────────────────────────

  private renderReadAloud(): void {
    const group = appendSettingsGroup(this.mount, 'Read aloud', 'The speaker button on each reply reads it to you.', 'voice.readAloud', { emphasis: true });
    const r = this.settings.readAloud;
    group.append(createSettingsToggleRow('Read aloud', {
      id: 'settingsVoiceReadAloud',
      checked: r.enabled,
      searchKey: 'voice.readAloud.enabled',
      onChange: (checked) => void this.save({ readAloud: { enabled: checked } }),
    }).row);

    this.readAloudBody = el('div', 'voice-read-aloud');
    group.append(this.readAloudBody);
    this.renderVoicePicker();

    const speedRow = el('div', 'settings-row voice-speed-row');
    speedRow.dataset.settingsSearchKey = 'voice.readAloud.speed';
    const speedLabel = el('label', 'settings-row__title', 'Speed');
    speedLabel.htmlFor = 'settingsVoiceSpeed';
    const speed = el('input', 'voice-speed');
    speed.type = 'range';
    speed.id = 'settingsVoiceSpeed';
    speed.min = '0.5';
    speed.max = '2';
    speed.step = '0.05';
    speed.value = String(r.speed);
    const speedValue = el('output', 'voice-speed__value', `${r.speed.toFixed(2)}×`);
    speed.addEventListener('input', () => { speedValue.textContent = `${Number(speed.value).toFixed(2)}×`; });
    speed.addEventListener('change', () => void this.save({ readAloud: { speed: Number(speed.value) } }));
    const speedControl = el('div', 'settings-row__control voice-speed__control');
    speedControl.append(speed, speedValue);
    speedRow.append(speedLabel, speedControl);
    group.append(speedRow);

    group.append(createSettingsToggleRow('Read replies automatically', {
      id: 'settingsVoiceAutoRead',
      checked: r.autoRead,
      searchKey: 'voice.readAloud.autoRead',
      description: 'Reads each reply in the chat you are looking at when it finishes.',
      onChange: (checked) => void this.save({ readAloud: { autoRead: checked } }),
    }).row);
  }

  private stopVoiceWatch: (() => void) | null = null;

  private renderVoicePicker(): void {
    const body = this.readAloudBody;
    body.replaceChildren();
    this.stopVoiceWatch?.();
    this.stopVoiceWatch = null;
    const r = this.settings.readAloud;
    if (r.engine === 'device') {
      const label = el('div', 'settings-row__title', 'Voice');
      const chips = el('div', 'voice-chips');
      chips.setAttribute('role', 'radiogroup');
      chips.setAttribute('aria-label', 'Voice');
      chips.dataset.settingsSearchKey = 'voice.readAloud.voice';
      for (const voice of this.status?.voices ?? []) {
        const chip = el('button', 'voice-chip');
        chip.type = 'button';
        chip.setAttribute('role', 'radio');
        chip.setAttribute('aria-checked', String(voice.id === r.voice));
        chip.title = `${voice.name}, ${voice.accent} English. Click to hear, click again to choose.`;
        chip.append(el('span', 'voice-chip__name', voice.name), el('span', 'voice-chip__meta', voice.accent === 'British' ? 'UK' : 'US'));
        chip.addEventListener('click', () => {
          if (chip.dataset.previewed === '1' || voice.id === this.settings.readAloud.voice) {
            for (const other of chips.querySelectorAll('.voice-chip')) other.setAttribute('aria-checked', 'false');
            chip.setAttribute('aria-checked', 'true');
            void this.save({ readAloud: { voice: voice.id } });
          }
          for (const other of chips.querySelectorAll<HTMLElement>('.voice-chip')) delete other.dataset.previewed;
          chip.dataset.previewed = '1';
          speak(SAMPLE_TEXT, { voice: voice.id, label: `${voice.name} sample` });
        });
        chips.append(chip);
      }
      body.append(label, chips);
      if (!this.status?.readAloud.ready) {
        body.append(el('p', 'voice-note', 'Until the voice has downloaded, replies are read with the system voice.'));
      }
    } else if (r.engine === 'system') {
      const { row, select } = createSettingsSelectRow('System voice', {
        id: 'settingsVoiceSystemVoice',
        searchKey: 'voice.readAloud.systemVoice',
        options: [{ value: '', label: 'System default' }],
        onChange: (value) => void this.save({ readAloud: { system: { voiceUri: value } } }),
      });
      body.append(row);
      const note = el('p', 'voice-note');
      body.append(note);
      this.stopVoiceWatch = watchSystemVoices((voices: SystemVoice[]) => {
        const current = this.settings.readAloud.system.voiceUri;
        select.replaceChildren(option('System default', ''));
        for (const voice of voices) select.append(option(`${voice.name} (${voice.lang})`, voice.uri));
        select.value = voices.some((v) => v.uri === current) ? current : '';
        const windows = /windows/i.test(navigator.userAgent);
        note.textContent = voices.length
          ? windows
            ? 'Windows gives apps only its older voices; voices added in Windows Settings → Speech are not listed. The on-device voices sound more natural.'
            : ''
          : 'This system offers no voices. Choose the on-device voice instead.';
      });
    } else {
      body.append(el('p', 'voice-note', 'Replies are read by the provider chosen under “Use a provider instead”.'));
    }
  }

  // ── Microphone and speaker ──────────────────────────────────────────────

  private renderDevices(): void {
    const group = appendSettingsGroup(this.mount, 'Microphone and speaker', undefined, 'voice.devices', { emphasis: true });
    const a = this.settings.audio;
    const { row: micRow, select: mic } = createSettingsSelectRow('Microphone', {
      id: 'settingsVoiceMicrophone',
      searchKey: 'voice.audio.inputDevice',
      options: [{ value: '', label: 'System default' }],
      onChange: (value) => void this.save({ audio: { inputDeviceId: value } }),
    });
    const { row: speakerRow, select: speaker } = createSettingsSelectRow('Speaker', {
      id: 'settingsVoiceSpeaker',
      searchKey: 'voice.audio.outputDevice',
      options: [{ value: '', label: 'System default' }],
      onChange: (value) => void this.save({ audio: { outputDeviceId: value } }),
    });
    group.append(micRow, speakerRow);

    const fill = async (prime: boolean) => {
      if (prime) {
        // Device names are hidden until the page may use the microphone once.
        const stream = await navigator.mediaDevices?.getUserMedia({ audio: true }).catch(() => null);
        for (const track of stream?.getTracks() ?? []) track.stop();
      }
      const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []) ?? [];
      const put = (select: HTMLSelectElement, kind: MediaDeviceKind, current: string) => {
        select.replaceChildren(option('System default', ''));
        for (const device of devices) {
          if (device.kind !== kind || device.deviceId === 'default' || !device.deviceId) continue;
          select.append(option(device.label || `${kind === 'audioinput' ? 'Microphone' : 'Speaker'} ${select.options.length}`, device.deviceId));
        }
        select.value = [...select.options].some((o) => o.value === current) ? current : '';
      };
      put(mic, 'audioinput', this.settings.audio.inputDeviceId);
      put(speaker, 'audiooutput', this.settings.audio.outputDeviceId);
      if (!devices.some((d) => d.label)) namesButton.hidden = false;
      else namesButton.hidden = true;
    };
    const namesButton = this.button('Show device names', () => void fill(true));
    namesButton.hidden = true;
    const actions = el('div', 'settings-actions');
    actions.append(namesButton);
    group.append(actions);
    void fill(false);

    const processing = el('details', 'voice-details');
    processing.append(el('summary', undefined, 'Audio processing'));
    const toggles: [string, keyof VoiceSettings['audio'], string][] = [
      ['Echo cancellation', 'echoCancellation', 'voice.audio.echoCancellation'],
      ['Noise suppression', 'noiseSuppression', 'voice.audio.noiseSuppression'],
      ['Auto gain control', 'autoGainControl', 'voice.audio.autoGainControl'],
    ];
    for (const [label, key, searchKey] of toggles) {
      processing.append(createSettingsToggleRow(label, {
        checked: Boolean(a[key]),
        searchKey,
        onChange: (checked) => void this.save({ audio: { [key]: checked } }),
      }).row);
    }
    group.append(processing);
  }

  // ── Providers ───────────────────────────────────────────────────────────

  private renderProviders(): void {
    const details = el('details', 'voice-details voice-details--group');
    details.dataset.settingsSearchKey = 'voice.provider';
    const usesProvider = this.settings.dictation.engine !== 'device' || this.settings.readAloud.engine !== 'device';
    details.open = usesProvider;
    details.append(el('summary', undefined, 'Use a provider instead'));
    this.providerBody = el('div', 'voice-provider');
    details.append(this.providerBody);
    this.mount.append(details);
    void this.fillProviders();
  }

  private async fillProviders(): Promise<void> {
    const body = this.providerBody;
    body.replaceChildren();
    const providers = (await listProviders().catch(() => ({ providers: [] }))).providers.filter((p) => p.apiKind === 'openai-v1');
    const providerOptions = [{ value: '', label: 'Choose a provider' }, ...providers.map((p) => ({ value: p.id, label: p.label }))];
    const d = this.settings.dictation;
    const r = this.settings.readAloud;

    body.append(el('p', 'voice-note', 'Any OpenAI-compatible server with /v1/audio/transcriptions or /v1/audio/speech, including a local one.'));

    const { row: dictEngineRow, select: dictEngine } = createSettingsSelectRow('Dictation', {
      id: 'settingsVoiceDictationEngine',
      searchKey: 'voice.dictation.engine',
      options: [{ value: 'device', label: 'On this computer' }, { value: 'provider', label: 'Provider' }],
      onChange: (value) => void this.save({ dictation: { engine: value as 'device' | 'provider' } }).then(() => this.fillProviders()),
    });
    dictEngine.value = d.engine;
    body.append(dictEngineRow);
    if (d.engine === 'provider') {
      const { row, select } = createSettingsSelectRow('Dictation provider', {
        searchKey: 'voice.dictation.provider',
        options: providerOptions,
        onChange: (value) => void this.save({ dictation: { provider: { providerId: value } } }),
      });
      select.value = d.provider.providerId;
      body.append(row);
      body.append(this.textRow('Dictation model', d.provider.model, 'whisper-1', (value) => this.save({ dictation: { provider: { model: value } } })));
    }

    const { row: readEngineRow, select: readEngine } = createSettingsSelectRow('Read aloud', {
      id: 'settingsVoiceReadAloudEngine',
      searchKey: 'voice.readAloud.engine',
      options: [
        { value: 'device', label: 'On this computer' },
        { value: 'system', label: 'System voice' },
        { value: 'provider', label: 'Provider' },
      ],
      onChange: (value) => void this.save({ readAloud: { engine: value as VoiceSettings['readAloud']['engine'] } }).then(() => {
        this.renderVoicePicker();
        void this.fillProviders();
      }),
    });
    readEngine.value = r.engine;
    body.append(readEngineRow);
    if (r.engine === 'provider') {
      const { row, select } = createSettingsSelectRow('Read-aloud provider', {
        searchKey: 'voice.readAloud.provider',
        options: providerOptions,
        onChange: (value) => void this.save({ readAloud: { provider: { providerId: value } } }),
      });
      select.value = r.provider.providerId;
      body.append(row);
      body.append(this.textRow('Read-aloud model', r.provider.model, 'tts-1', (value) => this.save({ readAloud: { provider: { model: value } } })));
      body.append(this.textRow('Provider voice', r.provider.voice, 'alloy', (value) => this.save({ readAloud: { provider: { voice: value } } })));
    }
  }

  private textRow(label: string, value: string, placeholder: string, onSave: (value: string) => Promise<void>): HTMLElement {
    const { row, input } = createSettingsInputRow(label, { placeholder });
    input.value = value;
    input.addEventListener('change', () => void onSave(input.value.trim()));
    return row;
  }

  // ── Storage ─────────────────────────────────────────────────────────────

  private async loadLegacy(): Promise<void> {
    const res = await fetch('/api/voice/legacy', { cache: 'no-store' }).catch(() => null);
    this.legacy = res?.ok ? ((await res.json()) as LegacyStatus) : null;
    this.renderStorage();
  }

  private renderStorage(): void {
    const host = this.storageGroup;
    if (!host) return;
    host.replaceChildren();
    const group = appendSettingsGroup(host, 'Storage', undefined, 'voice.storage');
    const installed = (this.status?.models ?? []).filter((m) => m.phase === 'installed');
    const used = installed.reduce((sum, m) => sum + m.diskBytes, 0);
    group.append(this.storageRow(
      'Voice models',
      installed.length ? `${formatMb(used)} · ${installed.map((m) => m.label).join(', ')}` : 'None downloaded',
      installed.length ? this.button('Remove', () => void this.removeModels(), 'danger') : null,
    ));
    if (this.legacy && this.legacy.bytes > 0) {
      group.append(this.storageRow(
        'Old voice runtime',
        `${formatMb(this.legacy.bytes)} from an earlier version of Minnow, no longer used`,
        this.button('Remove', () => void this.removeLegacy(), 'danger'),
      ));
    }
    const credits = el('p', 'voice-note voice-credits');
    credits.textContent = 'Speech recognition: NVIDIA Parakeet (CC-BY-4.0). Voice: Kokoro (Apache-2.0). Both run with sherpa-onnx.';
    group.append(credits);
  }

  private storageRow(title: string, detail: string, action: HTMLElement | null): HTMLElement {
    const row = el('div', 'settings-row voice-storage-row');
    const label = el('div', 'settings-row__label');
    label.append(el('span', 'settings-row__title', title), el('span', 'settings-row__desc', detail));
    row.append(label);
    if (action) {
      const control = el('div', 'settings-row__control');
      control.append(action);
      row.append(control);
    }
    return row;
  }

  private async removeModels(): Promise<void> {
    if (!window.confirm('Remove the downloaded voice models? On-device voice downloads them again the next time you use it.')) return;
    stopSpeaking();
    await post('/api/voice/models/remove');
    this.status = await fetchStatus();
    this.renderStatusCard();
    this.renderStorage();
  }

  private async removeLegacy(): Promise<void> {
    if (!window.confirm('Remove the old voice runtime and its models? This cannot be undone.')) return;
    const res = await post('/api/voice/legacy/remove');
    this.legacy = res?.ok ? ((await res.json()) as LegacyStatus) : this.legacy;
    this.renderStorage();
  }

  dispose(): void {
    this.feed?.close();
    this.feed = null;
    this.stopVoiceWatch?.();
    this.trial?.cancel();
    this.trial = null;
  }
}

let page: VoicePage | null = null;

/** Render Settings → Voice into `mount`. */
export async function renderVoiceSettings(mount: HTMLElement): Promise<void> {
  page?.dispose();
  page = new VoicePage(mount);
  await page.render();
}

/** Close the page's live feed and any Try it session. */
export function disposeVoiceSettings(): void {
  page?.dispose();
  page = null;
}
