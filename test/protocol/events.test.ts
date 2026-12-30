import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HOOK_LIMITS, encodeHookIngress, encodeSseEvent, parseHookIngress, parseLastEventId } from '../../src/protocol/events.ts';

describe('hook ingress', () => {
  it('round-trips a versioned body', () => {
    const raw = encodeHookIngress('claude', 'notification', { message: 'hi' });
    assert.deepEqual(parseHookIngress(raw), { ok: true, body: { v: 1, agent: 'claude', event: 'notification', payload: { message: 'hi' } } });
    assert.deepEqual(parseHookIngress('{"v":1,"agent":"pi","event":"agent-end"}'), { ok: true, body: { v: 1, agent: 'pi', event: 'agent-end', payload: null } });
  });

  it('refuses other versions, agents, event names and extra keys', () => {
    const reason = (raw: string) => {
      const r = parseHookIngress(raw);
      return r.ok ? 'ok' : r.reason;
    };
    assert.equal(reason('{"agent":"claude","event":"stop","payload":{}}'), 'unsupported_version');
    assert.equal(reason('{"v":2,"agent":"claude","event":"stop","payload":{}}'), 'unsupported_version');
    assert.equal(reason('{"v":1,"agent":"vim","event":"stop","payload":{}}'), 'bad_field');
    assert.equal(reason('{"v":1,"agent":"claude","event":"Stop!","payload":{}}'), 'bad_field');
    assert.equal(reason('{"v":1,"agent":"claude","event":"stop","payload":{},"sessionId":"x"}'), 'bad_field');
    assert.equal(reason('{"v":1,"agent":"claude","event":"stop","payload":{"__proto__":{}}}'), 'forbidden_key');
    assert.equal(reason('[]'), 'not_object');
    assert.equal(reason(`{"v":1,"agent":"claude","event":"stop","payload":"${'x'.repeat(HOOK_LIMITS.maxBodyBytes)}"}`), 'too_large');
    assert.equal(reason(`{"v":1,"agent":"claude","event":"stop","payload":${'['.repeat(40)}${']'.repeat(40)}}`), 'too_deep');
  });
});

describe('SSE', () => {
  it('encodes events with a versioned body and an instance-scoped id', () => {
    const text = encodeSseEvent({ v: 1, id: 12, instanceId: 'c_abc', type: 'attention.changed', data: { sessionId: 's', attention: 'review' } });
    assert.equal(text, 'id: c_abc:12\nevent: attention.changed\ndata: {"v":1,"id":12,"instanceId":"c_abc","type":"attention.changed","data":{"sessionId":"s","attention":"review"}}\n\n');
    assert.ok(!text.slice(0, -2).includes('\n\n'));
  });

  it('parses Last-Event-ID or asks for a reset', () => {
    assert.deepEqual(parseLastEventId('c_abc:12'), { instanceId: 'c_abc', id: 12 });
    for (const bad of [undefined, '', '12', 'c_abc:', 'c_abc:-1', 'c_abc:01', 'c abc:1', `c:${'9'.repeat(17)}`]) {
      assert.equal(parseLastEventId(bad), undefined, String(bad));
    }
  });
});
