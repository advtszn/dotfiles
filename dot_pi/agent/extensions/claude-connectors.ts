/**
 * claude-connectors: use your claude.ai connectors (Notion, Slack, Figma, Gmail, Google
 * Drive and Calendar, Granola, Meetings, Claude Data and Docs, …) in pi, the way Claude
 * Code does.
 *
 * At session start it lists the connectors of the account pi's Anthropic login belongs to
 * (GET https://api.anthropic.com/v1/mcp_servers) and registers every eligible one as an MCP
 * server that goes through Anthropic's MCP proxy (https://mcp-proxy.anthropic.com/v1/mcp/<id>).
 * Anthropic holds the sign-ins to Notion, Slack and the rest, so nothing needs a separate login
 * here, and switching account (accounts.ts /switch) switches the connectors with it.
 *
 * Tools load on demand (exposure "deferred"), so 200+ connector tools don't fill the context.
 * Names: claude-<connector>, e.g. claude-notion → tools mcp__claude_notion__notion-search.
 *
 * Like the claude-artifacts entry in mcp.json, requests send Claude Code's user-agent: the
 * proxy is built for Claude Code. If it breaks after a Claude Code update, bump UA.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIST_URL = "https://api.anthropic.com/v1/mcp_servers?limit=100";
const PROXY = "https://mcp-proxy.anthropic.com/v1/mcp";
const UA = "claude-code/2.1.358 (cli)";
const REFRESH_MS = 30 * 60_000; // re-register with a fresh token when auth is passed as a header

type Connector = {
	id: string;
	display_name: string;
	eligible: boolean;
	cached_init_response?: { serverInfo?: { description?: string } };
};

/** First Anthropic account in accounts.json (accounts.ts), for sessions on another provider. */
function firstAnthropicAccount(): string {
	try {
		const a = JSON.parse(readFileSync(join(getAgentDir(), "accounts.json"), "utf8")).accounts?.find((x: any) => x?.provider === "anthropic");
		if (a) return `${a.provider}-${a.name}`;
	} catch {}
	return "anthropic";
}

const slug = (name: string) =>
	name.toLowerCase().replace(/\.com$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export default function (pi: ExtensionAPI) {
	const registered = new Set<string>();
	let useProviderAuth = true; // pi's own `auth: { provider }`, refreshed per call; header fallback if refused
	let timer: ReturnType<typeof setInterval> | undefined;

	let provider = firstAnthropicAccount(); // the Anthropic account this session is on (see accounts.ts)
	const providerOf = (ctx: any) => (ctx.model?.api === "anthropic-messages" ? ctx.model.provider : provider);

	async function token(ctx: any): Promise<string | undefined> {
		const auth = await ctx.modelRegistry.getProviderAuth(provider);
		return /oauth/i.test(auth?.source ?? "") ? auth?.auth?.apiKey : undefined;
	}

	async function sync(ctx: any) {
		const access = await token(ctx);
		if (!access) {
			for (const name of registered) pi.unregisterMcpServer(name);
			registered.clear();
			return; // not on a claude.ai subscription login: no connectors
		}

		let connectors: Connector[] = [];
		try {
			const res = await fetch(LIST_URL, {
				headers: {
					Authorization: `Bearer ${access}`,
					"anthropic-beta": "oauth-2025-04-20,mcp-servers-2025-12-04",
					"anthropic-version": "2023-06-01",
					"User-Agent": UA,
				},
				signal: AbortSignal.timeout(15_000),
			});
			if (!res.ok) return; // keep what's registered
			connectors = ((await res.json()) as { data: Connector[] }).data.filter((c) => c.eligible);
		} catch {
			return;
		}

		const wanted = new Set<string>();
		for (const c of connectors) {
			const name = `claude-${slug(c.display_name)}`;
			wanted.add(name);
			// pi refreshes provider auth per call, so a registered server needs no re-registration
			if (useProviderAuth && registered.has(name)) continue;
			const headers: Record<string, string> = {
				"anthropic-beta": "oauth-2025-04-20",
				"User-Agent": UA,
				"X-Mcp-Client-Session-Id": randomUUID(),
			};
			const base = {
				url: `${PROXY}/${c.id}`,
				description: `claude.ai ${c.display_name} connector${c.cached_init_response?.serverInfo?.description ? `: ${c.cached_init_response.serverInfo.description}` : ""}`.slice(0, 140),
				exposure: "deferred" as const,
			};
			try {
				if (useProviderAuth) {
					pi.registerMcpServer(name, { ...base, headers, auth: { provider } } as any);
				} else {
					pi.registerMcpServer(name, { ...base, headers: { ...headers, Authorization: `Bearer ${access}` } } as any);
				}
			} catch (err) {
				if (useProviderAuth && /auth/i.test(String(err))) {
					useProviderAuth = false; // extension registrations can't use provider auth: pass the token
					return sync(ctx);
				}
				throw err;
			}
			registered.add(name);
		}
		// Connectors that went away, or belong to the previous account
		for (const name of [...registered]) {
			if (!wanted.has(name)) {
				pi.unregisterMcpServer(name);
				registered.delete(name);
			}
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		provider = providerOf(ctx);
		await sync(ctx);
		clearInterval(timer);
		timer = setInterval(() => void sync(ctx), REFRESH_MS);
	});

	pi.registerCommand("connectors", {
		description: "Reload claude.ai connectors for the current Anthropic login",
		handler: async (_args, ctx) => {
			await sync(ctx);
			ctx.ui.notify(registered.size ? `claude.ai connectors: ${[...registered].join(", ")}` : "No claude.ai connectors for this login", "info");
		},
	});

	// Switching account: drop the old account's connectors and load the new one's
	pi.on("model_select", async (event: any, ctx: any) => {
		const next = event.model?.api === "anthropic-messages" ? event.model.provider : provider;
		if (next === provider) return;
		provider = next;
		for (const name of registered) pi.unregisterMcpServer(name);
		registered.clear();
		await sync(ctx);
	});

	pi.on("session_shutdown", async () => clearInterval(timer));
}
