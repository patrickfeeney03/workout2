import { createExecutionContext, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handle } from '../../src/hooks.server';
import { GET as authorizePage, POST as authorizeSubmit } from '../../src/routes/authorize/+server';
import { listConnections, revokeConnection } from '$lib/server/mcp/connections';
import { authorizationServer } from '$lib/server/mcp/oauth';
import { SESSION_COOKIE, createSession } from '$lib/server/session';
import { getDb, seedExercise, seedUser } from '../support/fixtures';

const ORIGIN = 'https://gym.example.com';
const CALLBACK = 'https://ai.example.com/callback';

/** Sends a request through the real hook, routing `/authorize` to its endpoint like Kit does. */
async function send(path: string, init: RequestInit = {}): Promise<Response> {
	const request = new Request(ORIGIN + path, { redirect: 'manual', ...init });
	const jar = new Map(
		(request.headers.get('cookie') ?? '').split('; ').filter(Boolean).map((pair) => {
			const at = pair.indexOf('=');
			return [pair.slice(0, at), pair.slice(at + 1)] as const;
		})
	);
	const event = {
		request,
		url: new URL(request.url),
		locals: {},
		platform: { env, ctx: createExecutionContext() },
		cookies: { get: (name: string) => jar.get(name), set() {}, delete() {} }
	};
	const resolve = async () => {
		if (event.url.pathname !== '/authorize') return new Response('page');
		const route = request.method === 'POST' ? authorizeSubmit : authorizePage;
		return route(event as never);
	};
	try {
		return await handle({ event, resolve } as never);
	} catch (thrown) {
		const { status, location } = thrown as { status: number; location: string };
		if (!location) throw thrown;
		return new Response(null, { status, headers: { location } });
	}
}

function form(values: Record<string, string>, headers: Record<string, string> = {}): RequestInit {
	return { method: 'POST', body: new URLSearchParams(values), headers };
}

function rpc(method: string, params: unknown, token?: string): RequestInit {
	return {
		method: 'POST',
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
		headers: {
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
			...(token ? { authorization: `Bearer ${token}` } : {})
		}
	};
}

const rpcCall = (name: string, args: unknown) => (token: string) =>
	rpc('tools/call', { name, arguments: args }, token);

const base64Url = (bytes: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function openConsent(sessionId: string) {
	const { clientId } = await authorizationServer(ORIGIN).getOAuthApi(env).createClient({
		clientName: 'Test <b>AI</b>',
		redirectUris: [CALLBACK],
		tokenEndpointAuthMethod: 'none'
	});
	const verifier = 'v'.repeat(64);
	const challenge = base64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
	const query = new URLSearchParams({
		response_type: 'code',
		client_id: clientId,
		redirect_uri: CALLBACK,
		scope: 'workouts:read',
		state: 'xyz',
		code_challenge: challenge,
		code_challenge_method: 'S256',
		resource: `${ORIGIN}/mcp`
	});
	const path = `/authorize?${query}`;
	const session = `${SESSION_COOKIE}=${sessionId}`;
	const page = await send(path, { headers: { cookie: session } });
	const html = await page.text();
	const binding = page.headers.getSetCookie().find((cookie) => cookie.startsWith('__Host-'))!.split(';')[0];
	const handle = /name="handle" value="([^"]+)"/.exec(html)![1];
	return { path, page, html, handle, cookie: `${session}; ${binding}`, clientId, verifier };
}

async function connect(userId: number, options: { edit?: boolean } = {}): Promise<string> {
	const consent = await openConsent(await createSession(getDb(), userId));
	const allowed = await send(
		'/authorize',
		form({ handle: consent.handle, decision: 'allow', ...(options.edit ? { edit: 'yes' } : {}) }, { cookie: consent.cookie, origin: ORIGIN })
	);
	const target = new URL(allowed.headers.get('location')!);
	expect(target.origin + target.pathname).toBe(CALLBACK);
	expect(target.searchParams.get('state')).toBe('xyz');

	// No Origin header, as when Claude's servers call it.
	const response = await send(
		'/oauth/token',
		form({
			grant_type: 'authorization_code',
			code: target.searchParams.get('code')!,
			client_id: consent.clientId,
			redirect_uri: CALLBACK,
			code_verifier: consent.verifier
		})
	);
	expect(response.status).toBe(200);
	const tokens = (await response.json()) as { access_token: string; refresh_token?: string };
	expect(tokens.refresh_token).toBeTruthy();
	return tokens.access_token;
}

// The hook imports the MCP SDK lazily; load it here so no single test pays for transforming it.
beforeAll(async () => {
	await import('$lib/server/mcp/handler');
}, 60_000);

beforeEach(async () => {
	vi.stubEnv('DEV', false);
	// Storage is shared between tests: drop connections made by earlier ones.
	const { keys } = await env.OAUTH_KV.list();
	await Promise.all(keys.map(({ name }) => env.OAUTH_KV.delete(name)));
	await seedUser({ id: 1 });
	await seedUser({ id: 2 });
	await seedExercise({ id: 1, userId: 1, name: 'My Squat' });
	await seedExercise({ id: 2, userId: 2, name: 'Their Squat' });
});

describe('MCP connector', () => {
	it('challenges requests without a valid token and publishes discovery metadata', async () => {
		for (const token of [undefined, 'made:up:token']) {
			const response = await send('/mcp', rpc('tools/list', {}, token));
			expect(response.status).toBe(401);
			expect(response.headers.get('www-authenticate')).toContain('/.well-known/oauth-protected-resource/mcp');
		}
		const resource = await (await send('/.well-known/oauth-protected-resource/mcp')).json();
		expect(resource).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN] });
		const metadata = await (await send('/.well-known/oauth-authorization-server')).json();
		// Both are what Claude needs to identify itself without registering.
		expect(metadata).toMatchObject({
			client_id_metadata_document_supported: true,
			token_endpoint_auth_methods_supported: expect.arrayContaining(['none'])
		});
	});

	it('sends a logged-out user to the login page and back', async () => {
		const response = await send('/authorize?client_id=x');
		expect(response.headers.get('location')).toBe(`/login?next=${encodeURIComponent('/authorize?client_id=x')}`);
	});

	it('connects, serves only the signed-in user, and stops when disconnected', async () => {
		const token = await connect(1);

		const init = await send('/mcp', rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }, token));
		expect(init.status).toBe(200);

		const list = (await (await send('/mcp', rpc('tools/list', {}, token))).json()) as any;
		expect(list.result.tools.map((tool: any) => tool.name).sort()).toEqual([
			'get_exercise_history', 'get_swap_options', 'get_training_block', 'get_training_log', 'get_workouts', 'list_exercises', 'list_routines'
		]);
		expect(list.result.tools.every((tool: any) => tool.annotations.readOnlyHint)).toBe(true);

		const call = (await (await send('/mcp', rpc('tools/call', { name: 'list_exercises', arguments: {} }, token))).json()) as any;
		expect(call.result.content[0].text).toContain('My Squat');
		expect(call.result.content[0].text).not.toContain('Their Squat');

		const missing = (await (await send('/mcp', rpc('tools/call', { name: 'get_swap_options', arguments: { exercise: 'Their Squat' } }, token))).json()) as any;
		expect(missing.result.isError).toBe(true);

		const [connection] = await listConnections(env, ORIGIN, 1);
		expect(connection.name).toBe('Test <b>AI</b>');
		await revokeConnection(env, ORIGIN, 2, connection.id); // someone else's: no effect
		expect(await listConnections(env, ORIGIN, 1)).toHaveLength(1);
		await revokeConnection(env, ORIGIN, 1, connection.id);
		expect((await send('/mcp', rpc('tools/list', {}, token))).status).toBe(401);
	});

	it('edits only when the user allowed editing', async () => {
		const create = rpcCall('create_exercise', { name: 'Hack Squat' });
		const readToken = await connect(1);
		const refused = (await (await send('/mcp', create(readToken))).json()) as any;
		expect(refused.result?.isError ?? Boolean(refused.error)).toBe(true);
		expect(await getDb().prepare("SELECT 1 FROM exercises WHERE name = 'Hack Squat'").first()).toBeNull();

		const editToken = await connect(1, { edit: true });
		const saved = (await (await send('/mcp', create(editToken))).json()) as any;
		expect(saved.result.isError).toBeFalsy();
		expect(await getDb().prepare("SELECT user_id FROM exercises WHERE name = 'Hack Squat'").first()).toEqual({ user_id: 1 });
	});

	it('protects the consent page: escaping, framing, forgery and denial', async () => {
		const consent = await openConsent(await createSession(getDb(), 1));
		expect(consent.html).not.toContain('<b>AI</b>');
		expect(consent.page.headers.get('x-frame-options')).toBe('DENY');

		const body = { handle: consent.handle, decision: 'allow' };
		const forged = await send('/authorize', form(body, { cookie: consent.cookie, origin: 'https://evil.example' }));
		expect(forged.status).toBe(403);
		const otherBrowser = await send('/authorize', form(body, { cookie: consent.cookie.split('; ')[0], origin: ORIGIN }));
		expect(otherBrowser.status).toBe(400);

		const denied = await send('/authorize', form({ ...body, decision: 'deny' }, { cookie: consent.cookie, origin: ORIGIN }));
		expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
		expect(await listConnections(env, ORIGIN, 1)).toHaveLength(0);
	});

	it('still blocks cross-site and origin-less writes to the rest of the app', async () => {
		expect((await send('/logout', form({}))).status).toBe(403);
		expect((await send('/workouts', form({}, { origin: 'https://evil.example' }))).status).toBe(403);
		expect((await send('/workouts', form({}, { origin: ORIGIN }))).status).toBe(200);
	});
});
