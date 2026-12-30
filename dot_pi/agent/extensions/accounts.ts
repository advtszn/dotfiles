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
 *   /switch <provider-id>         switch, e.g. /switch anthropic-personal
 *   /switch add <name> <provider> add an account (provider ID <provider>-<name>), then /login and choose it
 *   /switch remove <provider-id>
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

/** pi's own package dir (pi-coding-agent). */
function piDir(): string {
	let dir = dirname(realpathSync(process.argv[1]));
	while (dir !== dirname(dir) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
	return dir;
}

/** pi's own pi-ai package dir: beside pi-coding-agent (flat install) or inside it (nested). */
function piAiDir(): string | undefined {
	const dir = piDir();
	return [join(dir, "node_modules/@earendil-works/pi-ai"), join(dir, "../pi-ai")].find((d) =>
		existsSync(join(d, "dist/providers")),
	);
}

/** pi's own default model per built-in provider (the table /model and new sessions use). */
let defaults: Record<string, string> | undefined;
async function defaultModelFor(provider: string): Promise<string | undefined> {
	if (!defaults) {
		defaults = {};
		const path = join(piDir(), "dist/core/model-resolver.js");
		if (existsSync(path)) {
			try {
				defaults = (await import(pathToFileURL(path).href)).defaultModelPerProvider ?? {};
			} catch {}
		}
	}
	return defaults[provider];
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
		let options: { value: string; description?: string }[] = [];

		const ids = list.map((a) => ({ value: providerId(a), description: registry?.getProviderDisplayName?.(providerId(a)) }));
		if (words.length === 0) {
			options = [
				...ids,
				{ value: "add", description: "add an account: add <name> <provider>" },
				{ value: "remove", description: "remove an account: remove <provider-id>" },
			];
		} else if (words[0] === "add" && words.length === 2) {
			const taken = new Set(list.filter((a) => a.name === words[1]).map((a) => a.provider));
			options = baseProviders()
				.filter((p) => !taken.has(p.id))
				.map((p) => ({ value: p.id, description: `${p.name} → ${p.id}-${words[1]}` }));
		} else if (words[0] === "remove" && words.length === 1) {
			options = ids;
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

	const byId = (list: Account[], id?: string) => list.find((a) => providerId(a) === id);

	async function switchTo(a: Account, ctx: any) {
		const id = providerId(a);
		const current = ctx.model;
		if (current?.provider === id) return ctx.ui.notify(`Already on ${id}`, "info");
		const models = ctx.modelRegistry.getAll().filter((m: any) => m.provider === id);
		const defaultId = ctx.modelRegistry.getProvider(id)?.getDefaultModelId?.() ?? (await defaultModelFor(a.provider));
		// Same model on the other account; otherwise pi's default for the provider, then its first model
		const model =
			(current && models.find((m: any) => m.id === current.id)) ??
			models.find((m: any) => m.id === defaultId) ??
			models[0];
		if (!model) return ctx.ui.notify(`${id} has no models`, "error");
		const level = pi.getThinkingLevel();
		if (!(await pi.setModel(model))) {
			return ctx.ui.notify(`${id} isn't signed in. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(id)}".`, "warning");
		}
		pi.setThinkingLevel(level);
		const crossed = current && current.api !== model.api;
		ctx.ui.notify(
			`Switched to ${id} · ${model.id}${crossed ? ". Earlier thinking doesn't carry over to another provider, and the next reply re-reads the whole conversation." : ""}`,
			"info",
		);
	}

	pi.registerCommand("switch", {
		description: "Switch this session to another account: /switch, /switch <provider-id>, /switch add <name> <provider>",
		getArgumentCompletions: (prefix: string) => complete(prefix),
		handler: async (args, ctx) => {
			const list = readAccounts();
			const [cmd, name, provider] = (args ?? "").trim().split(/\s+/).filter(Boolean);

			if (cmd === "add") {
				if (!name || !provider) return ctx.ui.notify("Usage: /switch add <name> <provider>, e.g. /switch add personal anthropic", "warning");
				if (byId(list, `${provider}-${name}`)) return ctx.ui.notify(`${provider}-${name} already exists`, "warning");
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
				return ctx.ui.notify(`Added ${providerId(account)}. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(providerId(account))}", then /switch ${providerId(account)}.`, "info");
			}

			if (cmd === "remove") {
				const hit = byId(list, name);
				if (!hit) return ctx.ui.notify(`No account ${name ?? ""}. Use its provider ID, e.g. /switch remove anthropic-personal`, "warning");
				writeAccounts(list.filter((a) => a !== hit));
				// Drop it from /login and /model now, not only after /reload
				pi.unregisterProvider(providerId(hit));
				registered.delete(providerId(hit));
				return ctx.ui.notify(`Removed ${providerId(hit)}. Its login stays in auth.json until you /logout it.`, "info");
			}

			if (!list.length) return ctx.ui.notify("No accounts yet. Add one: /switch add work anthropic", "info");

			let target: Account | undefined;
			if (cmd) {
				target = byId(list, cmd);
				if (!target) return ctx.ui.notify(`No account ${cmd}. Use its provider ID, e.g. /switch anthropic-personal`, "warning");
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
