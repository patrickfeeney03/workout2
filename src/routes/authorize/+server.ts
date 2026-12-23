/**
 * The page an AI client sends the user to: sign in as usual, then allow or deny access. Plain HTML
 * rather than a Svelte page because the OAuth library supplies the response headers and cookies
 * that protect the form from forgery and framing.
 */

import { requireUser } from '$lib/server/guards';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals, url, request }) => {
	const user = requireUser(locals, url);
	return withOAuth(url, async ({ authorizationServer }) => {
		const oauth = authorizationServer(url.origin).getOAuthApi(locals.env);
		const authRequest = await oauth.parseAuthRequest(request);
		const details = await oauth.describeConsent(authRequest);
		const consent = await oauth.beginConsent(authRequest);

		const name = escapeHtml(details.clientName);
		const publisher = details.clientDomain
			? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
			: 'The name of this app is not verified.';
		const local = details.redirectIsLoopback
			? '<p class="warn">This gives access to an app on your computer. Continue only if you just started connecting it.</p>'
			: '';
		return page(
			`Connect ${name}?`,
			`<p>${name} will be able to <strong>read</strong> your workouts, exercises, routines, training blocks and notes.</p>
			<p class="muted">${publisher} Access goes to <strong>${escapeHtml(details.redirectHost)}</strong>. You are logged in as ${escapeHtml(user.email ?? user.name)}.</p>
			${local}
			<form method="post" action="/authorize">
				<input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
				<label><input type="checkbox" name="edit" value="yes" checked> <span>Also allow <strong>editing</strong>: swap exercises, change sets, and plan workouts</span></label>
				<button class="primary" name="decision" value="allow">Allow</button>
				<button name="decision" value="deny">Deny</button>
			</form>`,
			200,
			consent.headers
		);
	});
};

export const POST: RequestHandler = async ({ locals, url, request }) => {
	const user = requireUser(locals, url);
	return withOAuth(url, async ({ authorizationServer, READ_SCOPE, WRITE_SCOPE }) => {
		const oauth = authorizationServer(url.origin).getOAuthApi(locals.env);
		const form = await request.formData();
		const handle = String(form.get('handle') ?? '');

		if (form.get('decision') !== 'allow') {
			const denied = await oauth.denyConsent(request, handle);
			return new Response(null, { status: 302, headers: denied.headers });
		}

		const scope = form.get('edit') === 'yes' ? [READ_SCOPE, WRITE_SCOPE] : [READ_SCOPE];
		const approved = await oauth.approveConsent(request, handle, { scope });
		const details = await oauth.describeConsent(approved.request);
		const { redirectTo } = await oauth.completeAuthorization({
			request: approved.request,
			userId: String(user.id),
			metadata: { clientName: details.clientName },
			scope: approved.request.scope,
			props: { userId: user.id }
		});
		approved.headers.set('location', redirectTo);
		return new Response(null, { status: 302, headers: approved.headers });
	});
};

/** Loads the library (workerd only) and turns its expected failures into a redirect or a page. */
async function withOAuth(
	url: URL,
	run: (oauth: typeof import('$lib/server/mcp/oauth')) => Promise<Response>
): Promise<Response> {
	if (import.meta.env.DEV) {
		return new Response('Run `npm run build && npx wrangler dev` to use MCP locally', { status: 501 });
	}
	const { AuthorizationError, CimdFetchError } = await import('@cloudflare/workers-oauth-provider');
	try {
		return await run(await import('$lib/server/mcp/oauth'));
	} catch (error) {
		// Set only once the client and its redirect address have been validated.
		if (error instanceof AuthorizationError && error.redirectTo) {
			return new Response(null, { status: 302, headers: { location: error.redirectTo } });
		}
		if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
			const reason =
				error instanceof AuthorizationError ? error.description : 'The app could not be verified.';
			return page(
				'Could not connect',
				`<p>${escapeHtml(reason ?? 'The request was not valid.')}</p><p class="muted">Go back to your AI app and start connecting again.</p>`,
				400
			);
		}
		throw error;
	}
}

/** Client names and addresses come from outside and must never reach the page unescaped. */
function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** `title` and `body` are HTML: escape anything that is not a literal. */
function page(title: string, body: string, status: number, headers = new Headers()): Response {
	headers.set('content-type', 'text/html; charset=utf-8');
	headers.set('cache-control', 'no-store');
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Gym Tracker</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; background: oklch(0.17 0.008 260); color: oklch(0.93 0.005 260); font: 16px/1.5 ui-sans-serif, system-ui, sans-serif; }
main { max-width: 26rem; margin: 10vh auto 0; padding: 0 1rem; overflow-wrap: anywhere; }
h1 { font-size: 1.5rem; }
.muted { color: oklch(0.68 0.01 260); font-size: 0.9rem; }
.warn { color: oklch(0.8 0.14 80); }
label { display: flex; gap: 0.6rem; align-items: flex-start; margin: 1rem 0; }
input { width: 1.2rem; height: 1.2rem; margin: 0.15rem 0 0; flex: none; accent-color: oklch(0.75 0.16 150); }
button { width: 100%; min-height: 2.75rem; margin-top: 0.6rem; border: 1px solid oklch(0.42 0.012 260); border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.primary { background: oklch(0.75 0.16 150); border-color: transparent; color: oklch(0.2 0.04 150); font-weight: 600; }
</style>
</head>
<body><main><h1>${title}</h1>${body}</main></body>
</html>`,
		{ status, headers }
	);
}
