/** Kept free of imports so the request hook can use it without loading the OAuth library. */

export const MCP_PATH = '/mcp';
export const TOKEN_PATH = '/oauth/token';
export const AUTHORIZE_PATH = '/authorize';

/** Endpoints AI clients call directly. `/authorize` is not one: that is a page the user sees. */
export function isMcpProtocolPath(pathname: string): boolean {
	return (
		pathname === MCP_PATH ||
		pathname === TOKEN_PATH ||
		pathname.startsWith('/.well-known/oauth-authorization-server') ||
		pathname.startsWith('/.well-known/oauth-protected-resource')
	);
}
