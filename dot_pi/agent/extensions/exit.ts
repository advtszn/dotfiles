/**
 * exit: /exit as an alias for pi's built-in /quit.
 *
 * Built-in commands are listed before extension commands, and "/ex" matches
 * /export and /exit equally well, so /export would come first. The autocomplete
 * wrapper below moves /exit directly above /export; everything else is pi's own.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.registerCommand("exit", {
		description: "Quit pi (same as /quit)",
		handler: async (_args, ctx) => {
			ctx.shutdown();
		},
	});

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: current.triggerCharacters,
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const result = await current.getSuggestions(lines, cursorLine, cursorCol, options);
				if (!result || !result.prefix.startsWith("/")) return result;
				const items = [...result.items];
				const exit = items.findIndex((i) => i.value === "exit");
				const exportIdx = items.findIndex((i) => i.value === "export");
				if (exit > exportIdx && exportIdx !== -1) {
					const [item] = items.splice(exit, 1);
					items.splice(exportIdx, 0, item);
				}
				return { ...result, items };
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));
	});
}
