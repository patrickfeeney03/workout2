import { WRITE_SCOPE, authorizationServer } from './oauth';

export interface Connection {
	readonly id: string;
	readonly name: string;
	readonly canEdit: boolean;
	/** YYYY-MM-DD */
	readonly connectedOn: string;
}

/** AI clients the user has allowed to use their data, newest first. */
export async function listConnections(
	env: Cloudflare.Env,
	origin: string,
	userId: number
): Promise<Connection[]> {
	const { items } = await authorizationServer(origin).getOAuthApi(env).listUserGrants(String(userId));
	return items
		.toSorted((a, b) => b.createdAt - a.createdAt)
		.map((grant) => ({
			id: grant.id,
			name: String(grant.metadata?.clientName ?? grant.clientId),
			canEdit: grant.scope.includes(WRITE_SCOPE),
			connectedOn: new Date(grant.createdAt * 1000).toISOString().slice(0, 10)
		}));
}

export async function revokeConnection(
	env: Cloudflare.Env,
	origin: string,
	userId: number,
	grantId: string
): Promise<void> {
	await authorizationServer(origin).getOAuthApi(env).revokeGrant(grantId, String(userId));
}
