/**
 * accounts: several logins per provider, switched per session with /switch.
 *
 * pi keeps one login per provider. This extension registers a copy of a built-in
 * provider for each extra account (anthropic-personal, openai-codex-work, …), so each
 * account has its own entry in auth.json, signs in with /login, and is refreshed by pi
 * like any provider. /switch moves the current session to the same model on another
 * account: the conversation is untouched, and other sessions keep their own account.
 *
 * Config: ~/.pi/agent/accounts.json
 *   { "accounts": [
 *       { "name": "work",     "provider": "anthropic" },
 *       { "name": "personal", "provider": "anthropic-personal", "base": "anthropic" } ] }
 * An account with `base` is a copy of that built-in provider; one without is the provider itself.
 *
 *   /switch                     pick an account
 *   /switch personal            switch directly
 *   /switch add <name> <base>   add an account (then /login and pick it)
 *   /switch remove <name>       forget an account (its login stays in auth.json until /logout)
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

type Account = { name: string; provider: string; base?: string };
const CONFIG = join(getAgentDir(), "accounts.json");
const WEB_SEARCH = join(getAgentDir(), "web-search.json");

function readAccounts(): Account[] {
	try {
		return (JSON.parse(readFileSync(CONFIG, "utf8")).accounts ?? []) as Account[];
	} catch {
		return [];
	}
}
function writeAccounts(accounts: Account[]) {
	writeFileSync(CONFIG, `${JSON.stringify({ accounts }, null, 2)}\n`);
}

/** pi's own pi-ai package dir: beside pi-coding-agent (flat install) or inside it (nested). */
function piAiDir(): string | undefined {
	let dir = dirname(realpathSync(process.argv[1]));
	while (dir !== dirname(dir) && !existsSync(join(dir, "package.json"))) dir = dirname(dir);
	return [join(dir, "node_modules/@earendil-works/pi-ai"), join(dir, "../pi-ai")].find((d) =>
		existsSync(join(d, "dist/providers")),
	);
}

/** The built-in provider object with id `base`, from pi's own pi-ai (same code pi runs). */
async function loadNativeProvider(base: string): Promise<any> {
	const dir = piAiDir();
	if (!dir) throw new Error("pi-ai not found next to pi");
	const providers = join(dir, "dist/providers");
	const files = [`${base}.js`, ...readdirSync(providers).filter((f) => f.endsWith(".js") && !f.includes("."+"models"))];
	for (const file of [...new Set(files)]) {
		const path = join(providers, file);
		if (!existsSync(path)) continue;
		const mod: any = await import(pathToFileURL(path).href);
		for (const [key, value] of Object.entries(mod)) {
			if (!key.endsWith("Provider") || typeof value !== "function" || (value as any).length > 1) continue;
			try {
				const provider = (value as () => any)();
				if (provider?.id === base) return provider;
			} catch {
				// a factory that needs arguments isn't the one we want
			}
		}
	}
	throw new Error(`no built-in provider "${base}"`);
}

/** A copy of `native` under another id: same API, models, login flow and settings. */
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

const label = (base: string, name: string) => `${base[0].toUpperCase()}${base.slice(1)} (${name})`;

export default async function (pi: ExtensionAPI) {
	const registered = new Set<string>();

	async function registerCopy(a: Account) {
		if (!a.base || registered.has(a.provider)) return;
		const native = await loadNativeProvider(a.base);
		pi.registerProvider(copyProvider(native, a.provider, label(native.name ?? a.base, a.name)) as any);
		registered.add(a.provider);
	}

	// Registered while pi loads, so a session resumed on a copied account finds its model.
	for (const a of readAccounts()) {
		try {
			await registerCopy(a);
		} catch (err) {
			console.error(`accounts: couldn't add ${a.name}: ${err instanceof Error ? err.message : err}`);
		}
	}

	async function switchTo(a: Account, ctx: any) {
		const current = ctx.model;
		if (current?.provider === a.provider) return ctx.ui.notify(`Already on ${a.name}`, "info");
		const model =
			(current && ctx.modelRegistry.find(a.provider, current.id)) ??
			ctx.modelRegistry.getAll().find((m: any) => m.provider === a.provider);
		if (!model) return ctx.ui.notify(`${a.name} has no models (provider ${a.provider})`, "error");
		const level = pi.getThinkingLevel();
		if (!(await pi.setModel(model))) {
			return ctx.ui.notify(`${a.name} isn't signed in. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(a.provider)}".`, "warning");
		}
		pi.setThinkingLevel(level);
		ctx.ui.notify(`Switched to ${a.name} · ${model.id}`, "info");
	}

	pi.registerCommand("switch", {
		description: "Switch this session to another account (/switch, /switch <name>, /switch add <name> <provider>)",
		getArgumentCompletions: (prefix: string) => {
			const words = ["add", "remove", ...readAccounts().map((a) => a.name)];
			return words.filter((w) => w.startsWith(prefix)).map((w) => ({ value: w, label: w }));
		},
		handler: async (args, ctx) => {
			const accounts = readAccounts();
			const [cmd, name, base] = (args ?? "").trim().split(/\s+/).filter(Boolean);

			if (cmd === "add") {
				if (!name || !base) return ctx.ui.notify("Usage: /switch add <name> <provider>, e.g. /switch add personal anthropic", "warning");
				if (accounts.some((a) => a.name === name)) return ctx.ui.notify(`${name} already exists`, "warning");
				const account: Account = { name, provider: `${base}-${name}`, base };
				// The first account of a provider is the provider itself
				if (!accounts.some((a) => a.provider === base)) accounts.push({ name: `${base}`, provider: base });
				try {
					await registerCopy(account);
				} catch (err) {
					return ctx.ui.notify(`Couldn't add ${name}: ${err instanceof Error ? err.message : err}`, "error");
				}
				accounts.push(account);
				writeAccounts(accounts);
				// Searches on the new account use the same lighter model as its base
				try {
					const ws = JSON.parse(readFileSync(WEB_SEARCH, "utf8"));
					if (ws.searchModels?.[base] && !ws.searchModels[account.provider]) {
						ws.searchModels[account.provider] = ws.searchModels[base];
						writeFileSync(WEB_SEARCH, `${JSON.stringify(ws, null, 2)}\n`);
					}
				} catch {}
				return ctx.ui.notify(`Added ${name}. Run /login and choose "${ctx.modelRegistry.getProviderDisplayName(account.provider)}", then /switch ${name}.`, "info");
			}

			if (cmd === "remove") {
				const next = accounts.filter((a) => a.name !== name);
				if (next.length === accounts.length) return ctx.ui.notify(`No account named ${name}`, "warning");
				writeAccounts(next);
				return ctx.ui.notify(`Removed ${name}. Its login stays in auth.json until you /logout that provider.`, "info");
			}

			if (accounts.length === 0) {
				return ctx.ui.notify("No accounts yet. Add one: /switch add personal anthropic", "info");
			}

			let target = cmd ? accounts.find((a) => a.name === cmd) : undefined;
			if (cmd && !target) return ctx.ui.notify(`No account named ${cmd}`, "warning");
			if (!target) {
				const rows = accounts.map((a) => {
					const here = ctx.model?.provider === a.provider ? " ← current" : "";
					const signedIn = ctx.modelRegistry.getProviderAuthStatus(a.provider)?.configured ? "" : " (not signed in)";
					return `${a.name} · ${a.provider}${signedIn}${here}`;
				});
				const choice = await ctx.ui.select("Switch account", rows);
				if (!choice) return;
				target = accounts[rows.indexOf(choice)];
			}
			await switchTo(target, ctx);
		},
	});
}
