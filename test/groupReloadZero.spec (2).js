// 独立検証 (07 先行準備): 画面再読込時に GAS が Slack を呼ばないことを固定する。
// 「再読込ゼロ」の意味は、GAS が Slack API（＝UrlFetch）を 1 回も呼ばないこと。
// ここでは模擬 Slack の呼び出し回数で測る（実 Slack も本番 GAS も使わない）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';

const groupId = 'verify-reload-0001';
let fixture;
const api = (action, fields = {}, method) => fixture.api({ app: 'ai', action, groupId, ...fields }, method);
const slackCalls = () => fixture.calls.filter((c) => typeof c.type === 'string' && /^conversations\.|^chat\.|^auth\./.test(c.type));
// 失敗メッセージに内訳が出るよう、種類だけを並べて比較する。
const slackCallTypes = () => slackCalls().map((c) => c.type + (c.params?.channel ? '(' + c.params.channel + ')' : ''));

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
  expect(api('group_create', { clientGroupId: groupId, title: '再読込' }).ok).toBe(true);
  expect(api('group_send', { clientMessageId: 'verify-reload-0001', text: '@Duet 再読込の依頼' }).ok).toBe(true);
  const route = fixture.writes.find((m) => m.channel === 'CDUET');
  fixture.addReply('CDUET', route.ts, '【Duet】（本回答）再読込の返事', 'UDUET');
  api('group_read');
  return route;
}

describe('画面再読込の Slack 呼び出し（模擬 Slack）', () => {
  it('group_snapshot は Slack を 1 回も呼ばず、記録も変えない', () => {
    setupRoomWithReply();
    const calls = slackCalls().length;
    const writes = fixture.writes.length;
    const records = JSON.stringify(fixture.sheets.group_chat_records.rows);

    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    // 合格条件: Slack 呼び出し 0。改修前は conversations.info（チャンネル検証）と
    // conversations.replies（ページ取得）の 2 回が残る。
    expect(slackCallTypes().slice(calls)).toEqual([]);
    expect(fixture.writes.length - writes).toBe(0);
    expect(JSON.stringify(fixture.sheets.group_chat_records.rows)).toBe(records);
  });

  it('過去ページ（カーソル付き）の読み取りは、返信の取り込みを走らせない', () => {
    setupRoomWithReply();
    const first = api('group_snapshot');
    expect(first.ok).toBe(true);
    if (!first.nextCursor) return; // 1ページに収まる場合は対象外
    const before = slackCalls().filter((c) => c.params.channel === 'CDUET').length;
    api('group_read', { cursor: first.nextCursor });
    expect(slackCalls().filter((c) => c.params.channel === 'CDUET').length - before).toBe(0);
  });

  it('再読込で開く経路（カーソルなしの group_read）も Slack を呼ばない', () => {
    setupRoomWithReply();
    const before = slackCalls().length;
    const page = api('group_read');
    expect(page.ok).toBe(true);
    // 合格条件: 再読込 1 回あたり Slack 呼び出し 0 回。
    // 現行実装は collect() とページ取得で Slack を呼ぶため、ここは改修前は落ちる。
    // 失敗メッセージに呼び出しの内訳が出る。
    expect(slackCallTypes().slice(before)).toEqual([]);
  });
});
