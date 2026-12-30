import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WISP_TICKET_TTL_SECONDS,
  mintWispTicket,
  verifyWispTicket,
} from '../src/domain/proxy/ticket.mjs';

test('mintWispTicket defaults to 300s TTL, bounds env override, and verifies claims', () => {
  const env = { NODE_ENV: 'test', WISP_TICKET_SECRET: 'test-wisp-secret-at-least-32-chars!!' };
  const minted = mintWispTicket(
    { accountId: 'acc-1', sessionId: 'sess-1', sessionType: 'WEB_APP' },
    env,
  );
  assert.equal(DEFAULT_WISP_TICKET_TTL_SECONDS, 300);
  assert.equal(minted.ttlSeconds, 300);
  const verified = verifyWispTicket(minted.ticket, env);
  assert.equal(verified.valid, true);
  assert.equal(verified.claims.sub, 'acc-1');
  assert.equal(verified.claims.sid, 'sess-1');
});
