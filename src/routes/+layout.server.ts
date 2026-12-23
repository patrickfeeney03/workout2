import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals }) => {
	// Everything returned here is sent to the browser: never pass the whole row (password hash).
	const { user } = locals;
	return {
		user: user && { id: user.id, name: user.name, email: user.email }
	};
};
