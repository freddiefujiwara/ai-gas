// 独立検証 (07 先行準備): 再送・通信断・完了後の監視停止を模擬 Slack で確かめる。
// 対象は「再送で件数が増えない」「通信断でも保存済みが読める」「完了した会話を叩き続けない」。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

const groupId = 'verify-resilience-0001';
let fixture;
const api = (action, fields = {}, method) => fixture.api({ app: 'ai', action, groupId, ...fields }, method);
const repliesFor = (channel) => fixture.calls.filter((c) => c.type === 'conversations.replies' && c.params.channel === channel);

let restoreScriptApp = () => {};
beforeEach(() => {
  fixture = installGroupFixture();
  const original = globalThis.ScriptApp;
  globalThis.ScriptApp = {
    getProjectTriggers: () => [],
    newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }) }),
  };
  restoreScriptApp = () => {
    if (original === undefined) delete globalThis.ScriptApp;
    else globalThis.ScriptApp = original;
  };
});
afterEach(() => {
  restoreScriptApp();
  fixture.dispose();
});

function setupRoomWithReply() {
  expect(api('group_create', { clientGroupId: groupId, title: '耐障害' }).ok).toBe(true);
  expect(api('group_send', { clientMessageId: 'verify-res-0001', text: '@Duet 耐障害の依頼' }).ok).toBe(true);
  const route = fixture.writes.find((m) => m.channel === 'CDUET');
  fixture.addReply('CDUET', route.ts, '【Duet】（本回答）耐障害の返事', 'UDUET');
  return route;
}

describe('再送・通信断（模擬 Slack）', () => {
  it('Slack が 429 を返しても、保存済みの会話は読める（通信断で空白にしない）', () => {
    setupRoomWithReply();
    expect(api('group_read').messages.length).toBeGreaterThan(0);
    fixture.options.failRead = 'CGROUP';

    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    expect(page.messages.map((m) => m.text)).toContain('@Duet 耐障害の依頼');

    fixture.options.failRead = '';
    const recovered = api('group_snapshot');
    expect(recovered.messages.map((m) => m.text)).toContain('【Duet】（本回答）耐障害の返事'.replace('【Duet】（本回答）', ''));
  });

  it('返信の取得がタイムアウトしても、次の読み取りで一度だけ取り込む', () => {
    setupRoomWithReply();
    const original = globalThis.UrlFetchApp.fetch;
    let thrown = false;
    globalThis.UrlFetchApp.fetch = (url, init) => {
      if (!thrown && String(url).endsWith('conversations.replies')) {
        thrown = true;
        throw new Error('fake timeout');
      }
      return original(url, init);
    };
    try {
      api('group_read');
    } finally {
      globalThis.UrlFetchApp.fetch = original;
    }
    // 取り込みの間引き（15秒）をまたいだ読み直しを模す。
    fixture.clearCollectDebounce();
    const page = api('group_read');
    const replies = page.messages.filter((m) => m.author === 'duet');
    expect(replies).toHaveLength(1);
  });

  it('返信の転載に失敗しても、読み直しで二重に転載しない', () => {
    setupRoomWithReply();
    const before = fixture.writes.filter((m) => m.channel === 'CGROUP' && m.text.includes('【Duet】')).length;
    fixture.options.beforeGroupPost = (p) => {
      if (String(p.text || '').includes('【Duet】')) throw new Error('fake 500');
    };
    api('group_read');
    fixture.clearCollectDebounce();
    api('group_read');
    fixture.options.beforeGroupPost = undefined;
    fixture.clearCollectDebounce();
    api('group_read');
    fixture.clearCollectDebounce();
    api('group_read');
    const after = fixture.writes.filter((m) => m.channel === 'CGROUP' && m.text.includes('【Duet】')).length;
    expect(after - before).toBe(1);
  });

  it('Slack の応答が部分的（response_metadata なし）でも落ちずに読める', () => {
    setupRoomWithReply();
    const original = globalThis.UrlFetchApp.fetch;
    globalThis.UrlFetchApp.fetch = (url, init) => {
      const res = original(url, init);
      if (!String(url).endsWith('conversations.replies')) return res;
      const body = JSON.parse(res.getContentText());
      delete body.response_metadata;
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(body) };
    };
    try {
      const page = api('group_read');
      expect(page.ok).toBe(true);
      expect(page.nextCursor).toBeUndefined();
      expect(page.messages.length).toBeGreaterThan(0);
    } finally {
      globalThis.UrlFetchApp.fetch = original;
    }
  });

  it('同じ clientMessageId で 3 回送っても、依頼は 1 件しか増えない', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '再送' }).ok).toBe(true);
    const before = fixture.writes.length;
    for (let i = 0; i < 3; i++) {
      expect(api('group_send', { clientMessageId: 'verify-res-0002', text: '@Duet 一度だけ' }).ok).toBe(true);
    }
    const dispatched = fixture.writes.slice(before).filter((m) => m.channel === 'CDUET');
    expect(dispatched).toHaveLength(1);
  });

  it('返信が確定して猶予を過ぎた会話は、読み直しても Slack を叩かない', () => {
    setupRoomWithReply();
    api('group_read');
    // 確定済みの delivery を「15分の猶予を過ぎた」状態にする。
    const rows = fixture.sheets.group_chat_records.rows;
    let aged = 0;
    for (const row of rows) {
      let record;
      try { record = JSON.parse(row[1]); } catch { continue; }
      if (!Array.isArray(record.deliveries)) continue;
      for (const slot of record.deliveries) {
        if (!slot.ts) continue;
        slot.state = 'final';
        slot.finalAt = new Date(Date.now() - 30 * 60 * 1000).toISOString();
        aged++;
      }
      row[1] = JSON.stringify(record);
    }
    expect(aged).toBeGreaterThan(0);
    fixture.clearCollectDebounce();
    const before = repliesFor('CDUET').length;
    api('group_read');
    expect(repliesFor('CDUET').length - before).toBe(0);
  });
});
