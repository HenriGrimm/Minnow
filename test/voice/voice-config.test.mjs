/**
 * Voice settings v2: defaults that work with no setup, a v1 block read as v2,
 * and partial saves that only touch the fields they name.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  defaultVoiceConfig,
  isLegacyVoiceConfig,
  normalizeVoiceConfig,
  readVoiceConfig,
} from '../../server/config/voice-config.js';
import { dictationLanguage, dictationModelId, wantedModelIds } from '../../server/voice/config.js';
import { dictationModelFor } from '../../server/voice/catalog.js';

describe('voice settings', () => {
  test('the defaults run on this computer, follow the system language and need nothing set', () => {
    const config = defaultVoiceConfig();
    assert.equal(config.version, 2);
    assert.equal(config.dictation.enabled, true);
    assert.equal(config.dictation.engine, 'device');
    assert.equal(config.dictation.language, '');
    assert.equal(config.readAloud.engine, 'device');
    assert.equal(config.readAloud.voice, 'af_heart');
    assert.equal(config.readAloud.autoRead, false);
  });

  test('a v1 block is read as v2, keeping what someone chose and dropping the old engines', () => {
    const v1 = {
      stt: { enabled: true, backend: 'provider', provider: { providerId: 'openai', model: 'whisper-1', language: 'de' } },
      tts: { enabled: true, backend: 'browser', browser: { voiceUri: 'Microsoft Hazel', rate: 1.25 }, local: { modelId: 'Qwen/Qwen3-TTS' } },
      limits: { silenceTimeoutSeconds: 2.6, maxDurationSeconds: 120 },
      audio: { inputDeviceId: 'mic-2', echoCancellation: false },
    };
    assert.equal(isLegacyVoiceConfig(v1), true);
    const v2 = readVoiceConfig(v1);
    assert.equal(v2.version, 2);
    assert.deepEqual(v2.dictation.provider, { providerId: 'openai', model: 'whisper-1' });
    assert.equal(v2.dictation.engine, 'provider');
    assert.equal(v2.dictation.language, 'de');
    assert.equal(v2.dictation.pauseSeconds, 2.5);
    assert.equal(v2.readAloud.engine, 'system');
    assert.equal(v2.readAloud.system.voiceUri, 'Microsoft Hazel');
    assert.equal(v2.readAloud.speed, 1.25);
    assert.equal(v2.audio.inputDeviceId, 'mic-2');
    assert.equal(v2.audio.echoCancellation, false);
    assert.equal(v2.audio.noiseSuppression, true);
    assert.equal('stt' in v2, false);
  });

  test("v1's default English is not kept, so dictation follows the system language", () => {
    const v2 = readVoiceConfig({ stt: { backend: 'builtin', language: 'en' }, tts: { backend: 'local' } });
    assert.equal(v2.dictation.language, '');
    assert.equal(v2.dictation.engine, 'device');
    assert.equal(v2.readAloud.engine, 'device', 'the old local engine becomes the new on-device one');
  });

  test('a partial save changes only the fields it names', () => {
    const existing = normalizeVoiceConfig({ readAloud: { voice: 'bm_george', speed: 1.3 } }, defaultVoiceConfig());
    const next = normalizeVoiceConfig({ audio: { outputDeviceId: 'speakers' } }, existing);
    assert.equal(next.readAloud.voice, 'bm_george');
    assert.equal(next.readAloud.speed, 1.3);
    assert.equal(next.audio.outputDeviceId, 'speakers');
    assert.equal(next.audio.echoCancellation, true);
  });

  test('values out of range or of the wrong kind are refused', () => {
    const next = normalizeVoiceConfig({
      dictation: { engine: 'whisper', pauseSeconds: 99, language: 'not a language' },
      readAloud: { voice: '../../etc', speed: 9, engine: 'qwen' },
    }, defaultVoiceConfig());
    assert.equal(next.dictation.engine, 'device');
    assert.ok(next.dictation.pauseSeconds <= 10);
    assert.equal(next.dictation.language, '');
    assert.equal(next.readAloud.voice, 'af_heart');
    assert.equal(next.readAloud.speed, 2);
    assert.equal(next.readAloud.engine, 'device');
  });
});

describe('which models a setup needs', () => {
  test('English uses the small model, other languages and Higher accuracy the multilingual one', () => {
    assert.equal(dictationModelFor('en', false), 'dictation-en');
    assert.equal(dictationModelFor('en', true), 'dictation-multilingual');
    assert.equal(dictationModelFor('de', false), 'dictation-multilingual');
    assert.equal(dictationModelFor('ja', false), null);
  });

  test('the language follows the setting, then the page locale', () => {
    const config = defaultVoiceConfig();
    assert.equal(dictationLanguage(config, 'fr-FR'), 'fr');
    assert.equal(dictationModelId(config, 'fr-FR'), 'dictation-multilingual');
    config.dictation.language = 'en';
    assert.equal(dictationLanguage(config, 'fr-FR'), 'en');
  });

  test('only on-device features want a download', () => {
    const config = defaultVoiceConfig();
    assert.deepEqual(wantedModelIds(config, 'en-GB'), ['dictation-en', 'speech-kokoro']);
    config.readAloud.engine = 'system';
    config.dictation.engine = 'provider';
    assert.deepEqual(wantedModelIds(config, 'en-GB'), []);
    config.dictation.engine = 'device';
    config.dictation.enabled = false;
    assert.deepEqual(wantedModelIds(config, 'en-GB'), []);
  });
});
