import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			// E8.1.2: `POST /api/auth/register` exige `AUTH_INVITE_CODE`. El binding
			// se inyecta SOLO en el entorno de tests (Miniflare lo fusiona sobre la
			// config de `wrangler.jsonc`) para poder cubrir el camino feliz del
			// registro sin tocar `wrangler.jsonc` ni el despliegue. Valor ficticio:
			// nunca se usa fuera de la suite.
			miniflare: {
				bindings: { AUTH_INVITE_CODE: "test-invite-code-e812" },
			},
		}),
	],
});
