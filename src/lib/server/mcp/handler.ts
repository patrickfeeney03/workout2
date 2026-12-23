import { OAuthResourceServer, insufficientScope } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { todaySql } from '$lib/server/db';
import { READ_SCOPE, WRITE_SCOPE, authorizationServer, type McpProps } from './oauth';
import { MCP_PATH } from './paths';
import { createMcpServer } from './tools';

/** Serves discovery, the token endpoint and `/mcp` itself. */
export async function handleMcpProtocol(
	request: Request,
	env: Cloudflare.Env,
	ctx: ExecutionContext
): Promise<Response> {
	const { origin, pathname } = new URL(request.url);
	const auth = authorizationServer(origin);

	if (pathname !== MCP_PATH && !pathname.startsWith('/.well-known/oauth-protected-resource')) {
		return auth.fetch(request, env, ctx);
	}

	const resource = new OAuthResourceServer<Cloudflare.Env, McpProps>({
		resourceMetadata: { resource: origin + MCP_PATH, authorization_servers: [origin] },
		requiredScopes: [READ_SCOPE],
		validateToken: (env) => (resource, token) => auth.validateToken<McpProps>(resource, token, env),
		handler: {
			async fetch(request, env, ctx) {
				if (!ctx.auth.scope.includes(READ_SCOPE)) return insufficientScope(ctx.auth, [READ_SCOPE]);
				// Stateless: there is no session to stream to or to delete.
				if (request.method !== 'POST') {
					return new Response(null, { status: 405, headers: { allow: 'POST' } });
				}

				// Start at the primary, so a set logged a moment ago is always visible.
				const db = env.DB.withSession('first-primary');
				const server = createMcpServer(db, ctx.props.userId, todaySql(), {
					canEdit: ctx.auth.scope.includes(WRITE_SCOPE)
				});
				const transport = new WebStandardStreamableHTTPServerTransport({
					sessionIdGenerator: undefined,
					enableJsonResponse: true
				});
				await server.connect(transport);
				return transport.handleRequest(request);
			}
		}
	});
	return resource.fetch(request, env, ctx);
}
