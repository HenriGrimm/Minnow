import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isPlanPath, normalizePlanPath } from '../../../src/chat/plans/plan-path.ts';

describe('saved plan paths', () => {
  test('accepts markdown under documentation/plans root', () => {
    assert.equal(isPlanPath('documentation/plans/feature-foo.md'), true);
    assert.equal(
      normalizePlanPath('documentation/plans/feature-foo.md'),
      'documentation/plans/feature-foo.md',
    );
  });

  test('accepts nested dirs outside references and verification', () => {
    assert.equal(isPlanPath('documentation/plans/Build out/step-01.md'), true);
  });

  test('rejects references subtree', () => {
    assert.equal(
      isPlanPath('documentation/plans/references/mode-sources.md'),
      false,
    );
    assert.equal(
      normalizePlanPath('documentation/plans/references/mode-sources.md'),
      undefined,
    );
  });

  test('rejects verification subtree', () => {
    assert.equal(
      isPlanPath('documentation/plans/verification/step-05.md'),
      false,
    );
  });

  test('rejects paths outside documentation/plans', () => {
    assert.equal(isPlanPath('src/main.ts'), false);
    assert.equal(isPlanPath('plans/foo.md'), false);
  });
});
