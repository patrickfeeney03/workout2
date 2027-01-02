import { isMcpProtocolPath } from './mcp/paths';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Replaces SvelteKit's built-in form check (turned off in `vite.config.ts`): every state-changing
 * request must come from this origin, whatever its content type. The MCP protocol endpoints are
 * exempt because they never read cookies; they authenticate with codes and bearer tokens.
 */
export function isForbiddenCrossSiteRequest(request: Request, url: URL): boolean {
	if (SAFE_METHODS.has(request.method) || isMcpProtocolPath(url.pathname)) return false;
	return request.headers.get('origin') !== url.origin;
}
