/**
 * footer: folder + git branch on the left, model and effort level on the right
 * (in pi's built-in format). Plus /usage, which shows Claude plan limits in the chat.
 *
 *   ~/Desktop/personal/rice:main                          claude-opus-5-5 • high
 *
 * /usage reads Anthropic's OAuth usage endpoint (the one Claude Code's /usage
 * reads) with pi's own Anthropic login and adds a card to the chat. The card is a
 * custom entry, so it is never sent to the model.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Shorten from the left so the end of the path (the folder you're in) stays visible. */
function fitPath(path: string, max: number): string {
	if (path.length <= max) return path;
	if (max <= 1) return "…";
	return `…${path.slice(path.length - (max - 1))}`;
}

// ---------- /usage ----------

/** First Anthropic account in accounts.json (accounts.ts), for sessions on another provider. */
function firstAnthropicAccount(): string {
	try {
		const a = JSON.parse(readFileSync(join(getAgentDir(), "accounts.json"), "utf8")).accounts?.find((x: any) => x?.provider === "anthropic");
		if (a) return `${a.provider}-${a.name}`;
	} catch {}
	return "anthropic";
}


type Window = { utilization: number; resets_at: string | null } | null;
type UsageCard = { fetchedAt: string; five_hour: Window; seven_day: Window } | { error: string };

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

async function fetchUsage(ctx: any): Promise<UsageCard> {
	try {
		// The Anthropic account this session is on (accounts.ts adds anthropic-<name> copies)
		const provider = ctx.model?.api === "anthropic-messages" ? ctx.model.provider : firstAnthropicAccount();
		const auth = await ctx.modelRegistry.getProviderAuth(provider);
		const token = auth?.auth?.apiKey;
		if (!token || !/oauth/i.test(auth?.source ?? "")) {
			return { error: "Not logged in to Anthropic with a Claude plan. Run /login and pick this account." };
		}
		const res = await fetch(USAGE_URL, {
			headers: {
				Authorization: `Bearer ${token}`,
				"anthropic-beta": "oauth-2025-04-20",
				"Content-Type": "application/json",
			},
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) return { error: `Anthropic returned ${res.status} ${res.statusText}. Try again in a minute.` };
		const json = (await res.json()) as { five_hour: Window; seven_day: Window };
		return { fetchedAt: new Date().toISOString(), five_hour: json.five_hour, seven_day: json.seven_day };
	} catch (err) {
		return { error: `Couldn't reach Anthropic (${err instanceof Error ? err.message : String(err)}).` };
	}
}

function resetText(iso: string | null): string {
	if (!iso) return "";
	const at = new Date(iso);
	const mins = Math.max(0, Math.round((at.getTime() - Date.now()) / 60_000));
	const d = Math.floor(mins / 1440);
	const h = Math.floor((mins % 1440) / 60);
	const m = mins % 60;
	const span = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
	const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	const day = d > 0 || at.getDate() !== new Date().getDate() ? `${at.toLocaleDateString([], { weekday: "short" })} ` : "";
	return `resets in ${span} (${day}${time})`;
}

function usageLines(card: UsageCard, theme: any, width: number): string[] {
	if ("error" in card) return [theme.fg("error", card.error)];
	const narrow = width < 64; // reset times go on their own line
	const barWidth = narrow ? Math.max(6, Math.min(20, width - 22)) : Math.max(10, Math.min(30, width - 58));
	const row = (label: string, w: Window): string[] => {
		if (!w) return [theme.fg("dim", `${label.padEnd(8)}no data`)];
		const used = Math.min(100, Math.max(0, w.utilization));
		const role = used >= 90 ? "error" : used >= 75 ? "warning" : "accent";
		const filled = Math.round((used / 100) * barWidth);
		const bar = theme.fg(role, "█".repeat(filled)) + theme.fg("borderMuted", "░".repeat(barWidth - filled));
		const pct = theme.fg(role, `${Math.round(used)}%`.padStart(4));
		const main = `${theme.fg("text", label.padEnd(8))}${bar} ${pct} used`;
		const reset = theme.fg("dim", resetText(w.resets_at));
		return narrow ? [main, `${" ".repeat(8)}${reset}`] : [`${main}  ${reset}`];
	};
	return [
		theme.fg("toolTitle", theme.bold("Claude plan usage")),
		"",
		...row("5-hour", card.five_hour),
		...row("Weekly", card.seven_day),
	];
}

// ---------- extension ----------

export default function (pi: ExtensionAPI) {
	let thinking: string | undefined;

	pi.registerEntryRenderer("plan-usage", (entry, _opts, theme) => ({
		invalidate() {},
		render(width: number): string[] {
			const inner = width - 2;
			const pad = (l: string) => {
				const body = ` ${l}`;
				const w = visibleWidth(body);
				return w > inner ? truncateToWidth(body, inner) : body + " ".repeat(inner - w);
			};
			const b = (s: string) => theme.fg("border", s);
			return [
				"",
				b(`╭${"─".repeat(inner)}╮`),
				...usageLines(entry.data as UsageCard, theme, inner).map((l) => b("│") + pad(l) + b("│")),
				b(`╰${"─".repeat(inner)}╯`),
			];
		},
	}));

	pi.registerCommand("usage", {
		description: "Show how much of your Claude plan's 5-hour and weekly limits you've used",
		handler: async (_args, ctx) => {
			pi.appendEntry("plan-usage", await fetchUsage(ctx));
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		thinking = ctx.thinkingLevel;

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubBranch = footerData.onBranchChange(() => tui.requestRender());
			const rerender = () => tui.requestRender();
			pi.on("model_select", rerender);
			pi.on("thinking_level_select", async (event: any) => {
				thinking = event.level;
				rerender();
			});

			return {
				dispose: unsubBranch,
				invalidate() {},
				render(width: number): string[] {
					const cwd = ctx.cwd ?? process.cwd();
					const home = homedir();
					const path = cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
					const branch = footerData.getGitBranch();
					const statuses = [...footerData.getExtensionStatuses().values()].filter(Boolean);

					// Same format as pi's built-in footer: "(provider) model-id • level", dimmed.
					let right = "";
					const model = ctx.model;
					if (model) {
						right = model.id;
						if (model.reasoning) {
							const level = thinking ?? ctx.thinkingLevel ?? "off";
							right += level === "off" ? " • thinking off" : ` • ${level}`;
						}
						if (footerData.getAvailableProviderCount() > 1) right = `(${model.provider}) ${right}`;
						right = theme.fg("dim", right);
					}

					const tail =
						(branch ? theme.fg("dim", ":") + theme.fg("accent", branch) : "") +
						(statuses.length ? theme.fg("dim", `   ${statuses.join("  ")}`) : "");
					const room = width - visibleWidth(right) - visibleWidth(tail) - 2 /* gap */;
					const left = theme.fg("text", fitPath(path, Math.max(8, room))) + tail;

					const gap = width - visibleWidth(left) - visibleWidth(right);
					if (!right || gap < 2) return [truncateToWidth(left, width)];
					return [left + " ".repeat(gap) + right];
				},
			};
		});
	});
}
