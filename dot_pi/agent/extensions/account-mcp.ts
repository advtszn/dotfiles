/**
 * account-mcp: MCP servers that sign in with the session's account.
 *
 * An mcp.json entry with `auth: { provider }` always sends one login. Servers listed in
 * ~/.pi/agent/account-mcp.json instead use the login of the account this session is on
 * (see accounts.ts), and move with /switch. The file is local; this code holds no addresses.
 *
 *   { "servers": {
 *       "my-server": {
 *         "provider": "anthropic",            // which provider's accounts it follows
 *         "url": "https://…", "headers": { … }, "description": "…",
 *         "exposure": "deferred", "toolExposure": { … } } } }
 *
 * When the session is on another provider, a server keeps the account it last used,
 * or the first account of its provider in accounts.json.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Server = Record<string, any> & { provider?: string };
const AGENT = getAgentDir();

function readJson(path: string): any {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}
const accountIds = (provider: string): string[] =>
	(readJson(join(AGENT, "accounts.json"))?.accounts ?? [])
		.filter((a: any) => a?.provider === provider)
		.map((a: any) => `${a.provider}-${a.name}`);

export default function (pi: ExtensionAPI) {
	const using = new Map<string, string>(); // server name → provider ID its login comes from

	/** The provider ID a server of `provider` should sign in with, given the session's model. */
	function accountFor(provider: string, model: any, previous?: string): string {
		const ids = accountIds(provider);
		if (model?.provider && (model.provider === provider || ids.includes(model.provider))) return model.provider;
		return previous ?? ids[0] ?? provider;
	}

	function sync(model: any) {
		const servers: Record<string, Server> = readJson(join(AGENT, "account-mcp.json"))?.servers ?? {};
		for (const [name, { provider = "anthropic", ...config }] of Object.entries(servers)) {
			const id = accountFor(provider, model, using.get(name));
			if (using.get(name) === id) continue;
			pi.registerMcpServer(name, { ...config, auth: { provider: id } } as any); // replaces an earlier registration
			using.set(name, id);
		}
		for (const name of [...using.keys()]) {
			if (!(name in servers)) {
				pi.unregisterMcpServer(name);
				using.delete(name);
			}
		}
	}

	pi.on("session_start", async (_event, ctx) => sync(ctx.model));
	pi.on("model_select", async (event: any) => sync(event.model));
}
