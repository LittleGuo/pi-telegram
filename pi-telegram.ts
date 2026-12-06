/**
 * pi-telegram —— 用 Telegram 跟正在运行的 pi 会话双向对话。
 *
 * 入站：Telegram 文字 → 投进目标 pi 会话（等同你在键盘上敲，`pi.sendUserMessage()`）。
 * 出站：这一轮结束（agent_settled）后，把该轮的助手文本按 3900 字符分片回推。
 *        在终端里自己敲的那一轮，agent_settled 时也会回推（`/pitg echo off` 可关）。
 *        正文里的常见 markdown（**粗** / `code` / 代码块 / 链接）会转成 Telegram HTML；
 *        转不动的就那一片退回纯文本发。
 * 开关：Telegram 或终端里 `/pitg off` 关掉注入与回推，`/pitg on` 打开；关闭期间仍保持长轮询，
 *        否则手机上就再也开不回来了。
 *
 * 多窗口：机器上同时开多个 pi，只有一个窗口轮询 Telegram（抢 127.0.0.1 上的一个端口），
 * 其余窗口是 standby，靠文件握手接力：
 *   <sid>.alive    每个窗口的在线登记（含 pid，选目标时校验进程还活着）
 *   <sid>.req      poller 写给目标窗口的投递请求，目标窗口读完即删 = 投递成功
 *   <sid>.settled  目标窗口写完这一轮，把助手文本交回给 poller
 * 谁当目标：回复哪条消息就回哪个会话（回推时把 message_id → 会话记在 pi-telegram-pushed.json，
 *          回复已退出窗口的消息会明确报错、不转投给别的窗口），否则最近通讯过的那个；`/pitg use <序号>` 可固定。
 * 退出：每个窗口退出前给 Telegram 发一条通知（最后一个额外说明桥已离线）。
 * poller 窗口关掉后，standby 每 5 秒重试，接任时先丢掉关闭期间积压的旧消息。
 *
 * 配置：~/.pi/agent/notify.json（仓库外）
 *   { "telegram": { "token": "...", "chatId": "...", "proxy": "http://127.0.0.1:7897" } }
 *   终端里 `/pitg setting` 打开设置界面：token / chatId / proxy、桥开关、终端回推。
 *
 * 测试钩子：环境变量 PI_TELEGRAM_API 可替换 API 根地址（默认 https://api.telegram.org），
 * 用来对着本地 mock 服务跑端到端自检。
 */

import { execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HOME = os.homedir();
/** 跟 pi 自己的 agent 目录保持一致：PI_CODING_AGENT_DIR（或 --agent-dir）指哪就用哪。 */
const AGENT_DIR = (() => {
	const fromEnv = process.env.PI_CODING_AGENT_DIR?.trim();
	if (!fromEnv) return path.join(HOME, ".pi", "agent");
	return fromEnv.startsWith("~") ? path.join(HOME, fromEnv.slice(1)) : fromEnv;
})();
const CFG_FILE = path.join(AGENT_DIR, "notify.json");
const STATE_FILE = path.join(AGENT_DIR, "pi-telegram-state.json");
const PUSHED_FILE = path.join(AGENT_DIR, "pi-telegram-pushed.json");
const LOG_FILE = path.join(AGENT_DIR, "pi-telegram.log");
const CTRL_DIR = path.join(os.tmpdir(), "pi-telegram-bridge");
const API_BASE = (process.env.PI_TELEGRAM_API ?? "https://api.telegram.org").replace(/\/+$/, "");

const LONG_POLL_S = 50; // getUpdates 服务器侧等待秒数
const POLL_CURL_S = 60; // curl 上限，比 LONG_POLL_S 多留余量
const CONSUME_TIMEOUT_MS = 45_000; // .req 被目标窗口取走的最长等待
const TURN_TIMEOUT_MS = 900_000; // 等到 agent_settled 的最长等待
const STALE_SECONDS = 600; // 启动时丢弃早于这个时间的积压消息
const MAX_CHUNK = 3900; // Telegram 单条上限 4096，留余量（头部另算）
const STANDBY_RETRY_MS = 5_000; // standby 尝试接任轮询的间隔
const RETRY_MS = 5_000; // 取消息失败后的重试间隔
const CONFLICT_RETRY_MS = 30_000; // 409 = 别的进程在抢同一个 bot，别急着再抢
const PUSHED_KEEP = 50; // 只记最近 50 条回推，够覆盖“回头回复旧消息”的用法

type TgCfg = { token: string; chatId: string; proxy?: string };
type State = { offset: number; echo: boolean; enabled: boolean; pinned: string | null; lastSid: string | null };
type Presence = {
	sid: string;
	pid: number;
	cwd: string;
	sessionFile: string | null;
	name: string | null;
	busy: boolean;
	updatedAt: number;
};
type Request = { id: string; sid: string; text: string; mode: "auto" | "steer" | "followUp"; ts: number };
type Settled = { id: string; text: string; aborted: boolean; error?: string; ts: number };
/** 推过的消息：手机上「回复」某条推送时，靠 message_id 精确定位会话，不靠名字猜。 */
type Pushed = { id: number; sid: string; label: string; at: number };
type TgMessage = {
	message_id?: number;
	date?: number;
	text?: string;
	chat?: { id?: number | string };
	reply_to_message?: { message_id?: number; text?: string };
};
type TgUpdate = { update_id: number; message?: TgMessage; edited_message?: TgMessage };
type ApiResult = { ok: boolean; description?: string; error_code?: number; result?: unknown };

/** 在途的 curl 子进程。退出时先杀掉它，否则要等长轮询那一轮跑完才能退出。 */
let activeChild: ChildProcess | null = null;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const alivePath = (sid: string) => path.join(CTRL_DIR, `${sid}.alive`);
const reqPath = (sid: string) => path.join(CTRL_DIR, `${sid}.req`);
const settledPath = (sid: string) => path.join(CTRL_DIR, `${sid}.settled`);

function errText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function preview(text: string): string {
	return text.replace(/\s+/g, " ").slice(0, 100);
}

function log(message: string): void {
	const line = `[${new Date().toISOString()}] ${message}\n`;
	try {
		if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1_000_000) fs.writeFileSync(LOG_FILE, "");
		fs.appendFileSync(LOG_FILE, line);
	} catch {
		// 日志写不进去没有第二个通道可报，只能放弃这一行，不能让桥跟着挂
	}
}

function readJson<T>(file: string): T | null {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch {
		// 文件不存在 / 内容损坏都按“没有”处理，默认值由调用方给
		return null;
	}
}

function writeJsonAtomic(file: string, value: unknown): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.tmp`;
		fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, "utf8");
		fs.renameSync(tmp, file);
	} catch (error) {
		log(`写入 ${path.basename(file)} 失败：${errText(error)}`);
	}
}

/** notify.json 的 telegram 段；读不到文件返回 null。字段缺失给空串，能不能用由 loadCfg 判断。 */
function readCfg(): TgCfg | null {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
	} catch (error) {
		log(`配置读取失败（${CFG_FILE}）：${errText(error)}`);
		return null;
	}
	const tg = (raw as { telegram?: Record<string, unknown> }).telegram;
	return {
		token: typeof tg?.token === "string" ? tg.token.trim() : "",
		chatId: tg?.chatId === undefined || tg?.chatId === null ? "" : String(tg.chatId).trim(),
		proxy: typeof tg?.proxy === "string" ? tg.proxy.trim() : "",
	};
}

function loadCfg(): TgCfg | null {
	const cfg = readCfg();
	if (!cfg) return null;
	if (!cfg.token || !cfg.chatId) {
		log(`配置不完整（${CFG_FILE}）：需要 telegram.token 与 telegram.chatId`);
		return null;
	}
	return cfg;
}

/** 只改一个字段，其他键原样保留（notify.json 里可能还放着别的扩展的配置）。 */
function saveCfgField(id: "token" | "chatId" | "proxy", value: string): void {
	const raw = readJson<Record<string, unknown>>(CFG_FILE) ?? {};
	const telegram = { ...((raw.telegram as Record<string, unknown> | undefined) ?? {}), [id]: value };
	writeJsonAtomic(CFG_FILE, { ...raw, telegram });
}

function loadState(): State {
	const raw = readJson<Partial<State>>(STATE_FILE);
	return {
		offset: Number(raw?.offset) || 0,
		echo: raw?.echo !== false,
		enabled: raw?.enabled !== false,
		pinned: typeof raw?.pinned === "string" && raw.pinned ? raw.pinned : null,
		lastSid: typeof raw?.lastSid === "string" && raw.lastSid ? raw.lastSid : null,
	};
}

/** 读-合并-写：state 文件被多个窗口共用，整份覆盖会把别人刚写的 lastSid / pinned 冲掉。 */
function patchState(patch: Partial<State>): void {
	writeJsonAtomic(STATE_FILE, { ...loadState(), ...patch });
}

/** curl 认 HTTPS_PROXY / 系统代理（还要显式 -x），Node 的 fetch 不认；所以直接借 curl 发请求。 */
function readPushed(): Pushed[] {
	const list = readJson<Pushed[]>(PUSHED_FILE);
	if (!Array.isArray(list)) return [];
	return list.filter((item) => Number(item?.id) > 0 && typeof item?.sid === "string" && item.sid);
}

function findPushed(messageId: number): Pushed | null {
	return readPushed().find((item) => Number(item.id) === messageId) ?? null;
}

function rememberPushed(messageId: number, who: { sid: string; label: string }): void {
	if (!messageId) return;
	const list = readPushed().filter((item) => Number(item.id) !== messageId);
	list.push({ id: messageId, sid: who.sid, label: who.label, at: Date.now() });
	writeJsonAtomic(PUSHED_FILE, list.slice(-PUSHED_KEEP));
}
function curl(url: string, maxTime: number, proxy: string | undefined, body?: string): Promise<string | null> {
	return new Promise((resolve) => {
		const args = ["-sS", "--max-time", String(maxTime)]; // -S：把 curl 自己的错误也吐出来，便于排障
		if (proxy) args.push("-x", proxy);
		if (body !== undefined) {
			args.push("-X", "POST", "-H", "Content-Type: application/x-www-form-urlencoded", "--data-binary", "@-");
		}
		args.push(url);
		const child = execFile("curl", args, { windowsHide: true, timeout: (maxTime + 10) * 1000 }, (error, stdout, stderr) => {
			activeChild = null;
			if (error && !stdout) {
				log(`curl 调用失败（${maxTime}s 上限）：${errText(error)}${stderr ? ` / ${String(stderr).trim().slice(0, 200)}` : ""}`);
				return resolve(null);
			}
			resolve(stdout || null);
		});
		activeChild = child;
		if (body !== undefined && child.stdin) child.stdin.end(body);
	});
}

async function api(cfg: TgCfg, method: string, params: Record<string, string> = {}, maxSeconds?: number): Promise<ApiResult | null> {
	const body = new URLSearchParams(params).toString();
	const maxTime = maxSeconds ?? (method === "getUpdates" ? POLL_CURL_S : 30);
	const out = await curl(`${API_BASE}/bot${cfg.token}/${method}`, maxTime, cfg.proxy, body);
	if (!out) return null;
	try {
		return JSON.parse(out) as ApiResult;
	} catch {
		log(`api ${method}：响应不是 JSON（${preview(out)}）`);
		return null;
	}
}

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

function escapeHtml(text: string): string {
	return text.replace(/[&<>]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/**
 * 一行正文 → Telegram HTML。只做 Telegram 认识的那几个标签；行内代码先抽出来，
 * 免得里面的 `**` / 链接被当成格式转换。
 */
function inlineHtml(raw: string): string {
	const line = escapeHtml(raw);
	const codes: string[] = [];
	const masked = line.replace(/`([^`\n]+)`/g, (_whole, code: string) => {
		codes.push(code);
		return `\u0000${codes.length - 1}\u0000`;
	});
	const body = masked
		.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
		.replace(/__([^_\n]+)__/g, "<b>$1</b>")
		.replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
		.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
	return body.replace(/\u0000(\d+)\u0000/g, (_whole, index: string) => `<code>${codes[Number(index)]}</code>`);
}

/** 一块代码 → <pre>；给了语言就用 Telegram 的 language-xxx 着色。 */
function fenceHtml(lang: string, lines: string[]): string {
	const code = escapeHtml(lines.join("\n"));
	const language = lang.replace(/[^\w+#.-]/g, "");
	const tag = language ? `<code class="language-${language}">` : "<code>";
	return `<pre>${tag}${code}</code></pre>`;
}

/** 等宽里占两格的字符：CJK + 常见 emoji；组合符和变体选择符不算宽度。 */
/** 常用单字符 emoji（不在上面的区间里、但等宽下也占两格的那些）。 */
const WIDE_EMOJI: ReadonlyArray<readonly [number, number]> = [
	[0x231a, 0x231b],
	[0x23e9, 0x23fa],
	[0x25aa, 0x25ab],
	[0x25b6, 0x25b6],
	[0x25c0, 0x25c0],
	[0x25fb, 0x25fe],
	[0x2614, 0x2615],
	[0x2648, 0x2653],
	[0x267f, 0x267f],
	[0x2693, 0x2693],
	[0x26a1, 0x26a1],
	[0x26aa, 0x26ab],
	[0x26bd, 0x26be],
	[0x26c4, 0x26c5],
	[0x26ce, 0x26ce],
	[0x26d4, 0x26d4],
	[0x26ea, 0x26ea],
	[0x26f2, 0x26f3],
	[0x26f5, 0x26f5],
	[0x26fa, 0x26fa],
	[0x26fd, 0x26fd],
	[0x270a, 0x270b],
	[0x2728, 0x2728],
	[0x274c, 0x274c],
	[0x274e, 0x274e],
	[0x2753, 0x2755],
	[0x2757, 0x2757],
	[0x2795, 0x2797],
	[0x27b0, 0x27b0],
	[0x27bf, 0x27bf],
	[0x2b1b, 0x2b1c],
	[0x2b50, 0x2b50],
	[0x2b55, 0x2b55],
];

function isWide(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2600 && cp <= 0x27bf) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		WIDE_EMOJI.some(([low, high]) => cp >= low && cp <= high)
	);
}

function displayWidth(text: string): number {
	let width = 0;
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) continue; // 零宽连接符 / 变体选择符
		width += isWide(cp) ? 2 : 1;
	}
	return width;
}

/** 表格在 <pre> 里没法放标签，所以先把 markdown 记号抹掉，只留文字。 */
function plainCell(text: string): string {
	return text
		.replace(/`([^`]*)`/g, "$1")
		.replace(/\*\*([^*]*)\*\*/g, "$1")
		.replace(/__([^_]*)__/g, "$1")
		.replace(/~~([^~]*)~~/g, "$1")
		.replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 ($2)")
		.trim();
}

function tableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split("|")
		.map((cell) => plainCell(cell));
}

function isTableRow(line: string | undefined): boolean {
	return typeof line === "string" && /^\s*\|/.test(line) && line.includes("|", line.indexOf("|") + 1);
}

function isTableSeparator(line: string | undefined): boolean {
	if (!isTableRow(line)) return false;
	return tableCells(line ?? "").every((cell) => /^:?-+:?$/.test(cell));
}

/** 一列超过这么宽就会把整行挤到客户端换行，后面的列全歪，所以只按这个宽度对齐，多出来的让它自己溢出去。 */
const MAX_COLUMN = 30;

/** 对齐后的表格塞进 <pre>：手机上是等宽的，列才排得齐。 */
function tableHtml(rows: string[][]): string {
	const columns = Math.max(...rows.map((row) => row.length));
	const widths = Array.from({ length: columns }, (_, column) =>
		Math.min(MAX_COLUMN, Math.max(...rows.map((row) => displayWidth(row[column] ?? "")))),
	);
	const cellWidth = (cell: string) => displayWidth(cell);
	const pad = (row: string[]) =>
		row
			.map((cell, column) => cell + " ".repeat(Math.max(0, (widths[column] ?? 0) - cellWidth(cell))))
			.join("  ")
			.trimEnd();
	// 分隔线只用 ASCII：─ 这类制表符在中文字体里是双宽，会自己换行
	const divider = widths.map((width) => "-".repeat(Math.max(1, width))).join("  ");
	const body = [pad(rows[0] ?? []), divider, ...rows.slice(1).map(pad)].join("\n");
	return `<pre>${escapeHtml(body)}</pre>`;
}

/** 整段 markdown → Telegram HTML（parse_mode=HTML）。认粗体 / 行内代码 / 代码块 / 链接 / 引用 / 标题 / 项目符号 / 表格。 */
export function toTelegramHtml(markdown: string): string {
	const out: string[] = [];
	const lines = markdown.split("\n");
	let fence: { lang: string; lines: string[] } | null = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const open = /^\s*```(\S*)\s*$/.exec(line);
		if (fence) {
			if (open) {
				out.push(fenceHtml(fence.lang, fence.lines));
				fence = null;
			} else {
				fence.lines.push(line);
			}
			continue;
		}
		if (open) {
			fence = { lang: open[1] ?? "", lines: [] };
			continue;
		}
		// 表格：这一行是表头、下一行是 |---| 分隔行，才当表格，否则只是普通文字带竖线
		if (isTableRow(line) && isTableSeparator(lines[index + 1])) {
			const rows: string[][] = [tableCells(line)];
			index++; // 跳过分隔行
			while (isTableRow(lines[index + 1])) {
				index++;
				rows.push(tableCells(lines[index] ?? ""));
			}
			out.push(tableHtml(rows));
			continue;
		}
		if (!line.trim()) {
			out.push("");
			continue;
		}
		const heading = /^#{1,6}\s+(.*)$/.exec(line);
		if (heading) {
			// 标题本来就加粗，里面的 ** 去掉，别套出 <b><b>
			out.push(`<b>${inlineHtml((heading[1] ?? "").replace(/\*\*|__/g, ""))}</b>`);
			continue;
		}
		const quote = /^>\s?(.*)$/.exec(line);
		if (quote) {
			out.push(`<blockquote>${inlineHtml(quote[1] ?? "")}</blockquote>`);
			continue;
		}
		const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
		out.push(bullet ? `${bullet[1] ?? ""}• ${inlineHtml(bullet[2] ?? "")}` : inlineHtml(line));
	}
	// 没闭合的代码块也把它包完，否则后面的正文会被吞进 <pre>
	if (fence) out.push(fenceHtml(fence.lang, fence.lines));
	return out.join("\n");
}

/** 按行切块，代码围栏不跨块：本块自己闭合，下一块重新打开并带上语言。 */
export function splitForTelegram(text: string): string[] {
	const chunks: string[] = [];
	let current = "";
	let fence: string | null = null; // 在代码块里时是语言（可能是空串）
	const flush = () => {
		if (!current) return;
		chunks.push(fence === null ? current : `${current}\n\`\`\``);
		current = "";
	};
	for (const line of text.split("\n")) {
		const open = /^\s*```(\S*)\s*$/.exec(line);
		if (open) fence = fence === null ? (open[1] ?? "") : null;
		if (!current && line.length > MAX_CHUNK) {
			// 一行就超长（没有换行的巨段落）：只能硬切
			for (let start = 0; start < line.length; start += MAX_CHUNK) chunks.push(line.slice(start, start + MAX_CHUNK));
			continue;
		}
		const next = current ? `${current}\n${line}` : line;
		if (next.length > MAX_CHUNK && current) {
			flush();
			current = fence === null ? line : `\`\`\`${fence}\n${line}`;
		} else {
			current = next;
		}
	}
	if (current) chunks.push(current);
	return chunks;
}

/**
 * 回推给 Telegram 的文本统一带头部：会话 name，没有 name 就用 session id 后四位。
 * 头部每片都加：手机侧“回复”第 2 片也能定位到同一个会话。
 * 正文按 markdown → Telegram HTML 发；HTML 被拒（400）就这一片退回纯文本。
 */
async function sendText(
	cfg: TgCfg,
	text: string,
	who?: { sid: string; label: string },
	maxSeconds = 30,
): Promise<boolean> {
	const body = text.trim() || "（本轮没有文本回复）";
	const head = escapeHtml(who ? `[${who.label}] ` : "");
	let ok = true;
	for (const chunk of splitForTelegram(body)) {
		let result = await api(
			cfg,
			"sendMessage",
			{ chat_id: cfg.chatId, text: head + toTelegramHtml(chunk), parse_mode: "HTML", disable_web_page_preview: "true" },
			maxSeconds,
		);
		if (result && !result.ok && result.error_code === 400) {
			log(`HTML 被拒（${result.description ?? "400"}），这一片改发纯文本`);
			result = await api(cfg, "sendMessage", { chat_id: cfg.chatId, text: head + chunk, disable_web_page_preview: "true" }, maxSeconds);
		}
		if (!result?.ok) {
			ok = false;
			log(`sendMessage 失败：${result?.description ?? "没有响应"}`);
		} else if (who) {
			rememberPushed(Number((result.result as { message_id?: number } | undefined)?.message_id) || 0, who);
		}
	}
	return ok;
}

function textOf(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: string; text?: string } => typeof part === "object" && part !== null)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM = 进程在，只是不归我管；其余（ESRCH）才算死了
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readSessions(): Presence[] {
	let names: string[];
	try {
		names = fs.readdirSync(CTRL_DIR);
	} catch {
		// 目录还不存在 = 还没有任何窗口登记过
		return [];
	}
	const sessions: Presence[] = [];
	for (const name of names) {
		if (!name.endsWith(".alive")) continue;
		const file = path.join(CTRL_DIR, name);
		const meta = readJson<Presence>(file);
		if (!meta || typeof meta.sid !== "string" || !meta.sid) continue;
		if (!isPidAlive(Number(meta.pid))) {
			try {
				fs.rmSync(file, { force: true });
			} catch {
				// 删不掉就下次再删，不影响本次选择
			}
			log(`清理残留登记：sid=${meta.sid} pid=${meta.pid} 已不在`);
			continue;
		}
		sessions.push(meta);
	}
	return sessions;
}

function describe(meta: Presence): string {
	const dir = meta.cwd ? path.basename(meta.cwd) : "";
	return `[${labelOf(meta)}] ${meta.sid}${dir ? ` (${dir})` : ""}`;
}

/** 手机侧看到的头部：会话 name，没有 name 就用 session id 后四位。 */
function labelOf(meta: Presence): string {
	const raw = meta.name?.trim() || meta.sid.slice(-4);
	const cleaned = raw.replace(/[\[\]\n]/g, "").slice(0, 64).trim();
	return cleaned || meta.sid.slice(-4);
}

/** 从被“回复”的消息文本里抽出头部。没有头部（比如回复的是回执消息）就返回 null。 */
function headerOf(text: string | undefined): string | null {
	const hit = /^\[([^\]\n]{1,64})\]\s*/.exec((text ?? "").trim());
	return hit ? hit[1].trim() || null : null;
}

/** 头部 → 在线会话。同名时取最近活跃那个，不猜。 */
function resolveHeader(sessions: Presence[], header: string): Presence | null {
	const matches = sessions.filter((session) => labelOf(session) === header);
	if (matches.length === 0) return null;
	if (matches.length === 1) return matches[0];
	log(`头部 [${header}] 命中 ${matches.length} 个在线会话，取最近活跃的`);
	return [...matches].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

function pickTarget(sessions: Presence[], state: State): Presence | null {
	if (sessions.length === 0) return null;
	if (state.pinned) {
		const hit = sessions.find((session) => session.sid === state.pinned);
		if (hit) return hit;
		log(`固定的目标 ${state.pinned} 不在线，回退到最近通讯的会话`);
	}
	if (state.lastSid) {
		const last = sessions.find((session) => session.sid === state.lastSid);
		if (last) return last;
	}
	return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/** 一把锁 = 一个 agent 目录，这样换 agent 目录（比如测试沙箱）不会跟正在跑的窗口抢锁。 */
function lockPortFor(token: string): number {
	const seed = `${token}\u0000${AGENT_DIR}`;
	let hash = 0;
	for (let index = 0; index < seed.length; index++) hash = (hash * 31 + seed.charCodeAt(index)) % 100_000;
	return 45_000 + (hash % 2000);
}

export default function piTelegram(pi: ExtensionAPI): void {
	let ctxRef: ExtensionContext | null = null;
	let sid = "";
	let stopped = false;
	let pollerPromise: Promise<void> | null = null;
	let lock: net.Server | null = null;
	let watcher: fs.FSWatcher | null = null;
	let watchPoll: NodeJS.Timeout | null = null;
	let draining = false;
	let pendingRequestId: string | null = null;
	let turnText: string[] = [];

	function supportsBridge(ctx: ExtensionContext): boolean {
		// print/json 模式是一次性输出，抢轮询只会跟 TUI 打架
		return ctx.mode === "tui" || ctx.mode === "rpc";
	}

	function sessionMeta(ctx: ExtensionContext, busy: boolean): Presence {
		return {
			sid,
			pid: process.pid,
			cwd: ctx.cwd,
			sessionFile: ctx.sessionManager.getSessionFile() ?? null,
			name: ctx.sessionManager.getSessionName?.()?.trim() || null,
			busy,
			updatedAt: Date.now(),
		};
	}

	function writePresence(ctx: ExtensionContext, busy: boolean): void {
		if (!sid) return;
		writeJsonAtomic(alivePath(sid), sessionMeta(ctx, busy));
	}

	function clearPresence(ctx: ExtensionContext): void {
		if (!sid) return;
		try {
			fs.rmSync(alivePath(sid), { force: true });
		} catch (error) {
			log(`删除登记失败：${errText(error)}`);
		}
	}

	function statusText(state: State, sessions: Presence[]): string {
		const rows =
			sessions.length === 0
				? ["（没有在线会话）"]
				: sessions.map((session, index) => {
						const marks = [
							session.busy ? "忙" : "",
							session.sid === state.pinned ? "已固定" : "",
							session.sid === state.lastSid ? "最近通讯" : "",
							session.sid === sid ? "本窗口" : "",
						].filter(Boolean);
						return `${index + 1}. ${describe(session)}${marks.length > 0 ? ` [${marks.join(",")}]` : ""}`;
					});
		const last = sessions.find((session) => session.sid === state.lastSid);
		const pinned = state.pinned ? sessions.find((session) => session.sid === state.pinned) : undefined;
		const routing = pinned ? `固定 [${labelOf(pinned)}]` : last ? `最近通讯 [${labelOf(last)}]` : "最近活跃";
		return [
			`poller=${lock ? "本窗口" : "其他窗口"}`,
			`开关=${state.enabled ? "on" : "off"} echo=${state.echo ? "on" : "off"} 不加回复时的目标=${routing}`,
			"在线会话（手机上的头部）：",
			...rows,
			"提示：在 Telegram 里「回复」某条消息，就发回那个头部对应的会话。",
		].join("\n");
	}

	/**
	 * 最后一个窗口退出前跟手机说一声，免得 Telegram 那边以为 pi 还在。
	 * 多开时只要还有别的窗口在线就不发（桥还在）；SIGKILL / 断电根本没机会跑，所以是尽力而为。
	 */
	/**
	 * 每个窗口退出前都给手机留一句；还有别的窗口在跑时说明还剩几个。
	 * 只发得出去才发：SIGKILL / 断电没机会跑，网络不通最多等 3 秒。
	 */
	async function notifyOffline(meta: Presence): Promise<void> {
		const cfg = loadCfg();
		if (!cfg) return;
		// 自己的登记已经删掉了，剩下的就是还活着的窗口
		const others = readSessions().length;
		const text =
			others === 0
				? "pi 已退出，机器上已经没有 pi 在跑：桥离线，之后发的消息不会再进 pi。"
				: `这个 pi 窗口已退出，还有 ${others} 个窗口在跑；回复这条消息不会再投递。`;
		const ok = await sendText(cfg, text, { sid, label: labelOf(meta) }, 3);
		log(ok ? `窗口退出（还有 ${others} 个），已通知 Telegram` : "窗口退出，通知 Telegram 失败");
	}

	function parseRequest(raw: string): Request | null {
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			return null;
		}
		const obj = value as Partial<Request>;
		if (typeof obj.id !== "string" || typeof obj.sid !== "string" || typeof obj.text !== "string") return null;
		const mode = obj.mode === "steer" || obj.mode === "followUp" ? obj.mode : "auto";
		return { id: obj.id, sid: obj.sid, text: obj.text, mode, ts: Number(obj.ts) || 0 };
	}

	async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		// stopped 也要能打断，否则关窗口会卡到超时（投递最长 45s，等本轮最长 15min）
		while (Date.now() < deadline && !stopped) {
			if (predicate()) return true;
			await sleep(250);
		}
		return predicate();
	}

	async function waitForSettled(targetSid: string, id: string, timeoutMs: number): Promise<Settled | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline && !stopped) {
			const settled = readJson<Settled>(settledPath(targetSid));
			if (settled?.id === id) return settled;
			await sleep(250);
		}
		return null;
	}

	// ---- 本窗口接收投递（每个窗口都跑这一套） ------------------------------

	function stopWatching(): void {
		watcher?.close();
		watcher = null;
		if (watchPoll) clearInterval(watchPoll);
		watchPoll = null;
	}

	async function drain(ctx: ExtensionContext): Promise<void> {
		if (draining || !ctxRef || !sid) return;
		draining = true;
		try {
			for (;;) {
				let raw: string;
				try {
					raw = fs.readFileSync(reqPath(sid), "utf8");
				} catch {
					return; // 没有请求，正常收工
				}
				try {
					fs.rmSync(reqPath(sid), { force: true });
				} catch {
					// 删不掉也继续，反正已经读到了内容
				}
				const request = parseRequest(raw);
				if (!request) {
					log(".req 内容非法，已丢弃");
					continue;
				}
				if (request.sid !== sid) {
					log(`.req 目标 ${request.sid} 与当前 ${sid} 不符，已丢弃`);
					continue;
				}
				pendingRequestId = request.id;
				turnText = [];
				const busy = !ctx.isIdle();
				const deliverAs = busy ? (request.mode === "steer" ? "steer" : "followUp") : undefined;
				try {
					await pi.sendUserMessage(request.text, deliverAs ? { deliverAs } : undefined);
					log(`已注入 sid=${sid} id=${request.id}${deliverAs ? ` (${deliverAs})` : ""}`);
				} catch (error) {
					const message = errText(error);
					const id = request.id;
					pendingRequestId = null;
					log(`注入失败 id=${id}：${message}`);
					writeJsonAtomic(settledPath(sid), {
						id,
						text: "",
						aborted: false,
						error: `sendUserMessage 失败：${message}`,
						ts: Date.now(),
					} satisfies Settled);
				}
			}
		} finally {
			draining = false;
		}
	}

	function startWatching(ctx: ExtensionContext): void {
		stopWatching();
		fs.mkdirSync(CTRL_DIR, { recursive: true });
		try {
			fs.rmSync(reqPath(sid), { force: true });
		} catch {
			// 上一次的残留请求先清掉，避免重启后重放
		}
		try {
			const current = fs.watch(CTRL_DIR, (_event, filename) => {
				if (!filename || String(filename).startsWith(`${sid}.req`)) void drain(ctx);
			});
			current.on("error", (error) => log(`fs.watch 出错，靠 1 秒轮询兜底：${errText(error)}`));
			watcher = current;
		} catch (error) {
			log(`fs.watch 不可用，靠 1 秒轮询兜底：${errText(error)}`);
		}
		watchPoll = setInterval(() => void drain(ctx), 1000);
		watchPoll.unref?.();
	}

	// ---- 轮询 Telegram（全机器只允许一个窗口干这事） ----------------------

	function tryListen(port: number): Promise<net.Server | null> {
		return new Promise((resolve) => {
			const server = net.createServer();
			server.once("error", (error) => {
				if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") log(`端口 ${port} 监听失败：${errText(error)}`);
				resolve(null);
			});
			server.listen(port, "127.0.0.1", () => {
				server.unref(); // 锁不能拖住进程退出
				resolve(server);
			});
		});
	}

	function releaseLock(): void {
		lock?.close();
		lock = null;
	}

	async function drainStale(cfg: TgCfg): Promise<void> {
		let offset = loadState().offset;
		const result = await api(cfg, "getUpdates", {
			timeout: "0",
			limit: "100",
			offset: String(offset),
			allowed_updates: '["message","edited_message"]',
		});
		if (!result?.ok || !Array.isArray(result.result) || result.result.length === 0) return;
		const cutoff = Date.now() / 1000 - STALE_SECONDS;
		const pending = result.result as TgUpdate[];
		const fresh: TgUpdate[] = [];
		for (const update of pending) {
			offset = Number(update.update_id) + 1;
			const date = Number((update.message ?? update.edited_message)?.date) || 0;
			if (date >= cutoff) fresh.push(update);
		}
		patchState({ offset });
		if (pending.length > 0) {
			log(
				`启动清理：积压 ${pending.length} 条，丢弃 ${pending.length - fresh.length} 条早于 ${STALE_SECONDS / 60} 分钟的，处理 ${fresh.length} 条`,
			);
		}
		for (const update of fresh) await handleUpdate(cfg, update);
	}

	async function deliverFromTelegram(cfg: TgCfg, text: string, reply: { header: string | null; messageId: number }): Promise<void> {
		const state = loadState();
		if (!state.enabled) {
			log(`桥已关闭，丢弃消息：${preview(text)}`);
			await sendText(cfg, "桥已关闭，这条没有投递。发 /pitg on 开启。");
			return;
		}
		const sessions = readSessions();
		// “回复某条消息”是明确指定；没回复就固定目标 > 最近通讯过的那一个 > 最近活跃
		let target: Presence | null = null;
		let why = reply.header ? ` 因为回复了 [${reply.header}]` : "";
		// 回复的正好是我们推过的消息：message_id 指向确切会话，名字重了也不会投错；
		// 那个会话已经不在线就明确报错、不投给任何还活着的 pi
		const pushed = reply.messageId ? findPushed(reply.messageId) : null;
		if (pushed) {
			target = sessions.find((session) => session.sid === pushed.sid) ?? null;
			if (!target) {
				log(`回复的消息 ${reply.messageId} 属于已退出的会话 ${pushed.sid} [${pushed.label}]`);
				await sendText(
					cfg,
					`会话 [${pushed.label}] 的 pi 已经关闭（不在线），这条消息没有投递。不点“回复”直接发，会走最近通讯的那个；/pitg 看在线列表。`,
				);
				return;
			}
			why = ` 因为回复了 [${pushed.label}] 的消息`;
		} else if (reply.header) {
			target = resolveHeader(sessions, reply.header);
			if (!target) {
				log(`回复的头部 [${reply.header}] 没有对应在线会话`);
				await sendText(
					cfg,
					`找不到会话 [${reply.header}]：它可能已经关了，或者名字改过了。不点“回复”直接发，会走最近通讯的那个（/pitg 看列表）。`,
				);
				return;
			}
		}
		if (sessions.length === 0) {
			await sendText(cfg, "找不到正在运行的 pi 会话：扩展没加载，或者窗口都关了。");
			return;
		}
		if (!target) target = pickTarget(sessions, state);
		if (!target) {
			await sendText(cfg, "找不到目标会话。");
			return;
		}
		patchState({ lastSid: target.sid });
		const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const request: Request = { id, sid: target.sid, text, mode: target.busy ? "followUp" : "auto", ts: Date.now() };
		writeJsonAtomic(reqPath(target.sid), request);
		log(`投递 sid=${target.sid} [${labelOf(target)}] id=${id} 忙=${target.busy}${why}`);
		await sendText(cfg, target.busy ? "pi 正在忙，这条已排队，当前这轮结束后处理。" : "已投递，等待回复…");

		if (!(await waitUntil(() => !fs.existsSync(reqPath(target.sid)), CONSUME_TIMEOUT_MS))) {
			if (stopped) return;
			try {
				fs.rmSync(reqPath(target.sid), { force: true });
			} catch {
				// 目标窗口已经删了就算了
			}
			log(`投递超时 id=${id}：目标窗口没有取走 .req`);
			await sendText(
				cfg,
				`等了 ${CONSUME_TIMEOUT_MS / 1000} 秒目标窗口没有取走请求：确认那个窗口的 pi 还在跑；刚装好扩展需要 /reload。`,
			);
			return;
		}

		const settled = await waitForSettled(target.sid, id, TURN_TIMEOUT_MS);
		if (stopped) return;
		if (!settled) {
			log(`等待本轮结束超时 id=${id}`);
			await sendText(cfg, `等了 ${Math.round(TURN_TIMEOUT_MS / 60_000)} 分钟没等到这一轮结束，请看电脑屏幕。`);
			return;
		}
		if (settled.error) {
			await sendText(cfg, `注入失败：${settled.error}`);
			return;
		}
		if (!settled.text.trim()) {
			await sendText(cfg, "这一轮结束了，但没有文字回复（可能只跑了工具）。");
			return;
		}
		await sendText(cfg, settled.text, { sid: target.sid, label: labelOf(target) });
	}

	async function handleTelegramCommand(cfg: TgCfg, text: string): Promise<void> {
		const state = loadState();
		const head = text.split(/\s+/)[0] ?? "";
		const rest = text.slice(head.length).trim();
		if (head !== "/pitg") {
			await sendText(cfg, "指令请直接在终端里输入；这里只转发普通文字消息。");
			return;
		}
		const sessions = readSessions();
		if (rest === "on" || rest === "off") {
			const enabled = rest === "on";
			patchState({ enabled });
			log(`桥已${enabled ? "开启" : "关闭"}`);
			await sendText(
				cfg,
				enabled
					? "已开启：Telegram 消息会投进 pi，回复也会推回来。"
					: "已关闭：消息不再投进 pi，也不回推（仍保持轮询，发 /pitg on 可开回来）。",
			);
			return;
		}
		if (rest === "auto") {
			patchState({ pinned: null });
			await sendText(cfg, "目标改为自动：不加回复时，走最近通讯过的会话。");
			return;
		}
		if (/^\d+$/.test(rest)) {
			const target = sessions[Number(rest) - 1];
			if (!target) {
				await sendText(cfg, `没有第 ${rest} 个在线会话。`);
				return;
			}
			patchState({ pinned: target.sid });
			await sendText(cfg, `目标固定为：${describe(target)}`);
			return;
		}
		if (rest === "echo on" || rest === "echo off") {
			const echo = rest === "echo on";
			patchState({ echo });
			await sendText(cfg, `终端输入的轮次回推：${echo ? "开" : "关"}`);
			return;
		}
		await sendText(cfg, statusText(state, sessions));
	}

	async function handleUpdate(cfg: TgCfg, update: TgUpdate): Promise<void> {
		const message = update.message ?? update.edited_message;
		if (!message) return;
		if (String(message.chat?.id ?? "") !== cfg.chatId) {
			log(`忽略其他 chat=${message.chat?.id}`);
			return;
		}
		const text = (message.text ?? "").trim();
		if (!text) {
			await sendText(cfg, "只支持文字消息。");
			return;
		}
		log(`收到（${text.length} 字）：${preview(text)}`);
		if (text.startsWith("/")) {
			await handleTelegramCommand(cfg, text);
			return;
		}
		await deliverFromTelegram(cfg, text, {
			header: headerOf(message.reply_to_message?.text),
			messageId: Number(message.reply_to_message?.message_id) || 0,
		});
	}

	async function pollLoop(cfg: TgCfg): Promise<void> {
		let offset = loadState().offset;
		await drainStale(cfg);
		while (!stopped) {
			const result = await api(cfg, "getUpdates", {
				timeout: String(LONG_POLL_S),
				limit: "10",
				offset: String(offset),
				allowed_updates: '["message","edited_message"]',
			});
			if (stopped) return;
			if (!result) {
				await sleep(RETRY_MS);
				continue;
			}
			if (!result.ok) {
				const conflict = result.error_code === 409;
				log(
					`getUpdates 失败（${result.error_code ?? "?"}）：${result.description ?? "未知"}${
						conflict ? "；另一个进程在抢同一个 bot，暂停 30 秒" : ""
					}`,
				);
				await sleep(conflict ? CONFLICT_RETRY_MS : RETRY_MS);
				continue;
			}
			const updates = Array.isArray(result.result) ? (result.result as TgUpdate[]) : [];
			for (const update of updates) {
				offset = Number(update.update_id) + 1;
				patchState({ offset });
				await handleUpdate(cfg, update);
			}
		}
	}

	async function runPoller(cfg: TgCfg): Promise<void> {
		const port = lockPortFor(cfg.token);
		let standbyReported = false;
		while (!stopped) {
			if (!lock) {
				lock = await tryListen(port);
				if (!lock) {
					// 只在第一次记一笔，否则每 5 秒一条日志会淹掉真正有用的行
					if (!standbyReported) {
						log(`端口 ${port} 已被别的窗口占着，本窗口 standby（poller 退出后会自动接任）`);
						standbyReported = true;
					}
					await sleep(STANDBY_RETRY_MS);
					continue;
				}
				standbyReported = false;
				log(`本窗口成为 poller（127.0.0.1:${port} sid=${sid}）`);
			}
			try {
				await pollLoop(cfg);
			} catch (error) {
				// 循环自己崩了也在这儿自愈，不要外部看门狗
				log(`轮询循环异常：${errText(error)}，${RETRY_MS / 1000} 秒后重启`);
				await sleep(RETRY_MS);
			}
		}
	}

	// ---- pi 事件 -----------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		if (!supportsBridge(ctx)) {
			log(`跳过 ${ctx.mode} 模式会话：桥只服务 tui/rpc`);
			return;
		}
		const id = ctx.sessionManager.getSessionId();
		if (!id) {
			log("会话没有 id，桥不启动");
			return;
		}
		sid = id;
		const cfg = loadCfg();
		if (!cfg) {
			if (ctx.hasUI) ctx.ui.notify(`pi-telegram：${CFG_FILE} 缺少 telegram.token / telegram.chatId，已禁用`, "warning");
			return;
		}
		stopped = false;
		startWatching(ctx);
		writePresence(ctx, !ctx.isIdle());
		if (!pollerPromise) {
			pollerPromise = runPoller(cfg).catch((error) => {
				log(`poller 退出：${errText(error)}`);
				pollerPromise = null;
			});
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		ctxRef = ctx;
		writePresence(ctx, true);
	});

	pi.on("agent_end", async (event, _ctx) => {
		for (const message of event.messages ?? []) {
			if ((message as { role?: string }).role !== "assistant") continue;
			const text = textOf(message).trim();
			if (text) turnText.push(text);
		}
	});

	pi.on("agent_settled", async (event, ctx) => {
		ctxRef = ctx;
		const text = turnText.join("\n\n").trim();
		const id = pendingRequestId;
		pendingRequestId = null;
		turnText = [];
		writePresence(ctx, false);
		if (id) {
			writeJsonAtomic(settledPath(sid), {
				id,
				text,
				aborted: event.aborted === true,
				ts: Date.now(),
			} satisfies Settled);
			log(`本轮结束 id=${id} ${text.length} 字${event.aborted ? "（被中断）" : ""}`);
			return;
		}
		const state = loadState();
		if (!state.enabled || !state.echo || !text) return;
		const cfg = loadCfg();
		if (!cfg) return;
		// 终端里自己敲的那一轮：直接回推，不经过 poller；这个窗口就是“最近通讯”的
		patchState({ lastSid: sid });
		await sendText(cfg, text, { sid, label: labelOf(sessionMeta(ctx, false)) });
	});

	pi.on("session_shutdown", async (event, ctx) => {
		// 先把长轮询掐掉：在途的 getUpdates 最长会挂 50 秒，留着它退出就得等
		stopped = true;
		stopWatching();
		activeChild?.kill();
		activeChild = null;
		releaseLock();
		// reload/new/resume/fork 只是换会话，桥还在；只有 quit 是真的这个窗口没了
		if (event.reason === "quit" && sid) {
			const meta = sessionMeta(ctx, false);
			clearPresence(ctx);
			await notifyOffline(meta);
		} else if (event.reason !== "reload") {
			clearPresence(ctx);
		}
		await pollerPromise?.catch(() => undefined);
		pollerPromise = null;
	});

	pi.registerCommand("pitg", {
		description: "pi-telegram 状态 / 设置：/pitg | /pitg setting",
		handler: async (args, ctx) => {
			if (args.trim() === "setting" || args.trim() === "settings") {
				const state = loadState();
				const cfg = readCfg() ?? { token: "", chatId: "", proxy: "" };
				const { openSettings } = await import("./settings.ts");
				await openSettings(
					ctx,
					CFG_FILE,
					{ token: cfg.token, chatId: cfg.chatId, proxy: cfg.proxy ?? "", enabled: state.enabled, echo: state.echo },
					(patch) => {
						if (patch.id === "enabled") patchState({ enabled: patch.value });
						else if (patch.id === "echo") patchState({ echo: patch.value });
						else saveCfgField(patch.id, patch.value);
					},
				);
				return;
			}
			const state = loadState();
			const lines = [statusText(state, readSessions()), `日志：${LOG_FILE}`, "设置：/pitg setting"];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
