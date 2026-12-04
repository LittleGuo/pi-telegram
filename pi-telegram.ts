/**
 * pi-telegram —— 用 Telegram 跟正在运行的 pi 会话双向对话。
 *
 * 入站：Telegram 文字 → 投进目标 pi 会话（等同你在键盘上敲，`pi.sendUserMessage()`）。
 * 出站：这一轮结束（agent_settled）后，把该轮的助手文本按 3900 字符分片回推。
 *        在终端里自己敲的那一轮，agent_settled 时也会回推（`/pitg echo off` 可关）。
 * 开关：Telegram 或终端里 `/pitg off` 关掉注入与回推，`/pitg on` 打开；关闭期间仍保持长轮询，
 *        否则手机上就再也开不回来了。
 *
 * 多窗口：机器上同时开多个 pi，只有一个窗口轮询 Telegram（抢 127.0.0.1 上的一个端口），
 * 其余窗口是 standby，靠文件握手接力：
 *   <sid>.alive    每个窗口的在线登记（含 pid，选目标时校验进程还活着）
 *   <sid>.req      poller 写给目标窗口的投递请求，目标窗口读完即删 = 投递成功
 *   <sid>.settled  目标窗口写完这一轮，把助手文本交回给 poller
 * 谁当目标：回复哪条消息就回哪个会话，否则最近通讯过的那个；`/pitg use <序号>` 可固定。
 * poller 窗口关掉后，standby 每 5 秒重试，接任时先丢掉关闭期间积压的旧消息。
 *
 * 配置：~/.pi/agent/notify.json（仓库外）
 *   { "telegram": { "token": "...", "chatId": "...", "proxy": "http://127.0.0.1:7897" } }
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

function loadCfg(): TgCfg | null {
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(CFG_FILE, "utf8"));
	} catch (error) {
		log(`配置读取失败（${CFG_FILE}）：${errText(error)}`);
		return null;
	}
	const tg = (raw as { telegram?: Record<string, unknown> }).telegram;
	const token = typeof tg?.token === "string" ? tg.token.trim() : "";
	const chatId = tg?.chatId === undefined || tg?.chatId === null ? "" : String(tg.chatId).trim();
	if (!token || !chatId) {
		log(`配置不完整（${CFG_FILE}）：需要 telegram.token 与 telegram.chatId`);
		return null;
	}
	const proxy = typeof tg?.proxy === "string" ? tg.proxy.trim() : "";
	return { token, chatId, proxy: proxy || undefined };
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

async function api(cfg: TgCfg, method: string, params: Record<string, string> = {}): Promise<ApiResult | null> {
	const body = new URLSearchParams(params).toString();
	const maxTime = method === "getUpdates" ? POLL_CURL_S : 30;
	const out = await curl(`${API_BASE}/bot${cfg.token}/${method}`, maxTime, cfg.proxy, body);
	if (!out) return null;
	try {
		return JSON.parse(out) as ApiResult;
	} catch {
		log(`api ${method}：响应不是 JSON（${preview(out)}）`);
		return null;
	}
}

/**
 * 回推给 Telegram 的文本统一带头部：会话 name，没有 name 就用 session id 后四位。
 * 头部每片都加：手机侧“回复”第 2 片也要能定位到同一个会话。
 */
async function sendText(cfg: TgCfg, text: string, label?: string): Promise<void> {
	const body = text.trim() || "（本轮没有文本回复）";
	const head = label ? `[${label}] ` : "";
	for (let start = 0; start < body.length; start += MAX_CHUNK) {
		const chunk = body.slice(start, start + MAX_CHUNK);
		const result = await api(cfg, "sendMessage", {
			chat_id: cfg.chatId,
			text: head + chunk,
			disable_web_page_preview: "true",
		});
		if (!result?.ok) log(`sendMessage 失败：${result?.description ?? "没有响应"}`);
	}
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

	async function deliverFromTelegram(cfg: TgCfg, text: string, replyHeader: string | null): Promise<void> {
		const state = loadState();
		if (!state.enabled) {
			log(`桥已关闭，丢弃消息：${preview(text)}`);
			await sendText(cfg, "桥已关闭，这条没有投递。发 /pitg on 开启。");
			return;
		}
		const sessions = readSessions();
		if (sessions.length === 0) {
			await sendText(cfg, "找不到正在运行的 pi 会话：扩展没加载，或者窗口都关了。");
			return;
		}
		// “回复某条消息”是明确指定；没回复就固定目标 > 最近通讯过的那一个 > 最近活跃
		let target: Presence | null;
		if (replyHeader) {
			target = resolveHeader(sessions, replyHeader);
			if (!target) {
				log(`回复的头部 [${replyHeader}] 没有对应在线会话`);
				await sendText(
					cfg,
					`找不到会话 [${replyHeader}]：它可能已经关了，或者名字改过了。不点“回复”直接发，会走最近通讯的那个（/pitg 看列表）。`,
				);
				return;
			}
		} else {
			target = pickTarget(sessions, state);
		}
		if (!target) {
			await sendText(cfg, "找不到目标会话。");
			return;
		}
		patchState({ lastSid: target.sid });
		const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const request: Request = { id, sid: target.sid, text, mode: target.busy ? "followUp" : "auto", ts: Date.now() };
		writeJsonAtomic(reqPath(target.sid), request);
		log(`投递 sid=${target.sid} [${labelOf(target)}] id=${id} 忙=${target.busy}${replyHeader ? ` 因为回复了 [${replyHeader}]` : ""}`);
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
		await sendText(cfg, settled.text, labelOf(target));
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
		await deliverFromTelegram(cfg, text, headerOf(message.reply_to_message?.text));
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
		await sendText(cfg, text, labelOf(sessionMeta(ctx, false)));
	});

	pi.on("session_shutdown", async (event, ctx) => {
		stopped = true;
		stopWatching();
		activeChild?.kill();
		activeChild = null;
		releaseLock();
		if (event.reason !== "reload") clearPresence(ctx);
		await pollerPromise?.catch(() => undefined);
		pollerPromise = null;
	});

	pi.registerCommand("pitg", {
		description: "pi-telegram 状态：/pitg",
		handler: async (_args, ctx) => {
			const state = loadState();
			const lines = [statusText(state, readSessions()), `日志：${LOG_FILE}`];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
