/**
 * One way to report a voice problem everywhere: a notification that says
 * what happened and offers the fix the server named.
 */

import { notify, type NotifyAction } from '../ui/toast';

export interface VoiceProblem {
  code: string;
  message: string;
  action?: 'open-voice-settings' | 'retry' | 'allow-microphone' | 'download';
}

function openVoiceSettings(): void {
  void import('../ui/settings-page').then((m) => m.openSettings('voice'));
}

/** Show `problem` with its fix; `retry` runs when the fix is to try again. */
export function reportVoiceProblem(problem: VoiceProblem, retry?: () => void): void {
  const actions: NotifyAction[] = [];
  if (problem.action === 'retry' && retry) {
    actions.push({ label: 'Try again', variant: 'primary', run: () => retry() });
  }
  if (problem.action === 'download') {
    actions.push({
      label: 'Resume download',
      variant: 'primary',
      run: async () => {
        await fetch('/api/voice/models/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ locale: navigator.language }),
        }).catch(() => undefined);
      },
    });
  }
  if (problem.action === 'allow-microphone') {
    problem = {
      ...problem,
      message: `${problem.message} Allow microphone access for Minnow in your system's privacy settings, then try again.`,
    };
  }
  notify({
    tone: 'error',
    icon: 'mic',
    source: 'Voice',
    message: problem.message,
    dedupeKey: `voice:${problem.code}`,
    ...(problem.action === 'open-voice-settings' || problem.action === 'download'
      ? { open: openVoiceSettings, openLabel: 'Open Settings → Voice' }
      : {}),
    ...(actions.length ? { actions } : {}),
  });
}
