/**
 * Cloudflare Worker — proxies chapter requests for licensed translations (NLT, AMP, NIV)
 * to api.bible, keeping the API key server-side. Static assets (the built SPA) are served
 * directly by the assets binding for every other route (see wrangler.jsonc run_worker_first).
 *
 * Also handles sync API routes for cross-device data sync via D1 database.
 *
 * Licensed content is fetched live per-chapter rather than bulk-downloaded, in line with
 * api.bible's terms for these translations. Responses are cached at the edge for a day to
 * stay well within the plan's daily request quota.
 *
 * The parsing/validation core is shared with the Netlify Edge Function equivalent —
 * see shared/apiBibleProxy.ts.
 */

import { BIBLE_IDS, buildUpstreamUrl, extractVerses, parseChapterPath } from '../shared/apiBibleProxy';
import { handleSyncRequest } from './sync';

interface Env {
  ASSETS: Fetcher;
  API_BIBLE_KEY: string;
  DB: D1Database;
  JWT_SECRET: string;
}

function addCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleChapterRequest(
  translationId: string,
  bookId: string,
  chapter: number,
  env: Env
): Promise<Response> {
  const bibleId = BIBLE_IDS[translationId];
  if (!bibleId) return addCorsHeaders(new Response('Unknown translation', { status: 404 }));

  const upstream = await fetch(buildUpstreamUrl(bibleId, bookId, chapter), {
    headers: { 'api-key': env.API_BIBLE_KEY },
  });
  if (!upstream.ok) {
    return addCorsHeaders(new Response('Chapter not available', { status: upstream.status === 404 ? 404 : 502 }));
  }

  const json = await upstream.json<{ data?: { content?: any[] } }>();
  const content = json.data?.content;
  if (!Array.isArray(content)) return addCorsHeaders(new Response('Chapter not available', { status: 502 }));

  const verses = extractVerses(content);
  return addCorsHeaders(new Response(JSON.stringify(verses), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=86400',
    },
  }));
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Handle sync API routes
    if (url.pathname.startsWith('/api/sync')) {
      return handleSyncRequest(request, env);
    }

    // Handle Bible chapter proxy routes
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    // Handle OPTIONS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    const parsed = parseChapterPath(url.pathname);
    if (!parsed) return addCorsHeaders(new Response('Not found', { status: 404 }));

    const cache = caches.default;
    const cacheKey = new Request(url.toString(), request);
    const cached = await cache.match(cacheKey);
    if (cached) return addCorsHeaders(cached);

    const response = await handleChapterRequest(parsed.translationId, parsed.bookId, parsed.chapter, env);
    if (response.ok) ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  },
};
