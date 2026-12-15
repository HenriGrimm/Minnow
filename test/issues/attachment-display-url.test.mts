import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  canonicalIssueAttachmentSrc,
  isIssueAttachmentRouteUrl,
  issueAttachmentUrl,
} from '../../src/state/issue-attachments-api.ts';

const ESCAPING_PATHS = [
  '/api/issues/attachments/../../api/config',
  '/api/issues/attachments/./../../api/config?key=a',
  '/api/issues/attachments/%2e%2e/%2e%2e/api/config',
  '/api/issues/attachments/%2E%2E/api/config',
  '/api/issues/attachments/.%2e/api/config',
  '/api/issues/attachments\\..\\..\\api\\config',
  '/api/issues/attachments?key=a\\b',
  '/api/issues/attachmentsevil?key=a%2Fb.png',
  '/api/issues/attachments#/../x',
  '/api/issues/attachments?key=a\tb',
];

test('only the exact attachment route counts as an attachment URL', () => {
  assert.equal(isIssueAttachmentRouteUrl('/api/issues/attachments?key=MIN-1%2Fscreen.png'), true);
  assert.equal(isIssueAttachmentRouteUrl(issueAttachmentUrl({ path: '/h/MIN-1/a (1).png' })), true);
  for (const src of ESCAPING_PATHS) assert.equal(isIssueAttachmentRouteUrl(src), false, src);
});

test('canonicalIssueAttachmentSrc removes auth params from stored URLs', () => {
  assert.equal(
    canonicalIssueAttachmentSrc(
      '/api/issues/attachments?key=MIN-1%2Fscreen.png&token=test-session-token&workspace=%2Frepo',
    ),
    issueAttachmentUrl({ path: 'C:/home/issues/attachments/MIN-1/screen.png' }),
  );
});
