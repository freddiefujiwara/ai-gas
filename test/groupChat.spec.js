import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { groupMentions } from '../src/groupChat.js';
import { doGet } from '../src/Code.js';
import { installGroupFixture } from './helpers/groupFixture.js';

const roomId = 'group-uuid-0001';
const messageId = 'message-uuid-0001';
let f;
const api = (data, method) => f.api({ app: 'ai', ...data }, method);
const create = (id = roomId) => api({ action: 'group_create', clientGroupId: id, title: 'テストの会話' });
const send = (text, extra) => api({ action: 'group_send', groupId: roomId, clientMessageId: messageId, text, ...extra });
const read = (extra) => api({ action: 'group_read', groupId: roomId, ...extra }, 'GET');
const count = (channel) => f.writes.filter((w) => w.channel === channel).length;

beforeEach(() => { f = installGroupFixture(); });
afterEach(() => f.dispose());

describe('group chat', () => {
  it('ignores quoted, escaped, code, linked and filename mentions', () => {
    expect(groupMentions('> @all\n```text\n@Duet\n```\n`@Muse`\n\\@Instinct\n'
      + 'https://example.test/@all [@Duet](https://foo.test) sample@all.test @Muse.jpg'
      + '\n@Instinctにお願いします')).toEqual(['instinct']);
    expect(groupMentions('@ALL @Duet @muse')).toEqual(['muse', 'instinct', 'duet']);
  });

  it('requires an enabled private non-shared destination and a web session, not the API token', () => {
    expect(api({ action: 'group_list' }).capabilities).toEqual({ groupChat: true });
    expect(api({ action: 'list' }, 'GET').capabilities).toEqual({ duet: true, groupChat: true });
    expect(api({ action: 'group_list', sessionToken: '', token: f.settings.API_TOKEN }).ok).toBe(false);
    expect(api({ action: 'group_create', app: 'xuexi', clientGroupId: roomId, title: 'hidden' }).ok).toBe(false);
    f.channels.CGROUP.is_ext_shared = true;
    expect(create().ok).toBe(false);
    f.channels.CGROUP.is_ext_shared = false;
    f.channels.CGROUP.is_private = false;
    expect(create().ok).toBe(false);
    expect(f.writes).toHaveLength(0);
  });

  it('stores text in Slack only; record-only and repeated client IDs never trigger agents', () => {
    expect(create().group.id).toBe(roomId);
    expect(create().ok).toBe(true);
    const text = '日記をメモ\n> @all\n絵と <文字>';
    const sent = send(text);
    expect(sent.message).toMatchObject({ clientMessageId: messageId, author: 'user', text, deliveries: [] });
    expect(send(text).ok).toBe(true);
    expect(send('変えた文').ok).toBe(false);
    expect(read().messages.map((m) => m.text)).toEqual([text]);
    expect(f.writes.map((w) => w.channel)).toEqual(['CGROUP', 'CGROUP']);
    expect(JSON.stringify(f.sheets.group_chat_records.rows)).not.toContain('日記');
  });

  it('preserves leading Markdown indentation before detecting mentions', () => {
    expect(create().ok).toBe(true);
    const text = '    @all\n「@Muse」と書かれていました。';
    expect(send(text).message).toMatchObject({ text, deliveries: [] });
    expect(read().messages[0].text).toBe(text);
    expect(f.writes.map((w) => w.channel)).toEqual(['CGROUP', 'CGROUP']);
  });

  it('writes Drive references before posting/linking and retains them for legacy orphan cleanup', () => {
    expect(create().ok).toBe(true);
    f.files.set('img-dummy', { name: '@all.png', mime: 'image/png' });
    f.options.beforeGroupPost = (p, flushCount, rows) => {
      if (p.thread_ts) {
        expect(flushCount).toBeGreaterThan(1);
        expect(JSON.stringify(rows)).toContain('img-dummy');
      }
    };
    expect(send('@Muse 添付を確認', { attachments: [{ fileId: 'img-dummy' }] }).message.deliveries)
      .toEqual([{ recipient: 'muse', state: 'sent' }]);
    expect(f.writes.map((w) => w.channel)).toEqual(['CGROUP', 'CGROUP', 'CMUSE']);
    expect(f.writes[1].text).toContain('https://lh3.googleusercontent.com/d/img-dummy');
    expect(f.writes[2].text).toContain('thread_ts: ' + f.writes[0].ts);
    expect(f.calls.filter((c) => c.type === 'muse-wake')).toHaveLength(1);
    expect(read().messages[0]).toMatchObject({ text: '@Muse 添付を確認', attachments: [{ fileId: 'img-dummy' }] });
    delete f.settings.SLACK_GROUP_CHANNEL_ID;
    expect(api({ action: 'attachment_ids' }).fileIds).toContain('img-dummy');
    expect(api({ action: 'list' }, 'GET').requests).toEqual([]);
  });

  it('refuses missing/unsupported attachments and a second video, without notifying', () => {
    expect(create().ok).toBe(true);
    expect(send('@all', { attachments: [{ fileId: 'missing' }] }).ok).toBe(false);
    f.files.set('first', { name: 'a.mp4', mime: 'video/mp4' });
    f.files.set('second', { name: 'b.mp4', mime: 'video/mp4' });
    expect(send('@all', { attachments: [{ fileId: 'first' }, { fileId: 'second' }] }).ok).toBe(false);
    expect(f.writes).toHaveLength(1);
  });

  it('makes @all partial delivery observable and reconciles an accepted-but-lost send without duplicate posts', () => {
    expect(create().ok).toBe(true);
    f.options.loseRouteResult = 'CMUSE';
    const text = '@all test <!channel>';
    expect(send(text).message.deliveries).toEqual([
      { recipient: 'muse', state: 'unknown' },
      { recipient: 'instinct', state: 'sent' },
      { recipient: 'duet', state: 'sent' },
    ]);
    expect(f.writes[2].text).not.toContain('<!channel>');
    expect(read().messages[0].deliveries.every((d) => d.state === 'sent')).toBe(true);
    expect(send(text).ok).toBe(true);
    expect(count('CGROUP')).toBe(2);
    expect(count('CMUSE')).toBe(1);
    expect(count('DINSTINCT')).toBe(1);
    expect(count('CDUET')).toBe(1);
    expect(f.calls.filter((c) => c.type === 'duet-wake')).toHaveLength(1);
  });

  it('does not repost when shared Slack write succeeded but its response and reconciliation were lost', () => {
    expect(create().ok).toBe(true);
    f.options.loseSharedResult = true;
    f.options.failRead = 'CGROUP';
    expect(send('@Muse once').ok).toBe(false);
    expect(count('CMUSE')).toBe(0);
    f.options.failRead = '';
    expect(send('@Muse once').ok).toBe(true);
    expect(count('CGROUP')).toBe(2);
    expect(count('CMUSE')).toBe(1);
  });

  it('collects exact linked replies, distinguishes receipt/final, and never re-triggers or duplicates', () => {
    expect(create().ok).toBe(true);
    const secondId = 'group-uuid-0002';
    expect(create(secondId).ok).toBe(true);
    expect(send('@Duet first').ok).toBe(true);
    expect(send('@Duet second', { clientMessageId: 'message-uuid-0002', groupId: secondId }).ok).toBe(true);
    const [one, two] = f.writes.filter((m) => m.channel === 'CDUET');
    f.addReply('CDUET', two.ts, '【Duet】（本回答）other room', 'UDUET');
    f.addReply('CDUET', one.ts, '【Duet】fake sender', 'UBAD');
    f.addReply('CDUET', one.ts, '【Duet】fake channel', 'UDUET', { channel: 'COTHER' });
    f.addReply('CDUET', one.ts, '【Duet・受付】受付済み', 'UDUET');
    expect(read().messages.map((m) => m.text)).toEqual(['@Duet first', '受付済み']);
    f.addReply('CDUET', one.ts, '【Duet】（本回答）結果 @all', 'UDUET');
    f.clearCollectDebounce();
    expect(read().messages.map((m) => m.text)).toEqual(['@Duet first', '受付済み', '結果 @all']);
    expect(read().messages[0].deliveries).toEqual([{ recipient: 'duet', state: 'final' }]);
    f.clearCollectDebounce();
    expect(read().messages).toHaveLength(3);
    expect(read({ groupId: secondId }).messages.map((m) => m.text)).toEqual(['@Duet second', 'other room']);
    expect([count('CMUSE'), count('DINSTINCT'), count('CDUET')]).toEqual([0, 0, 2]);
  });

  it('deletes a group by tombstone: list, read and send no longer see it', () => {
    expect(create().ok).toBe(true);
    expect(send('メモ').ok).toBe(true);
    expect(api({ action: 'group_delete', groupId: roomId })).toEqual({ ok: true, deleted: roomId });
    expect(api({ action: 'group_list' }).groups).toEqual([]);
    expect(read().ok).toBe(false);
    expect(send('after delete', { clientMessageId: 'message-uuid-0002' }).ok).toBe(false);
    // Deleting again or an unknown group is a clear error, not a silent ok.
    expect(api({ action: 'group_delete', groupId: roomId }).ok).toBe(false);
    expect(api({ action: 'group_delete', groupId: 'group-uuid-9999' }).ok).toBe(false);
    expect(api({ action: 'group_delete', groupId: 'bad id!' }).ok).toBe(false);
    // The Slack thread itself is left in place.
    expect(count('CGROUP')).toBe(2);
    // A deleted ID cannot be reused for a new group.
    expect(create().ok).toBe(false);
  });

  it('paginates Slack and does not treat a plain reply as confirmed final', () => {
    expect(create().ok).toBe(true);
    expect(send('@Instinct question').ok).toBe(true);
    const parent = f.writes.find((w) => w.channel === 'DINSTINCT');
    f.addReply('DINSTINCT', parent.ts, 'I have an answer', 'UINSTINCT');
    expect(read().messages[0].deliveries).toEqual([{ recipient: 'instinct', state: 'reply' }]);
    f.options.pageSize = 2;
    const first = read();
    expect(first.messages).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    expect(read({ cursor: first.nextCursor }).messages[0].text).toBe('I have an answer');
  });

  it('rides in the request list as engine group and deletes via the request delete action', () => {
    expect(create().ok).toBe(true);
    const list = api({ action: 'list' }, 'GET');
    expect(list.requests).toEqual([expect.objectContaining({
      id: roomId, title: 'テストの会話', engine: 'group', status: 'sent', round: 1, kind: 'chat',
    })]);
    // Without a web session (API token only) groups stay out of the list.
    expect(api({ action: 'list', sessionToken: '', token: f.settings.API_TOKEN }, 'GET').requests).toEqual([]);
    expect(api({ action: 'delete', id: roomId })).toEqual({ ok: true, id: roomId });
    expect(api({ action: 'list' }, 'GET').requests).toEqual([]);
    expect(api({ action: 'delete', id: roomId }).ok).toBe(false);
  });

  it('list row status follows delivery/reply state like a normal conversation', () => {
    expect(create().ok).toBe(true);
    const row = () => api({ action: 'list' }, 'GET').requests[0];
    expect(row()).toMatchObject({ status: 'sent', round: 1 });
    expect(send('@Duet 質問').ok).toBe(true);
    expect(row()).toMatchObject({ status: 'pending', round: 1 });
    expect(row().last_reply_id).toBeUndefined();
    const parent = f.writes.find((w) => w.channel === 'CDUET');
    f.addReply('CDUET', parent.ts, '【Duet】（本回答）答え', 'UDUET');
    expect(read().messages.map((m) => m.text)).toEqual(['@Duet 質問', '答え']);
    expect(row()).toMatchObject({ status: 'replied', round: 1 });
    expect(row().last_reply_id).toBeTruthy();
    expect(send('@Duet 続き', { clientMessageId: 'message-uuid-0002' }).ok).toBe(true);
    expect(row()).toMatchObject({ status: 'pending', round: 2 });
  });

  it('delete_all for chat tombstones groups too, translate delete_all does not', () => {
    expect(create().ok).toBe(true);
    expect(api({ action: 'delete_all', kind: 'translate' }).deleted).toBe(0);
    expect(api({ action: 'list' }, 'GET').requests).toHaveLength(1);
    expect(api({ action: 'delete_all', kind: 'chat' }).deleted).toBe(1);
    expect(api({ action: 'list' }, 'GET').requests).toEqual([]);
  });

  it('lists group replies in the RSS feed with sender, link and stable guid', () => {
    f.settings.RSS_TOKEN = 'rss-dummy';
    const rss = () => doGet({ parameter: { action: 'rss', token: 'rss-dummy' } }).text;
    expect(create().ok).toBe(true);
    expect(send('@all 質問').ok).toBe(true);
    const duetParent = f.writes.find((w) => w.channel === 'CDUET');
    const instinctParent = f.writes.find((w) => w.channel === 'DINSTINCT');
    f.addReply('CDUET', duetParent.ts, '【Duet・受付】受付だけ', 'UDUET');
    f.addReply('DINSTINCT', instinctParent.ts, 'Instinctの答え', 'UINSTINCT');
    f.addReply('CDUET', duetParent.ts, '【Duet】（本回答）Duetの答え', 'UDUET');
    expect(read().messages.map((m) => m.author)).toContain('duet');
    const text = rss();
    expect(text).toContain('<title>返信: 【Duet】テストの会話</title>');
    expect(text).toContain('<title>返信: 【Instinct】テストの会話</title>');
    expect(text).toContain('Duetの答え');
    expect(text).toContain('Instinctの答え');
    expect(text).not.toContain('受付だけ');
    expect(text).toContain('<link>https://freddiefujiwara.com/ai/' + roomId + '/group</link>');
    expect(text).toContain('<guid isPermaLink="false">group:' + roomId + ':');
    // Newest first, and a second fetch yields the same guids (no dupes).
    expect(text.indexOf('Duetの答え')).toBeLessThan(text.indexOf('Instinctの答え'));
    expect(rss()).toBe(text);
    // Deleted groups leave the feed.
    expect(api({ action: 'group_delete', groupId: roomId }).ok).toBe(true);
    expect(rss()).not.toContain('Duetの答え');
  });
});

describe('slack-direct group mentions', () => {
  it('scan adopts owner Slack mentions once and dispatches like /ai', async () => {
    const { scanGroupMentions } = await import('../src/Code.js');
    expect(create().ok).toBe(true);
    const root = f.writes[0].ts;
    f.addReply('CGROUP', root, '@Duet @Instinct ダミー依頼です', 'UOWNER');
    f.feeds.get('CGROUP').at(-1).ts = (Date.now() / 1000).toFixed(6);
    f.addReply('CGROUP', root, 'メンションなしメモ', 'UOWNER');
    f.addReply('CGROUP', root, '【Duet】@all 返信です', 'UOWNER');
    expect(scanGroupMentions()).toEqual({ ok: true, adopted: 1 });
    expect(f.writes.map((w) => w.channel)).toContain('CDUET');
    expect(f.writes.map((w) => w.channel)).toContain('DINSTINCT');
    expect(f.calls.filter((c) => c.type === 'duet-wake')).toHaveLength(1);
    // Immediate second scan is throttled to the 15-minute cadence:
    // no Slack reads at all, so no UrlFetch is spent.
    const before = f.writes.length;
    const callsBefore = f.calls.length;
    expect(scanGroupMentions()).toEqual({ ok: true, adopted: 0, skipped: true });
    expect(f.writes.length).toBe(before);
    expect(f.calls.length).toBe(callsBefore);
    // After the interval, a scan runs again but dedups by stored
    // record and fetches differentially (oldest = last seen ts),
    // so the already-adopted mention is not even returned.
    delete f.settings.GROUP_SCAN_LAST_AT_MS;
    expect(scanGroupMentions().adopted).toBe(0);
    expect(f.writes.length).toBe(before);
    const scanReads = f.calls.filter((c) => c.type === 'conversations.replies'
      && c.params.channel === 'CGROUP');
    expect(scanReads.length).toBeGreaterThanOrEqual(2);
    expect(scanReads.at(-1).params.oldest > scanReads[0].params.oldest).toBe(true);
    expect(scanReads.at(-1).params.oldest).toBeTruthy();
    expect(scanReads.at(-1).params.inclusive).toBe('false');
  });

  it('scan throttle allows a run 14+ minutes after the last, not before', async () => {
    const { claimGroupScanSlot_, GROUP_SCAN_INTERVAL_MINUTES, GROUP_SCAN_MIN_INTERVAL_MS }
      = await import('../src/Code.js');
    expect(GROUP_SCAN_INTERVAL_MINUTES).toBe(15);
    expect(claimGroupScanSlot_()).toBe(true);
    expect(claimGroupScanSlot_()).toBe(false);
    f.settings.GROUP_SCAN_LAST_AT_MS = String(Date.now() - GROUP_SCAN_MIN_INTERVAL_MS + 1000);
    expect(claimGroupScanSlot_()).toBe(false);
    f.settings.GROUP_SCAN_LAST_AT_MS = String(Date.now() - GROUP_SCAN_MIN_INTERVAL_MS - 1000);
    expect(claimGroupScanSlot_()).toBe(true);
    // A corrupt stamp does not disable scanning.
    f.settings.GROUP_SCAN_LAST_AT_MS = 'junk';
    expect(claimGroupScanSlot_()).toBe(true);
  });

  it('new scan triggers are created every 15 minutes; existing ones are left alone', async () => {
    const { ensureGroupScanTrigger } = await import('../src/Code.js');
    const created = [];
    let existing = [];
    const original = globalThis.ScriptApp;
    globalThis.ScriptApp = {
      getProjectTriggers: () => existing,
      newTrigger: (handler) => ({
        timeBased: () => ({
          everyMinutes: (minutes) => ({
            create: () => created.push({ handler, minutes }),
          }),
        }),
      }),
    };
    try {
      ensureGroupScanTrigger();
      expect(created).toEqual([{ handler: 'scanGroupMentions', minutes: 15 }]);
      // An existing (possibly old 5-minute) trigger is never deleted
      // or recreated from code; the timestamp throttle bounds it.
      existing = [{ getHandlerFunction: () => 'scanGroupMentions' }];
      ensureGroupScanTrigger();
      expect(created).toHaveLength(1);
    } finally {
      if (original === undefined) delete globalThis.ScriptApp;
      else globalThis.ScriptApp = original;
    }
  });
});
