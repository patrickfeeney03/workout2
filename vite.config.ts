import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	// lucide-svelte's ESM barrel uses extensionless imports; bundle it for SSR
	// so Node's resolver never sees it externalized.
	ssr: {
		noExternal: ['lucide-svelte']
	},
	plugins: [
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},

			// adapter-auto only supports some environments, see https://svelte.dev/docs/kit/adapter-auto for a list.
			// If your environment is not supported, or you settled on a specific environment, switch out the adapter.
			// See https://svelte.dev/docs/kit/adapters for more information about adapters.
			adapter: adapter(),

			// Kit's own check runs before hooks and would reject the OAuth token endpoint, which AI
			// clients call without an Origin header. `src/hooks.server.ts` enforces a stricter check on
			// every other route instead; do not remove one without restoring the other.
			csrf: { trustedOrigins: ['*'] }
		})
	]
});
