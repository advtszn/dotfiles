/**
 * tool-ui: rounded borders around tool calls + quiet bash output.
 *
 * - read / bash / edit / write are drawn inside a rounded border (theme `border`),
 *   keeping pi's own content and state backgrounds (toolPendingBg / toolSuccessBg /
 *   toolErrorBg) inside the frame.
 * - bash output is hidden when collapsed: one summary line instead, e.g.
 *     ✓ 12 lines · 0.4s  ctrl+o to expand
 *     ✗ exit 1 · 3 lines · 1.2s  ctrl+o to expand
 *   ctrl+o shows pi's built-in bash view.
 *
 * Execution, prompts and the content of each row are pi's own built-ins; this only
 * changes framing (renderShell "self") and bash's collapsed result.
 *
 * How the frame works: in a self-rendered shell pi stacks the call and result
 * components separately, so the call slot returns one Frame that draws both (the
 * result is handed over through context.state) and the result slot renders nothing.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type Phase = "pending" | "success" | "error";
type FrameState = {
	call?: any;
	result?: any;
	phase: Phase;
	theme?: any;
	pad: number;
	frame?: Frame;
};

const EMPTY = new Container();

class Frame {
	constructor(
		private f: FrameState,
		private ownShell: boolean, // the built-in already paints its own background (edit)
	) {}

	invalidate() {
		this.f.call?.invalidate?.();
		this.f.result?.invalidate?.();
	}

	render(width: number): string[] {
		const { theme, call, result, phase, pad } = this.f;
		if (!theme || width < 6) return [];
		const inner = width - 2;
		const children = [call, result].filter(Boolean);
		let lines: string[] = [];

		if (this.ownShell) {
			for (const c of children) {
				if (c instanceof Box && (c as any).paddingY !== 0) {
					(c as any).paddingY = 0; // the border already gives vertical breathing room
					c.invalidate();
				}
				lines.push(...c.render(inner));
			}
		} else {
			const role = phase === "pending" ? "toolPendingBg" : phase === "error" ? "toolErrorBg" : "toolSuccessBg";
			const box = new Box(pad, 0, (t: string) => theme.bg(role, t));
			for (const c of children) box.addChild(c);
			lines = [...box.render(inner)];
		}
		if (lines.length === 0) return [];

		const b = (s: string) => theme.fg("border", s);
		const fit = (l: string) => {
			const w = visibleWidth(l);
			return w > inner ? truncateToWidth(l, inner) : l + " ".repeat(inner - w);
		};
		return [
			b(`╭${"─".repeat(inner)}╮`),
			...lines.map((l) => b("│") + fit(l) + b("│")),
			b(`╰${"─".repeat(inner)}╯`),
		];
	}
}

function framed(def: any) {
	const ownShell = def.renderShell === "self";
	const renderCall = def.renderCall;
	const renderResult = def.renderResult;
	const state = (ctx: any): FrameState => (ctx.state.__frame ??= { phase: "pending", pad: 1 });

	return {
		...def,
		renderShell: "self",
		renderCall(args: any, theme: any, ctx: any) {
			const f = state(ctx);
			f.theme = theme;
			f.pad = ctx.outputPad ?? 1;
			f.call = renderCall
				? renderCall(args, theme, { ...ctx, lastComponent: f.call })
				: new Text(theme.fg("toolTitle", theme.bold(def.name)), 0, 0);
			return (f.frame ??= new Frame(f, ownShell));
		},
		renderResult(result: any, options: any, theme: any, ctx: any) {
			const f = state(ctx);
			f.theme = theme;
			f.phase = options.isPartial ? "pending" : ctx.isError ? "error" : "success";
			f.result = renderResult?.(result, options, theme, { ...ctx, lastComponent: f.result });
			return EMPTY;
		},
	};
}

function quietBash(def: any) {
	const builtin = def.renderResult;
	return {
		...def,
		renderResult(result: any, options: any, theme: any, context: any) {
			if (options.expanded) return builtin(result, options, theme, context);
			if (options.isPartial) return new Text(theme.fg("dim", "running…"), 0, 0);

			const first = result.content[0];
			const output: string = first?.type === "text" ? first.text : "";
			const exit = output.match(/Command exited with code (\d+)/)?.[1];
			const failed = context.isError || exit !== undefined;
			const lines = output.split("\n").filter((l) => l.trim() && !l.startsWith("Command exited with code")).length;

			const parts: string[] = [];
			if (exit) parts.push(`exit ${exit}`);
			parts.push(lines === 0 ? "no output" : `${lines} line${lines === 1 ? "" : "s"}`);
			if (context.durationMs !== undefined) parts.push(`${(context.durationMs / 1000).toFixed(1)}s`);

			let text = failed ? theme.fg("error", "✗ ") : theme.fg("success", "✓ ");
			text += theme.fg(failed ? "error" : "muted", parts.join(" · "));
			if (lines > 0) text += `  ${theme.fg("dim", context.keyHint("app.tools.expand", "to expand"))}`;
			return new Text(text, 0, 0);
		},
	};
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	pi.registerTool(framed(createReadToolDefinition(cwd)));
	pi.registerTool(framed(quietBash(createBashToolDefinition(cwd))));
	pi.registerTool(framed(createEditToolDefinition(cwd)));
	pi.registerTool(framed(createWriteToolDefinition(cwd)));
}
