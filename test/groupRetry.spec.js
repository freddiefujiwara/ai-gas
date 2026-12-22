// /ai group: a first send whose response is cut off right after group creation
// must not add rooms or requests when the client retries with the same IDs.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

const roomId = 'retry-room-0001';
const messageId = 'retry-msg-0001';
const text = '@all 初回の依頼';
let f;
const api = (data, method) => f.api({ app: 'ai', ...data }, method);
const create = (extra) => api({ action: 'group_create', clientGroupId: roomId, title: '再送テスト', ...extra });
const send = (extra) => api({ action: 'group_send', groupId: roomId, clientMessageId: messageId, text, ...extra });
const count = (channel) => f.writes.filter((w) => w.channel === channel).length;
const wakes = (type) => f.calls.filter((c) => c.type === type).length;
const totals = () => ({
  rooms: api({ action: 'group_list' }).groups.length,
  listRows: api({ action: 'list' }, 'GET').requests.length,
  group: count('CGROUP'), muse: count('CMUSE'), instinct: count('DINSTINCT'), duet: count('CDUET'),
  museWake: wakes('muse-wake'), duetWake: wakes('duet-wake'),
});
const once = { rooms: 1, listRows: 1, group: 2, muse: 1, instinct: 1, duet: 1, museWake: 1, duetWake: 1 };

beforeEach(() => { f = installGroupFixture(); });
afterEach(() => f.dispose());

describe('group retry after a cut-off first send', () => {
  it('lost group_create response: retrying create and send keeps one room', () => {
    f.options.loseSharedResult = true;
    f.options.failRead = 'CGROUP';
    expect(create().ok).toBe(false); // root posted, but neither the response nor reconciliation confirmed it
    f.options.loseSharedResult = false;
    f.options.failRead = '';
    expect(create().group.id).toBe(roomId);
    expect(count('CGROUP')).toBe(1);
    expect(send().ok).toBe(true);
    expect(totals()).toEqual(once);
  });

  it('server finished but the response never arrived: resend returns the same message', () => {
    expect(create().ok).toBe(true);
    const first = send();
    expect(first.ok).toBe(true);
    const again = send();
    expect(again.message.id).toBe(first.message.id);
    expect(again.message.clientMessageId).toBe(messageId);
    expect(totals()).toEqual(once);
  });

  it('server stopped after the shared post: resend completes the remaining dispatch without duplicates', () => {
    expect(create().ok).toBe(true);
    f.options.loseSharedResult = true;
    f.options.failRead = 'CGROUP';
    expect(send().ok).toBe(false);
    expect([count('CGROUP'), count('CMUSE'), count('DINSTINCT'), count('CDUET')]).toEqual([2, 0, 0, 0]);
    f.options.loseSharedResult = false;
    f.options.failRead = '';
    expect(send().message.deliveries.map((d) => d.state)).toEqual(['sent', 'sent', 'sent']);
    expect(totals()).toEqual(once);
  });

  it('repeated retries (create + send, three times) never increase counts', () => {
    for (let i = 0; i < 3; i++) {
      expect(create().ok).toBe(true);
      expect(send().ok).toBe(true);
    }
    expect(totals()).toEqual(once);
  });

  it('a retry with the same IDs but changed content is refused without writing', () => {
    expect(create().ok).toBe(true);
    expect(send().ok).toBe(true);
    const before = f.writes.length;
    expect(create({ title: '別タイトル' }).ok).toBe(false);
    expect(send({ text: '@all 書き換え' }).ok).toBe(false);
    expect(f.writes.length).toBe(before);
    expect(totals()).toEqual(once);
  });

  it('control: a genuinely new message adds exactly one request per recipient', () => {
    expect(create().ok).toBe(true);
    expect(send().ok).toBe(true);
    expect(send({ clientMessageId: 'retry-msg-0002', text: '@Duet 次の依頼' }).ok).toBe(true);
    expect(totals()).toEqual({ ...once, group: 3, duet: 2, duetWake: 2 });
  });
});
