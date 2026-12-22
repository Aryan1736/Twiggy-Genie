import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInvitationUrl, parseInvitationFragment } from '../web/src/utils/group-invite.ts';
import { parseGroupStreamRecord } from '../web/src/api/group-stream.ts';

test('parseInvitationFragment accepts exact /groups/join#<43-char-token> and rejects invalid forms', () => {
  const validToken = 'A'.repeat(43);
  assert.equal(parseInvitationFragment('/groups/join', `#${validToken}`), validToken);
  assert.equal(parseInvitationFragment('/groups/join/', `#${validToken}`), validToken);
  assert.equal(parseInvitationFragment('/other', `#${validToken}`), null);
  assert.equal(parseInvitationFragment('/groups/join', '#too-short'), null);
  assert.equal(parseInvitationFragment('/groups/join', `#${'A'.repeat(44)}`), null);
  assert.equal(parseInvitationFragment('/groups/join', ''), null);
  assert.equal(buildInvitationUrl('https://twiggy.example', `/groups/join#${validToken}`), `https://twiggy.example/groups/join#${validToken}`);
});

test('parseGroupStreamRecord parses valid frames, ignores comments, and rejects mismatches or leaked fields', () => {
  assert.equal(parseGroupStreamRecord(': heartbeat\n'), null);

  const frame = {
    id: '11111111-1111-4111-8111-111111111111:4:OPEN',
    group_id: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    status: 'OPEN',
    event: { type: 'updated', at: '2026-12-22T12:00:00.000Z' }
  };
  const parsed = parseGroupStreamRecord(
    `id: ${frame.id}\nevent: updated\ndata: ${JSON.stringify(frame)}`
  );
  assert.deepEqual(parsed, frame);

  assert.throws(() => parseGroupStreamRecord(
    `id: wrong\nevent: updated\ndata: ${JSON.stringify(frame)}`
  ));
  assert.throws(() => parseGroupStreamRecord(
    `id: ${frame.id}\nevent: updated\ndata: ${JSON.stringify({ ...frame, address: 'secret' })}`
  ));
  assert.throws(() => parseGroupStreamRecord('id: x\nevent: updated\ndata: not-json'));
});
