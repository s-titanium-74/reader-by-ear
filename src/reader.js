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

export async function getArticle(token, id) {
  const page = await listDocuments(token, { id, withHtmlContent: 'true' });
  const document = page.results.find(item => item.id === id && item.location === 'new' && !item.parent_id);
  if (!document) throw new RequestError(404, 'This article is no longer in the Reader Inbox.');

  const body = convert(document.html_content ?? '', {
    wordwrap: false,
    limits: { maxInputLength: Infinity },
    selectors: [
      { selector: 'a', options: { ignoreHref: true } },
      { selector: 'img', format: 'skip' },
      { selector: 'table', format: 'block' },
    ],
  }).trim();
  if (!body) throw new RequestError(422, 'Reader has no readable body for this article.');

  return { id, title: titleFor(document), summary: document.summary?.trim() || '', body };
}
