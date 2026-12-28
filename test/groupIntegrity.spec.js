// 独立検証 (07 先行準備): 模擬 Slack を使ったグループ会話の整合性テスト。
// 要件は「ID/時刻/添付参照/順序/削除状態を保持し、欠損・重複がない」こと。
// 実装（Duet/Muse の設計）に依存しないよう、HTTP アクションの戻り値だけを見る。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installGroupFixture } from './helpers/groupFixture.js';
import { scanGroupMentions } from '../src/Code.js';

const groupId = 'verify-integrity-0001';
let fixture;
const api = (action, fields = {}, method) => fixture.api({ app: 'ai', action, groupId, ...fields }, method);

// Slack の ts は「秒.マイクロ秒」。テスト内で明示的に作る。
const ts = (seconds, micro) => String(seconds) + '.' + String(micro).padStart(6, '0');
const BASE = 1797670000;

// group_scan はトリガー整備（ScriptApp）を通るため、テスト側で境界を用意する。
let restoreScriptApp = () => {};
function stubScriptApp() {
  const original = globalThis.ScriptApp;
  globalThis.ScriptApp = {
    getProjectTriggers: () => [],
    newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => ({}) }) }) }),
  };
  return () => {
    if (original === undefined) delete globalThis.ScriptApp;
    else globalThis.ScriptApp = original;
  };
}

beforeEach(() => {
  fixture = installGroupFixture();
  restoreScriptApp = stubScriptApp();
});
afterEach(() => {
  restoreScriptApp();
  fixture.dispose();
});

describe('グループ会話の整合性（模擬 Slack）', () => {
  it('同じ ts が二度届いても（ページ重複）同じメッセージを二重に返さない', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '整合性' }).ok).toBe(true);
    expect(api('group_send', { clientMessageId: 'verify-msg-0001', text: '@Duet 一件目' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    // Slack のページングが重なった状況を模す: 同じメッセージが 2 回届く。
    const duplicate = { ts: ts(BASE + 5, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 重複して届いた' };
    feed.push(duplicate, { ...duplicate });

    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    const ids = page.messages.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('Slack のページ順が入れ替わっても、返す順序は時刻の昇順になる', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '順序' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    // 取り込み中に新しいページが先に届いた状況を模す: 古い ts を後ろに置く。
    feed.push(
      { ts: ts(BASE + 30, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 新しい方' },
      { ts: ts(BASE + 10, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 古い方' },
    );

    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    const stamps = page.messages.map((m) => Number(String(m.id).split('.')[0] || 0));
    const ascending = stamps.every((v, i) => i === 0 || stamps[i - 1] <= v);
    expect(ascending).toBe(true);
  });

  it('削除済みメッセージは本文として表示しない（削除状態を保持する）', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '削除' }).ok).toBe(true);
    expect(api('group_send', { clientMessageId: 'verify-msg-0002', text: '@Duet 残る方' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    feed.push({
      ts: ts(BASE + 7, 1), thread_ts: root, user: 'UOWNER',
      subtype: 'message_deleted', text: 'This message was deleted.',
    });

    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    expect(page.messages.map((m) => m.text)).not.toContain('This message was deleted.');
    expect(page.messages.map((m) => m.text)).toContain('@Duet 残る方');
  });

  it('Slack に直接投稿された添付は、ファイル参照（ID/名前/種類）を保持する', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '添付' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    feed.push({
      ts: ts(BASE + 9, 1), thread_ts: root, user: 'UOWNER', subtype: 'file_share',
      text: '@Duet 図を見てください',
      files: [{ id: 'F0123ABCD', name: '作戦図.png', mimetype: 'image/png', size: 12345, url_private: 'https://files.example/x.png' }],
    });

    // Slack 直接投稿の取り込みは 15 分トリガー、表示は読み取り経路。
    const page = api('group_snapshot');
    expect(page.ok).toBe(true);
    const shown = page.messages.find((m) => m.text.includes('図を見てください'));
    expect(shown).toBeTruthy();
    // 添付参照が落ちていないこと（少なくともファイル ID か名前が残る）。
    const refs = JSON.stringify(shown.attachments || []);
    expect(refs.includes('F0123ABCD') || refs.includes('作戦図.png')).toBe(true);
  });

  it('50 件を超えるスレッドをカーソルで辿ると、欠損も重複もなく全件そろう', () => {
    expect(api('group_create', { clientGroupId: groupId, title: 'ページング' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    for (let i = 0; i < 60; i++) {
      feed.push({ ts: ts(BASE + 100 + i, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 連番 ' + i });
    }
    fixture.options.pageSize = 50;

    const seen = [];
    let cursor;
    for (let guard = 0; guard < 10; guard++) {
      const page = api('group_snapshot', cursor ? { cursor } : {});
      expect(page.ok).toBe(true);
      seen.push(...page.messages);
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    const ids = seen.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    const texts = seen.map((m) => m.text).filter((t) => t.startsWith('@Duet 連番'));
    expect(texts).toHaveLength(60);
  });

  it('48 時間より古い投稿は取り込まず、窓の内側は取り込む', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '窓' }).ok).toBe(true);
    const feed = fixture.feeds.get('CGROUP');
    const root = feed[0].ts;
    const nowSec = Math.floor(Date.now() / 1000);
    feed.push(
      { ts: ts(nowSec - 47 * 3600, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 47時間前' },
      { ts: ts(nowSec - 49 * 3600, 1), thread_ts: root, user: 'UOWNER', text: '@Duet 49時間前' },
    );
    const before = fixture.writes.length;
    scanGroupMentions();
    const dispatched = fixture.writes.slice(before).filter((m) => m.channel === 'CDUET');
    const texts = dispatched.map((m) => m.text).join('\n');
    expect(texts).toContain('47時間前');
    expect(texts).not.toContain('49時間前');
  });

  it('読み取りは Slack の返答と突き合わせられる形（ts と発言者）で返す', () => {
    expect(api('group_create', { clientGroupId: groupId, title: '照合' }).ok).toBe(true);
    expect(api('group_send', { clientMessageId: 'verify-msg-0003', text: '@Duet 照合用' }).ok).toBe(true);
    const route = fixture.writes.find((m) => m.channel === 'CDUET');
    fixture.addReply('CDUET', route.ts, '【Duet】（本回答）照合の返事', 'UDUET');

    const page = api('group_read');
    expect(page.ok).toBe(true);
    const user = page.messages.find((m) => m.author === 'user');
    const reply = page.messages.find((m) => m.author === 'duet');
    expect(user.id).toMatch(/^\d{10}\.\d{6}$/);
    expect(reply.id).toMatch(/^\d{10}\.\d{6}$/);
    // Slack 側の ts と一致していること（履歴照合の前提）。
    const groupFeed = fixture.feeds.get('CGROUP');
    expect(groupFeed.some((m) => m.ts === user.id)).toBe(true);
  });
});
