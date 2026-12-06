/**
 * /pitg setting —— 设置界面。
 *
 * 模型（行 / 掩码 / 取值）是纯数据，测试可以直接跑；TUI 那半边懒加载 pi-tui，
 * 免得 print/json 模式也把它拖进来。
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface SettingsValues {
	token: string;
	chatId: string;
	proxy: string;
	enabled: boolean;
	echo: boolean;
}

export type SettingId = "token" | "chatId" | "proxy" | "enabled" | "echo";

/** 界面上改的一项；token/chatId/proxy 是写进 notify.json 的字符串，enabled/echo 是 state 里的开关。 */
export type SettingsPatch = { id: "token" | "chatId" | "proxy"; value: string } | { id: "enabled" | "echo"; value: boolean };

const UNSET = "（未设置）";
const NO_PROXY = "（不用代理）";

export interface SettingsRow {
	id: SettingId;
	label: string;
	description: string;
	value: string;
	/** 有这组值就是 Enter 轮换，没有就是 Enter 打开输入框。 */
	values?: string[];
}

/** token 只露头尾：屏幕共享或录屏时不该整条凭据摆在脸上。 */
export function maskToken(token: string): string {
	if (!token) return UNSET;
	if (token.length <= 12) return `${token.slice(0, 2)}••••`;
	return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function rows(values: SettingsValues): SettingsRow[] {
	return [
		{
			id: "token",
			label: "Bot Token",
			description: "BotFather 给的 token；改完 /reload 生效",
			value: maskToken(values.token),
		},
		{
			id: "chatId",
			label: "Chat ID",
			description: "允许跟 bot 对话的 chat id；改完 /reload 生效",
			value: values.chatId || UNSET,
		},
		{
			id: "proxy",
			label: "代理",
			description: "例如 http://127.0.0.1:7897；留空 = 直连；改完 /reload 生效",
			value: values.proxy || NO_PROXY,
		},
		{
			id: "enabled",
			label: "桥开关",
			description: "关闭后不投递、不回推，但仍保持轮询（跟 /pitg off 是同一个开关）",
			value: values.enabled ? "开" : "关",
			values: ["开", "关"],
		},
		{
			id: "echo",
			label: "终端回推",
			description: "终端里自己敲的轮次也推到 Telegram",
			value: values.echo ? "开" : "关",
			values: ["开", "关"],
		},
	];
}

/** 输入框提交后真正要写进去的值；undefined = 这次不改。 */
export function acceptText(id: SettingId, text: string): string | undefined {
	const value = text.trim();
	if (value) return value;
	// 只有代理允许留空（= 去掉代理）；token / chatId 留空就是不修改
	return id === "proxy" ? "" : undefined;
}

/** 改完一项后的完整值，用来重画（token 要重新掩码）。 */
export function apply(values: SettingsValues, patch: SettingsPatch): SettingsValues {
	switch (patch.id) {
		case "enabled":
			return { ...values, enabled: patch.value };
		case "echo":
			return { ...values, echo: patch.value };
		default:
			return { ...values, [patch.id]: patch.value };
	}
}

export async function openSettings(
	ctx: ExtensionContext,
	cfgFile: string,
	values: SettingsValues,
	onChange: (patch: SettingsPatch) => void,
): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("/pitg setting 需要交互式 TUI");
	const { Box, Input, SettingsList, Text } = await import("@earendil-works/pi-tui");

	await ctx.ui.custom<void>(
		(_tui, theme, _keybindings, done) => {
			let current = { ...values };
			const items = rows(current).map((row) =>
				row.values
					? { id: row.id, label: row.label, description: row.description, currentValue: row.value, values: row.values }
					: {
							id: row.id,
							label: row.label,
							description: row.description,
							currentValue: row.value,
							submenu: (_current: string, finish: (value?: string) => void) => {
								const input = new Input({
									prompt: ` ${row.label}：`,
									placeholder: row.id === "proxy" ? "留空 = 不用代理" : "留空 = 不修改",
								});
								input.onSubmit = (text) => {
									const next = acceptText(row.id, text);
									return next === undefined ? finish() : finish(next);
								};
								input.onEscape = () => finish();
								return input;
							},
						},
			);

			const list = new SettingsList(
				items,
				items.length,
				{
					label: (text, selected) => (selected ? theme.fg("accent", text) : text),
					value: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("dim", text),
					cursor: theme.fg("accent", "→ "),
					hint: (text) => theme.fg("dim", text),
				},
				(id, newValue) => {
					const patch: SettingsPatch =
						id === "enabled" || id === "echo"
							? { id, value: newValue === "开" }
							: { id: id as "token" | "chatId" | "proxy", value: newValue };
					current = apply(current, patch);
					// SettingsList 会把输入框原文写进 currentValue，token 得换回掩码
					const fresh = rows(current);
					for (const row of fresh) list.updateValue(row.id, row.value);
					onChange(patch);
				},
				() => done(),
			);

			// 跟 /pivim setting 同一套观感：整块 customMessageBg 底色 + accent 标题，默认配色在深色终端上看不清
			const box = new Box(1, 1, (line) => theme.bg("customMessageBg", line));
			box.addChild(new Text(theme.bold(theme.fg("accent", "pi-telegram 设置")), 1, 0));
			box.addChild(new Text(theme.fg("dim", "↑/↓ 移动 · Enter/空格 修改 · Esc 关闭"), 1, 0));
			box.addChild({ render: (width: number) => list.render(width), invalidate: () => list.invalidate() });
			box.addChild(new Text(theme.fg("dim", `配置文件：${cfgFile}`), 1, 0));
			box.addChild(
				new Text(theme.fg("dim", "token / Chat ID / 代理 改完 /reload 生效；桥开关和终端回推立刻生效。"), 1, 0),
			);

			return {
				capturesViewportInput: true,
				render: (width: number) => box.render(width),
				invalidate(): void {
					box.invalidate();
				},
				handleInput(data: string): void {
					list.handleInput(data);
				},
			};
		},
		{ overlay: true },
	);
}
