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
  return response.json();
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
  let cursor;
  do {
    const params = { location: 'new' };
    if (cursor) params.pageCursor = cursor;
    const page = await listDocuments(token, params);
    for (const document of page.results) {
      if (!document.parent_id && document.location === 'new') {
        documents.set(document.id, document);
      }
    }
    cursor = page.nextPageCursor;
  } while (cursor);

  return [...documents.values()]
    .sort((a, b) => inboxDate(a) - inboxDate(b) || a.id.localeCompare(b.id))
    .map(document => ({ id: document.id, title: titleFor(document) }));
}

async function getDocument(token, id, params = {}) {
  const page = await listDocuments(token, { id, ...params });
  return page.results.find(item => item.id === id && !item.parent_id);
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
  return { id, title: titleFor(document), summary: document.summary?.trim() || '', body, readerUrl };
}
