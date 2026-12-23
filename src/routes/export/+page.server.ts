import { requireUser } from '$lib/server/guards';
import { todaySql } from '$lib/server/db';
import { EXPORT_RANGES, exportTrainingLog } from '$lib/server/services/export';
import { MCP_PATH } from '$lib/server/mcp/paths';
import type { Actions, PageServerLoad } from './$types';

/** The OAuth library only loads inside workerd, so connections are unavailable in `vite dev`. */
async function connections() {
	return import.meta.env.DEV ? null : import('$lib/server/mcp/connections');
}

export const load: PageServerLoad = async ({ locals, url }) => {
	const user = requireUser(locals, url);

	const log = await exportTrainingLog(locals.db, user.id, {
		range: url.searchParams.get('range'),
		today: todaySql()
	});

	const store = await connections();

	return {
		log,
		ranges: [...EXPORT_RANGES],
		connectorUrl: url.origin + MCP_PATH,
		connections: store ? await store.listConnections(locals.env, url.origin, user.id) : []
	};
};

export const actions: Actions = {
	disconnect: async ({ request, locals, url }) => {
		const user = requireUser(locals, url);
		const id = String((await request.formData()).get('id') ?? '');
		const store = await connections();
		if (store && id) await store.revokeConnection(locals.env, url.origin, user.id, id);
		return { disconnected: true };
	}
};
