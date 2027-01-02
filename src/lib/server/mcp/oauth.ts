import { OAuthAuthorizationServer } from '@cloudflare/workers-oauth-provider';
import { AUTHORIZE_PATH, MCP_PATH, TOKEN_PATH } from './paths';

export const READ_SCOPE = 'workouts:read';
/** Granted only when the user leaves "Allow editing" ticked; without it no edit tool exists. */
export const WRITE_SCOPE = 'workouts:write';

const DAY_SECONDS = 24 * 60 * 60;

/** Stored encrypted with each grant and handed to the MCP handler with a valid token. */
export interface McpProps {
	readonly userId: number;
}

/**
 * The app is its own authorization server. Built per origin so the same code serves localhost,
 * workers.dev and a custom domain; a token only works on the origin that issued it.
 */
export function authorizationServer(origin: string): OAuthAuthorizationServer<Cloudflare.Env> {
	return new OAuthAuthorizationServer<Cloudflare.Env>({
		issuer: origin,
		resources: [origin + MCP_PATH],
		authorizeEndpoint: origin + AUTHORIZE_PATH,
		tokenEndpoint: origin + TOKEN_PATH,
		scopesSupported: [READ_SCOPE, WRITE_SCOPE, 'offline_access'],
		// Clients identify themselves by a metadata document on their own domain, so there is no
		// open registration endpoint for strangers to write to.
		clientIdMetadataDocumentEnabled: true,
		// Same as the browser session, but sliding: a connector in use stays connected.
		refreshTokenIdleTTL: 90 * DAY_SECONDS
	});
}
