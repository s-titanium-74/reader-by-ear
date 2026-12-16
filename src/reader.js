import { convert } from 'html-to-text';

const readerList = 'https://readwise.io/api/v3/list/';

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function listDocuments(token, params) {
  if (!token) throw new RequestError(503, 'Reader is not configured.');
  const response = await fetch(new URL('?' + new URLSearchParams(params), readerList), {
    headers: { Authorization: `Token ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 429) {
    throw new RequestError(503, 'Reader is rate limiting requests. Wait a moment and retry.');
  }
  if (!response.ok) throw new RequestError(502, 'Reader could not load the Inbox. Retry.');
  const page = await response.json();
  if (!Array.isArray(page?.results) || page.results.some(document =>
    !document?.id || typeof document.id !== 'string'
    || (!document.parent_id && typeof document.location !== 'string'))
    || (page.nextPageCursor != null && typeof page.nextPageCursor !== 'string')) {
    throw new RequestError(502, 'Reader returned an invalid document list. Retry.');
  }
  return page;
}

async function* documentPages(token, params) {
  const seen = new Set();
  let cursor;
  do {
    const page = await listDocuments(token, cursor ? { ...params, pageCursor: cursor } : params);
    cursor = page.nextPageCursor;
    if (seen.has(cursor)) throw new RequestError(502, 'Reader repeated a document list cursor. Retry.');
    if (cursor) seen.add(cursor);
    yield page.results;
  } while (cursor);
}

function inInbox(document) {
  return !document?.parent_id && document?.location === 'new';
}

function titleFor(document) {
  return document.title?.trim() || 'Untitled article';
}

function inboxDate(document) {
  const moved = Date.parse(document.last_moved_at ?? '');
  if (Number.isFinite(moved)) return moved;
  return Date.parse(document.saved_at ?? '') || 0;
}

export async function getInbox(token) {
  const documents = new Map();
  for await (const page of documentPages(token, { location: 'new' })) {
    for (const document of page) {
      if (inInbox(document)) documents.set(document.id, document);
    }
  }

  return [...documents.values()]
    .sort((a, b) => inboxDate(a) - inboxDate(b) || a.id.localeCompare(b.id))
    .map(document => ({ id: document.id, title: titleFor(document) }));
}

async function getDocument(token, id, params = {}) {
  for await (const page of documentPages(token, { id, ...params })) {
    const document = page.find(item => item.id === id);
    if (document) return document.parent_id ? undefined : document;
  }
}

export async function isInInbox(token, id) {
  return inInbox(await getDocument(token, id));
}

export async function moveArticle(token, id, location) {
  const document = await getDocument(token, id);
  // A retry can arrive after Reader applied the previous request.
  if (document?.location === location) return;
  if (document?.location !== 'new') {
    throw new RequestError(409, 'This article is no longer in the Reader Inbox. Reload the player.');
  }

  const response = await fetch(`https://readwise.io/api/v3/update/${encodeURIComponent(id)}/`, {
    method: 'PATCH',
    headers: { Authorization: `Token ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ location }),
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  await response.body?.cancel();
  if (response.status === 429) {
    throw new RequestError(503, 'Reader is rate limiting requests. Wait a moment and retry.');
  }
  if (!response.ok) throw new RequestError(502, 'Reader could not move this article. Retry.');

  // Reader can fall back to the account's default location when a destination is disabled.
  const updated = await getDocument(token, id);
  if (updated?.location !== location) {
    throw new RequestError(409, 'Reader did not confirm the requested location. Check your Reader settings and retry.');
  }
}

export function readerBody(html) {
  return convert(html ?? '', {
    wordwrap: false,
    limits: { maxInputLength: Infinity },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'table', format: 'block' },
    ],
  }).trim();
}

function publishedDateFor(value) {
  if (typeof value !== 'string') return null;
  const input = value.trim();
  const date = /^\d{4}-\d{2}-\d{2}(?=$|T)/.exec(input)?.[0];
  if (!date || !Number.isFinite(Date.parse(input))) return null;
  return new Date(date).toISOString().slice(0, 10) === date ? date : null;
}

function siteNameFor(document) {
  const name = typeof document.site_name === 'string' ? document.site_name.trim() : '';
  if (name) return name;
  const source = URL.parse(document.source_url ?? '');
  return source && ['https:', 'http:'].includes(source.protocol) ? source.hostname : null;
}

export async function getArticle(token, id) {
  const document = await getDocument(token, id, { withHtmlContent: 'true' });
  if (document?.location !== 'new') {
    throw new RequestError(404, 'This article is no longer in the Reader Inbox.');
  }
  const body = readerBody(document.html_content);
  const url = URL.parse(document.url ?? '');
  const readerUrl = url?.origin === 'https://read.readwise.io' && !url.username && !url.password
    ? url.href
    : `https://read.readwise.io/new/read/${encodeURIComponent(id)}`;
  return {
    id,
    title: titleFor(document),
    summary: document.summary?.trim() || '',
    body,
    readerUrl,
    publishedDate: publishedDateFor(document.published_date),
    siteName: siteNameFor(document),
  };
}
