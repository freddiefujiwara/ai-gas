// Read-only projections of stored conversation rows. No Google Apps
// Script services are needed here; the entry handlers supply the rows.
const DUET_ENGINE = 'duet';
const MUSE_SLACK_ENGINE = 'muse-slack';
const LIST_LIMIT = 20;
const RSS_LIMIT = 20;
const SEARCH_QUERY_MAX = 100;
const SEARCH_SNIPPET_BEFORE = 20;
const SEARCH_SNIPPET_AFTER = 60;
const RSS_UNREAD_LEGACY_HOURS = 24;
const RSS_DESCRIPTION_LENGTH = 600;
const FRONT_URL = 'https://freddiefujiwara.com/ai/';

// Conversations belong to the app that created them. The web
// front is 'ai'; other clients name themselves in the register
// action. Rows written before the app column existed read back
// empty and belong to 'ai', the only app there was.
const DEFAULT_APP = 'ai';
// Conversations also carry a kind: 'chat' (the default) or
// 'translate' (the translate panel's requests). The default list
// shows chats only, so translate requests stay out of the
// conversation list; the translate screen lists its own history
// with kind=translate. Rows written before the kind column
// existed read back empty and are chats, except pre-kind
// translate requests, which kindOf recognizes by the marker at
// the start of their first outgoing message (no data migration).
const DEFAULT_KIND = 'chat';
const TRANSLATE_KIND = 'translate';
// The marker the /ai front end's translate panel puts at the
// start of every translate request it builds (TRANSLATE_MARKER
// in the front's src/lib/translate.js).
const TRANSLATE_MARKER = '【翻訳依頼】';

// Requests created before the engine column existed (and every
// Muse request) read back with an empty engine; they are Muse.
function engineOf(request) {
  if (request && request.engine === DUET_ENGINE) return DUET_ENGINE;
  if (request && request.engine === 'groq') return 'groq';
  if (request && request.engine === 'instinct') return 'instinct';
  if (request && request.engine === MUSE_SLACK_ENGINE) return MUSE_SLACK_ENGINE;
  return 'muse';
}

// Requests created before the app column existed read back with
// an empty app; they belong to the web front, the only app there
// was at the time.
function appOf(request) {
  return request && request.app ? String(request.app) : DEFAULT_APP;
}

// The kind a caller names in ask / register: only 'translate' is
// special; anything else (including nothing) is a plain chat.
function normalizeKind(kind) {
  return kind === TRANSLATE_KIND ? TRANSLATE_KIND : DEFAULT_KIND;
}

// Requests created before the kind column existed read back with
// an empty kind. They are chats, except translate requests from
// before the column existed, whose first outgoing message starts
// with the translate panel's marker; those read as translate so
// the default list stays chat-only without migrating any rows.
// firstOutText is that first outgoing message's full text when
// the caller has it (the list does; a bare request row does not).
function kindOf(request, firstOutText) {
  if (request && request.kind) return normalizeKind(String(request.kind));
  if (typeof firstOutText === 'string' && firstOutText.startsWith(TRANSLATE_MARKER)) {
    return TRANSLATE_KIND;
  }
  return DEFAULT_KIND;
}

function previewOf(text) {
  const line = String(text || '').split('\n')[0].trim();
  return line.slice(0, 50);
}

function targetConversationApp(app) {
  return app ? String(app) : DEFAULT_APP;
}

function rememberFirstOutgoing(firstOutgoing, message) {
  if (message.direction === 'out' && !firstOutgoing.has(message.id)) {
    firstOutgoing.set(message.id, String(message.text || ''));
  }
}

function scopedConversations(requests, app, kind, firstOutgoing) {
  const target = targetConversationApp(app);
  const wanted = kind ? normalizeKind(String(kind)) : DEFAULT_KIND;
  return requests
    .filter((r) => appOf(r) === target && kindOf(r, firstOutgoing.get(r.id)) === wanted)
    .slice(-LIST_LIMIT)
    .reverse();
}

function conversationIdentity(request, firstOutgoing) {
  return {
    id: request.id,
    title: request.title ? String(request.title) : '',
    engine: engineOf(request),
    app: appOf(request),
    kind: kindOf(request, firstOutgoing),
  };
}

function dateField(value) {
  return value instanceof Date ? value.toISOString() : String(value);
}

function conversationState(request) {
  return {
    status: request.status,
    round: Number(request.round || 1),
    created_at: dateField(request.created_at),
    last_activity_at: dateField(request.last_activity_at),
  };
}

function conversationSummary(request, firstOutgoing) {
  return {
    ...conversationIdentity(request, firstOutgoing),
    preview: previewOf(firstOutgoing),
    ...conversationState(request),
  };
}

function projectConversationDetail(request, messages) {
  const first = messages.find((m) => m.direction === 'out');
  return {
    ok: true,
    ...conversationIdentity(request, first ? String(first.text || '') : ''),
    ...conversationState(request),
    messages,
  };
}

// With no kind, old rows are classified by their first outbound marker;
// new translate rows only show up in their separate translate history.
function projectConversationList(requests, messages, app, kind) {
  const firstOutgoing = new Map();
  // Latest stored incoming message per request, for unread indicators.
  const lastReplies = new Map();
  messages.forEach((message) => {
    rememberFirstOutgoing(firstOutgoing, message);
    if (message.direction === 'in' && message.msg_id) {
      lastReplies.set(message.id, String(message.msg_id));
    }
  });
  return scopedConversations(requests, app, kind, firstOutgoing).map((r) => ({
    ...conversationSummary(r, firstOutgoing.get(r.id)),
    last_reply_id: lastReplies.get(r.id) || '',
  }));
}

function normalizeConversationSearch(q) {
  const needle = String(q == null ? '' : q).trim().toLowerCase();
  if (!needle) throw new Error('query is required');
  if (needle.length > SEARCH_QUERY_MAX) throw new Error('query is too long');
  return needle;
}

// Message-text search: plain case-insensitive substring, a count of
// matching message rows, and a snippet from the first match.
function projectConversationSearch(requests, messages, needle, app, kind) {
  const firstOutgoing = new Map();
  const hits = new Map();
  messages.forEach((message) => {
    rememberFirstOutgoing(firstOutgoing, message);
    const text = String(message.text || '');
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return;
    const hit = hits.get(message.id);
    if (hit) {
      hit.matches += 1;
      return;
    }
    const from = Math.max(0, at - SEARCH_SNIPPET_BEFORE);
    const to = at + needle.length + SEARCH_SNIPPET_AFTER;
    hits.set(message.id, {
      matches: 1,
      snippet: (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' '),
    });
  });
  const matched = requests.filter((r) => hits.has(r.id));
  return scopedConversations(matched, app, kind, firstOutgoing).map((r) => ({
    ...conversationSummary(r, firstOutgoing.get(r.id)),
    ...hits.get(r.id),
  }));
}

function xmlEscape(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const RFC822_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const RFC822_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// RSS pubDate, built from UTC getters with fixed English names so
// the output never depends on the script's locale.
function rfc822(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    RFC822_DAYS[d.getUTCDay()] + ', ' +
    pad(d.getUTCDate()) + ' ' + RFC822_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear() + ' ' +
    pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + ' GMT'
  );
}

// The front end's last title fallback (chat.js formatDateTime):
// "2026/11/25 5:47" in the owner's local time. Fixed to JST here so
// the RSS title matches what the screen shows regardless of the
// script's locale.
function rssDateTitle(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '会話';
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return jst.getUTCFullYear() + '/' + (jst.getUTCMonth() + 1) + '/' + jst.getUTCDate() +
    ' ' + jst.getUTCHours() + ':' + pad(jst.getUTCMinutes());
}

function buildRssXml(items) {
  const body = items.map((item) => [
    '    <item>',
    '      <title>' + xmlEscape(item.title) + '</title>',
    '      <link>' + xmlEscape(item.link) + '</link>',
    '      <guid isPermaLink="false">' + xmlEscape(item.guid) + '</guid>',
    '      <pubDate>' + rfc822(item.pubDate) + '</pubDate>',
    '      <description>' + xmlEscape(item.description) + '</description>',
    '    </item>',
  ].join('\n')).join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    '    <title>Muse 返信</title>',
    '    <link>' + FRONT_URL + '</link>',
    '    <description>ai-gas 経由で届いた Claude からの返信</description>',
    body,
    '  </channel>',
    '</rss>',
    '',
  ].join('\n');
}

function threadUrl(id) {
  return FRONT_URL + id;
}

// One item per collected reply, newest first, for conversations the
// /ai front end can still show (their request row exists; a reply
// whose request row is gone belongs to no on-screen thread and is
// not listed). The title is resolved exactly the way the front
// end's displayTitle resolves it — the rename title when set, else
// the first outgoing line's preview, else the conversation's
// created date — so the feed names match the screen. Each item
// links to that conversation's own /ai/<id> URL so the reader can
// jump straight to the thread.
const GROUP_SENDER_LABELS = { muse: 'Muse', instinct: 'Instinct', duet: 'Duet' };

// Group replies ride in the same feed. Their bodies live in Slack,
// so the caller supplies the relayed texts by Slack ts; a missing
// text still yields an item (sender + group title) so the reply is
// not lost from the feed. Receipt-only relays stay out, deleted
// groups stay out, and the guid is the stable relay record id.
function projectGroupRss(records, textsByTs) {
  const roots = new Map(records
    .filter((r) => r.kind === 'root' && r.ts && !r.deleted)
    .map((r) => [r.id, r]));
  const seen = new Set();
  return records
    .filter((r) => r.kind === 'reply' && r.ts && r.state !== 'receipt' && roots.has(r.groupId)
      && GROUP_SENDER_LABELS[r.recipient])
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts))
      || String(b.createdAt).localeCompare(String(a.createdAt)))
    .filter((r) => {
      const guid = 'group:' + r.id;
      if (seen.has(guid)) return false;
      seen.add(guid);
      return true;
    })
    .slice(0, RSS_LIMIT)
    .map((r) => {
      const label = GROUP_SENDER_LABELS[r.recipient];
      const root = roots.get(r.groupId);
      const raw = String((textsByTs && textsByTs.get(r.ts)) || '');
      const markerAt = raw.lastIndexOf('\n\n[/ai-group:reply:');
      const body = (markerAt >= 0 ? raw.slice(0, markerAt) : raw)
        .replace(/^【(?:Muse|Instinct|Duet)】/, '')
        .replace(/&(amp|lt|gt);/g, (_, code) => ({ amp: '&', lt: '<', gt: '>' }[code]))
        .trim();
      const text = body || '【' + label + '】からの返信';
      const at = new Date(Number(r.ts) * 1000);
      return {
        title: '返信: 【' + label + '】' + String(root.title || 'グループ').slice(0, 50),
        link: FRONT_URL + r.groupId + '/group',
        guid: 'group:' + r.id,
        pubDate: Number.isNaN(at.getTime()) ? new Date(r.createdAt) : at,
        description: text.length > RSS_DESCRIPTION_LENGTH
          ? text.slice(0, RSS_DESCRIPTION_LENGTH) + '…' : text,
      };
    });
}

// Groq and Duet stay out of the legacy replies feed; group replies
// (including a Duet reply inside a group) are merged in.
function projectConversationRss(requestRows, rows, now, groupItems = []) {
  const requestsById = new Map(requestRows.map((r) => [r.id, r]));
  const excludedIds = new Set(requestRows.filter((r) => {
    const engine = engineOf(r);
    return engine === 'groq' || engine === DUET_ENGINE;
  }).map((r) => r.id));
  // Instinct replies are listed only while unread: newer than the
  // moment the owner last opened the conversation (read_at). A
  // conversation with no read_at yet (older than the column) lists
  // only the last RSS_UNREAD_LEGACY_HOURS hours, so the first deploy
  // does not flood the feed.
  const instinctReadAt = new Map(
    requestRows.filter((r) => engineOf(r) === 'instinct').map((r) => [r.id, r.read_at ? new Date(r.read_at).getTime() : null]),
  );
  const legacyFrom = now - RSS_UNREAD_LEGACY_HOURS * 3600 * 1000;
  const isUnreadInstinct = (m) => {
    const readAt = instinctReadAt.get(m.id);
    const t = (m.at instanceof Date ? m.at : new Date(m.at)).getTime();
    return t > (readAt == null || Number.isNaN(readAt) ? legacyFrom : readAt);
  };
  const firstOutById = new Map();
  rows.forEach((m) => rememberFirstOutgoing(firstOutById, m));
  const items = rows
    .filter((m) => m.direction === 'in' && requestsById.has(m.id) && !excludedIds.has(m.id) && (!instinctReadAt.has(m.id) || isUnreadInstinct(m)))
    .map((m) => {
      const at = m.at instanceof Date ? m.at : new Date(m.at);
      const request = requestsById.get(m.id);
      // Same order as the front end's displayTitle: rename title,
      // then the first outgoing line, then the created date.
      const name = (request.title && String(request.title).trim()) ||
        previewOf(firstOutById.get(m.id) || '') ||
        rssDateTitle(request.created_at);
      const text = String(m.text || '');
      return {
        title: '返信: ' + name.slice(0, 50),
        link: threadUrl(m.id),
        guid: m.msg_id ? String(m.msg_id) : String(m.id) + '@' + at.toISOString(),
        pubDate: at,
        description: text.length > RSS_DESCRIPTION_LENGTH ? text.slice(0, RSS_DESCRIPTION_LENGTH) + '…' : text,
      };
    });
  const seenGuids = new Set();
  return [...items, ...groupItems]
    .filter((item) => {
      if (seenGuids.has(item.guid)) return false;
      seenGuids.add(item.guid);
      return true;
    })
    .sort((a, b) => b.pubDate.getTime() - a.pubDate.getTime())
    .slice(0, RSS_LIMIT);
}

export {
  DEFAULT_APP,
  DEFAULT_KIND,
  LIST_LIMIT,
  DUET_ENGINE,
  MUSE_SLACK_ENGINE,
  TRANSLATE_MARKER,
  appOf,
  buildRssXml,
  engineOf,
  kindOf,
  normalizeConversationSearch,
  normalizeKind,
  previewOf,
  projectConversationDetail,
  projectConversationList,
  projectConversationRss,
  projectGroupRss,
  projectConversationSearch,
  rfc822,
  targetConversationApp,
  xmlEscape,
};
