import type { Handle, RequestEvent } from '@sveltejs/kit';
import { SESSION_COOKIE } from '$lib/server/session';
import { getCachedSessionUser } from '$lib/server/sessionCache';
import {
	D1_BOOKMARK_COOKIE,
	d1BookmarkCookieOptions,
	serializeD1BookmarkCookie,
	startD1Session
} from '$lib/server/d1';
import { isForbiddenCrossSiteRequest } from '$lib/server/csrf';
import { isMcpProtocolPath } from '$lib/server/mcp/paths';

/**
 * Attach a D1 session to every request, then persist its bookmark in a cookie so the next request
 * may read from any replica that is at least as fresh as everything this browser has seen. A write
 * advances the bookmark past the write on the primary; the following page load can use a replica
 * without losing read-after-write consistency. See `$lib/server/d1`.
 */
export const handle: Handle = async ({ event, resolve }) => {
	if (isForbiddenCrossSiteRequest(event.request, event.url)) {
		return new Response('Cross-site requests are forbidden', { status: 403 });
	}

	const env = event.platform?.env;
	event.locals.user = null;

	if (!env?.DB) {
		return resolve(event);
	}

	// Token, discovery and MCP requests come from AI clients, not browsers: no session cookie, no
	// bookmark. Imported lazily because the OAuth library only loads inside workerd, not `vite dev`.
	if (isMcpProtocolPath(event.url.pathname)) {
		if (import.meta.env.DEV) {
			return new Response('Run `npm run build && npx wrangler dev` to use MCP locally', { status: 501 });
		}
		const { handleMcpProtocol } = await import('$lib/server/mcp/handler');
		return handleMcpProtocol(event.request, env, event.platform!.ctx as unknown as ExecutionContext);
	}

	const previousBookmark = event.cookies.get(D1_BOOKMARK_COOKIE);
	const session = startD1Session(env.DB, previousBookmark);
	event.locals.db = session;
	event.locals.env = env;

	const sessionId = event.cookies.get(SESSION_COOKIE);
	if (sessionId) {
		const user = await getCachedSessionUser(
			session,
			event.platform?.caches,
			event.platform?.ctx,
			sessionId
		);
		if (user) {
			event.locals.user = user;
		} else {
			event.cookies.delete(SESSION_COOKIE, { path: '/' });
		}
	}

	try {
		const response = await resolve(event);
		persistBookmark(event, session, previousBookmark, response);
		return response;
	} catch (error) {
		// Redirects thrown by actions/endpoints surface here. SvelteKit serializes the cookies
		// queued through `event.cookies` when it turns the throw into a response, so queue the
		// bookmark before rethrowing; the success path appends it to the response directly instead.
		persistBookmark(event, session, previousBookmark);
		throw error;
	}
};

function persistBookmark(
	event: RequestEvent,
	session: D1DatabaseSession,
	previousBookmark: string | undefined,
	response?: Response
): void {
	const bookmark = session.getBookmark();
	if (!bookmark || bookmark === previousBookmark) return;
	if (response) {
		response.headers.append('set-cookie', serializeD1BookmarkCookie(bookmark, event.url));
	} else {
		event.cookies.set(D1_BOOKMARK_COOKIE, bookmark, d1BookmarkCookieOptions(event.url));
	}
}
