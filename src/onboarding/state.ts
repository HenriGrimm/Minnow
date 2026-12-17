/**
 * Onboarding persistence — server file wins over localStorage mirror.
 */

import { markOnboardingComplete } from './persistence';
export {
  loadOnboardingState,
  saveOnboardingState,
  markOnboardingComplete,
  resetOnboardingForRerun,
  tryClaimOnboardingOverlay,
  renewOnboardingOverlayClaim,
  releaseOnboardingOverlayClaim,
} from './persistence';
import { sessionState } from '../state/sessions';
import type { OnboardingPersistedState } from './types';
import { hasExistingChatMessageHistory } from './state-core';

export {
  buildOnboardingContext,
  createDefaultOnboardingState,
  hasExistingChatMessageHistory,
  hasUserConfiguredProviderIds,
  isOnboardingComplete,
  recordStepProgress,
} from './state-core';

function hasRealChatHistory(): boolean {
  return hasExistingChatMessageHistory(sessionState?.chats);
}

/**
 * Existing installs skip setup silently, but only once a model has answered
 * here: a chat with messages. A registered provider alone is not enough; it
 * may never have answered (wrong URL, server not running), which is exactly
 * when the first-run setup helps.
 */
export async function migrateExistingUsersIfNeeded(
  state: OnboardingPersistedState,
): Promise<OnboardingPersistedState> {
  if (state.completedAt) return state;
  if (state.lastStep || Object.keys(state.steps).length > 0) return state;
  if (state.overlayOwner && Number(state.overlayExpiresAt) > Date.now()) return state;
  if (!hasRealChatHistory()) return state;
  return markOnboardingComplete(state);
}
