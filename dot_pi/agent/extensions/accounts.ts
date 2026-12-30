/**
 * accounts: several logins per provider, switched per session with /switch.
 *
 * pi keeps one login per provider ID. For each account this extension registers a copy of
 * a built-in provider under its own provider ID, `<provider>-<name>` (anthropic-work,
 * anthropic-personal, openai-codex-personal, …). Each copy has its own entry in auth.json,
 * signs in with /login like any provider, and is refreshed by pi. /switch moves the current
 * session to the same model on another account: the conversation carries over, and other
 * sessions keep their own account.
 *
 * Config: ~/.pi/agent/accounts.json
 *   { "accounts": [ { "name": "work", "provider": "anthropic" },
 *                   { "name": "personal", "provider": "anthropic" } ] }
 *
 * A built-in provider's own models are hidden once it has accounts and no login of its own,
 * so /model lists each model once per account. Log out of the plain provider and /reload.
 *
 *   /switch                       pick an account
 *   /switch <name>                switch (add the provider when a name is in several: /switch personal openai-codex)
 *   /switch add <name> <provider> add an account, then /login and choose it
 *   /switch remove <name> [provider]
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

type Account = { name: string; provider: string };
const AGENT = getAgentDir();
const CONFIG = join(AGENT, "accounts.json");
const WEB_SEARCH = join(AGENT, "web-search.json");

export const providerId = (a: Account) => `${a.provider}-${a.name}`;

function readJson(path: string): any {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}
const readAccounts = (): Account[] =>
	(readJson(CONFIG)?.accounts ?? []).filter((a: any) => typeof a?.name === "string" && typeof a?.provider === "string");
const writeAccounts = (accounts: Account[]) => writeFileSync(CONFIG, `${JSON.stringify({ accounts }, null, 2)}\n`);
/** Providers with a login of their own in auth.json (read directly: no ctx while loading). */
const storedLogins = (): Set<string> => new Set(Object.keys(readJson(join(AGENT, "auth.json")) ?? {}));

/** pi's own pi-ai package dir: beside pi-coding-agent (flat install) or inside it (nested). */
function piAiDir(): string | undefined {
	let dir = dirname(realpathSync(process.argv[1]));
	while (dir !== dirname(dir) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
	return [join(dir, "node_modules/@earendil-works/pi-ai"), join(dir, "../pi-ai")].find((d) =>
		existsSync(join(d, "dist/providers")),
	);
}

/** The built-in provider object with this id, from pi's own pi-ai (the same code pi runs). */
const natives = new Map<string, any>();
async function loadNativeProvider(id: string): Promise<any> {
	if (natives.has(id)) return natives.get(id);
	const dir = piAiDir();
	if (!dir) throw new Error("pi-ai not found next to pi");
	const folder = join(dir, "dist/providers");
	const files = [`${id}.js`, ...readdirSync(folder).filter((f) => f.endsWith(".js") && !f.includes(".models"))];
	for (const file of new Set(files)) {
		const path = join(folder, file);
		if (!existsSync(path)) continue;
		const mod: any = await import(pathToFileURL(path).href);
		for (const [key, factory] of Object.entries(mod)) {
			if (!key.endsWith("Provider") || typeof factory !== "function" || factory.length > 1) continue;
			try {
				const provider = (factory as () => any)();
				if (provider?.id === id) {
					natives.set(id, provider);
					return provider;
				}
			} catch {
				// a factory that needs arguments isn't a built-in provider
			}
		}
	}
	throw new Error(`no built-in provider "${id}"`);
}

/** A copy of a built-in provider under another provider ID: same API, models, login flow and settings. */
function copyProvider(native: any, id: string, name: string) {
	const retag = (m: any) => ({ ...m, provider: id });
	return {
		...native,
		id,
		name,
		getModels: () => native.getModels().map(retag),
		getAllModels: () => (native.getAllModels?.() ?? native.getModels()).map(retag),
	};
}

export default async function (pi: ExtensionAPI) {
	const registered = new Set<string>();
	let registry: any; // for suggestions, which get no ctx
	pi.on("session_start", async (_e, ctx) => {
		registry = ctx.modelRegistry;
	});

	/** Built-in providers an account can copy: every provider with models, plus ones already used. */
	function baseProviders(): { id: string; name: string }[] {
		const list = readAccounts();
		const copies = new Set(list.map(providerId));
		const ids = new Set<string>([...list.map((a) => a.provider)]);
		for (const m of registry?.getAll?.() ?? []) if (!copies.has(m.provider)) ids.add(m.provider);
		return [...ids].sort().map((id) => ({ id, name: registry?.getProviderDisplayName?.(id) ?? id }));
	}

	/** Suggestions for the word being typed, by its position: /switch <name|add|remove> <…> <…> */
	function complete(text: string) {
		const words = text.split(/\s+/).filter(Boolean);
		const typing = text.endsWith(" ") || text === "" ? "" : (words.pop() ?? "");
		const before = words.length ? `${words.join(" ")} ` : "";
		const list = readAccounts();
		const names = [...new Set(list.map((a) => a.name))];
		const providersOf = (name: string) => list.filter((a) => a.name === name).map((a) => a.provider);
		let options: { value: string; description?: string }[] = [];

		if (words.length === 0) {
			options = [
				...names.map((n) => ({ value: n, description: providersOf(n).join(", ") })),
				{ value: "add", description: "add an account: add <name> <provider>" },
				{ value: "remove", description: "remove an account: remove <name> [provider]" },
			];
		} else if (words[0] === "add" && words.length === 2) {
			const taken = new Set(providersOf(words[1]));
			options = baseProviders()
				.filter((p) => !taken.has(p.id))
				.map((p) => ({ value: p.id, description: `${p.name} → ${p.id}-${words[1]}` }));
		} else if (words[0] === "remove" && words.length === 1) {
			options = names.map((n) => ({ value: n, description: providersOf(n).join(", ") }));
		} else if ((words[0] === "remove" && words.length === 2) || (words.length === 1 && names.includes(words[0]))) {
			const name = words[words.length - 1];
			const ps = providersOf(name);
			if (ps.length > 1) options = ps.map((p) => ({ value: p, description: `${p}-${name}` }));
		}

		const hits = options.filter((o) => o.value.startsWith(typing));
		return hits.length ? hits.map((o) => ({ value: `${before}${o.value}`, label: o.value, description: o.description })) : null;
	}

	async function register(a: Account) {
		const id = providerId(a);
		if (registered.has(id)) return;
		const native = await loadNativeProvider(a.provider);
		pi.registerProvider(copyProvider(native, id, `${native.name ?? a.provider} (${a.name})`) as any);
		registered.add(id);
	}

	// Registered while pi loads, so a session resumed on an account finds its model.
	const accounts = readAccounts();
	for (const a of accounts) {
		try {
			await register(a);
		} catch (err) {
			console.error(`accounts: couldn't add ${a.name} (${a.provider}): ${err instanceof Error ? err.message : err}`);
		}
	}
	// Hide a built-in provider's own models once its accounts replace it (no login of its own left).
	const logins = storedLogins();
	for (const base of new Set(accounts.map((a) => a.provider))) {
		if (!logins.has(base)) pi.registerProvider(base, { models: [] } as any);
	}

	const find = (list: Account[], name?: string, provider?: string) =>
		list.filter((a) => a.name === name && (!provider || a.provider === provider));

	async function switchTo(a: Account, ctx: any) {
		const id = providerId(a);
		const current = ctx.model;
		if (current?.provider === id) return ctx.ui.notify(`Already on ${a.name}`, "info");
		const models = ctx.modelRegistry.getAll().filter((m: any) => m.provider === id);
		const defaultId = ctx.modelRegistry.getProvider(id)?.getDefaultModelId?.();
		// Same model on the other account; otherwise the provider's default, then its first model
		const model =
			(current && models.find((m: any) => m.id === current.id)) ??
			models.find((m: any) => m.id === defaultId) ??
			models[0];
		if (!model) return ctx.ui.notify(`${a.name} has no models (${id})`, "error");
		const level = pi.getThinkingLevel();
		if (!(await pi.setModel(model))) {
			return ctx.ui.notify(`${a.name} isn't signed in. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(id)}".`, "warning");
		}
		pi.setThinkingLevel(level);
		const crossed = current && current.api !== model.api;
		ctx.ui.notify(
			`Switched to ${a.name} · ${model.id}${crossed ? ". Earlier thinking doesn't carry over to another provider, and the next reply re-reads the whole conversation." : ""}`,
			"info",
		);
	}

	pi.registerCommand("switch", {
		description: "Switch this session to another account: /switch, /switch <name>, /switch add <name> <provider>",
		getArgumentCompletions: (prefix: string) => complete(prefix),
		handler: async (args, ctx) => {
			const list = readAccounts();
			const [cmd, name, provider] = (args ?? "").trim().split(/\s+/).filter(Boolean);

			if (cmd === "add") {
				if (!name || !provider) return ctx.ui.notify("Usage: /switch add <name> <provider>, e.g. /switch add personal anthropic", "warning");
				if (find(list, name, provider).length) return ctx.ui.notify(`${provider}-${name} already exists`, "warning");
				const account = { name, provider };
				try {
					await register(account);
				} catch (err) {
					return ctx.ui.notify(`Couldn't add ${name}: ${err instanceof Error ? err.message : err}`, "error");
				}
				writeAccounts([...list, account]);
				// Searches on the new account use the lighter model its provider already has
				const ws = readJson(WEB_SEARCH);
				const sm = ws?.searchModels;
				const same = sm && Object.keys(sm).find((k) => k === provider || k.startsWith(`${provider}-`));
				if (same && !sm[providerId(account)]) {
					sm[providerId(account)] = sm[same];
					writeFileSync(WEB_SEARCH, `${JSON.stringify(ws, null, 2)}\n`);
				}
				return ctx.ui.notify(`Added ${providerId(account)}. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(providerId(account))}", then /switch ${name}.`, "info");
			}

			if (cmd === "remove") {
				const hits = find(list, name, provider);
				if (hits.length !== 1) return ctx.ui.notify(hits.length ? `${name} is in several providers: /switch remove ${name} <provider>` : `No account named ${name}`, "warning");
				writeAccounts(list.filter((a) => a !== hits[0]));
				return ctx.ui.notify(`Removed ${providerId(hits[0])}. Its login stays in auth.json until you /logout it.`, "info");
			}

			if (!list.length) return ctx.ui.notify("No accounts yet. Add one: /switch add work anthropic", "info");

			let target: Account | undefined;
			if (cmd) {
				const hits = find(list, cmd, name);
				if (hits.length !== 1) return ctx.ui.notify(hits.length ? `${cmd} is in several providers: /switch ${cmd} <provider>` : `No account named ${cmd}`, "warning");
				target = hits[0];
			} else {
				const rows = list.map((a) => {
					const id = providerId(a);
					const here = ctx.model?.provider === id ? "  ✓" : "";
					const out = ctx.modelRegistry.getProviderAuthStatus(id)?.configured ? "" : "  (not signed in)";
					return `${a.name} · ${id}${out}${here}`;
				});
				const choice = await ctx.ui.select("Switch account", rows);
				if (!choice) return;
				target = list[rows.indexOf(choice)];
			}
			await switchTo(target, ctx);
		},
	});
}
