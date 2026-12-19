import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

const groupId = 'snapshot-group-01';
const api = (action, fields = {}, method) => fixture.api({ app: 'ai', action, groupId, ...fields }, method);
let fixture;
beforeEach(() => { fixture = installGroupFixture(); });
afterEach(() => { fixture.dispose(); });

describe('group_snapshot', () => {
  it('only reads already relayed messages, never collects, posts, or changes records', () => {
    expect(api('group_create', { clientGroupId: groupId, title: 'テスト' }).ok).toBe(true);
    expect(api('group_send', { clientMessageId: 'snapshot-message-01', text: '@Duet テスト' }).ok).toBe(true);
    const route = fixture.writes.find((m) => m.channel === 'CDUET');
    fixture.addReply('CDUET', route.ts, '【Duet】（本回答）返事', 'UDUET');
    const writes = fixture.writes.length;
    const records = JSON.stringify(fixture.sheets.group_chat_records.rows);
    expect(api('group_snapshot').messages.map((m) => m.text)).toEqual(['@Duet テスト']);
    expect(fixture.writes).toHaveLength(writes);
    expect(JSON.stringify(fixture.sheets.group_chat_records.rows)).toBe(records);

    expect(api('group_read').messages.map((m) => m.text)).toEqual(['@Duet テスト', '返事']);
    fixture.options.pageSize = 2;
    const snapshot = api('group_snapshot');
    expect(snapshot.messages[0].author).toBe('user');
    expect(snapshot.nextCursor).toBeTruthy();
    expect(api('group_snapshot', { cursor: snapshot.nextCursor }).messages).toEqual([
      expect.objectContaining({ author: 'duet', text: '返事' }),
    ]);
  });

  it('requires a session, POST, the AI app and the configured private channel', () => {
    expect(api('group_create', { clientGroupId: groupId, title: 'テスト' }).ok).toBe(true);
    expect(api('group_snapshot', { sessionToken: '', token: fixture.settings.API_TOKEN }).error).toBe('unauthorized');
    expect(api('group_snapshot', {}, 'GET').error).toBe('POST required');
    expect(api('group_snapshot', { app: 'xuexi' }).ok).toBe(false);
    fixture.channels.CGROUP.is_private = false;
    expect(api('group_snapshot').ok).toBe(false);
    fixture.channels.CGROUP.is_private = true;
    expect(api('group_delete').ok).toBe(true);
    expect(api('group_snapshot').error).toBe('group not found');
  });

  it('projects a pending user message without persisting its recovery', () => {
    expect(api('group_create', { clientGroupId: groupId, title: 'テスト' }).ok).toBe(true);
    fixture.options.loseSharedResult = true;
    fixture.options.failRead = 'CGROUP';
    expect(api('group_send', { clientMessageId: 'snapshot-message-02', text: '@Muse 一回だけ' }).ok).toBe(false);
    fixture.options.failRead = '';
    const records = JSON.stringify(fixture.sheets.group_chat_records.rows);
    const writes = fixture.writes.length;
    const read = api('group_snapshot');
    expect(read.messages[0]).toMatchObject({ author: 'user', text: '@Muse 一回だけ' });
    expect(read.messages[0].id).toBeTruthy();
    expect(fixture.writes).toHaveLength(writes);
    expect(JSON.stringify(fixture.sheets.group_chat_records.rows)).toBe(records);
  });
});
