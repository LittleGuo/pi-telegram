/**
 * 测试公用件：给每个测试一个隔离的 agent 目录 + 临时目录，起一个假 Telegram，
 * 起 pi 子进程（只加载本仓库的扩展，走假 API，不碰真 Telegram）。
 *
 * 真实 ~/.pi/agent 只被读取：复制 notify.json / auth.json / models.json / settings.json
 * 到沙箱，其余（日志、state、presence、session）全落在沙箱里。
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO = path.resolve(__dirname, "..");
const EXT = path.join(REPO, "pi-telegram.ts");
const REAL_AGENT_DIR = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");

function resolveCli() {
	if (process.env.PI_CLI_JS) return process.env.PI_CLI_JS;
	const installRoot = path.join(REAL_AGENT_DIR, "install");
	const version = fs.readFileSync(path.join(installRoot, "current-version"), "utf8").trim();
	return path.join(installRoot, "releases", version, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
}

const CLI = resolveCli();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSandbox(name) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-telegram-${name}-`));
	const agentDir = path.join(root, "agent");
	const tmpDir = path.join(root, "tmp");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(tmpDir, { recursive: true });
	for (const file of ["notify.json", "auth.json", "models.json", "settings.json"]) {
		const from = path.join(REAL_AGENT_DIR, file);
		if (fs.existsSync(from)) fs.copyFileSync(from, path.join(agentDir, file));
	}
	if (!fs.existsSync(path.join(agentDir, "notify.json"))) {
		throw new Error(`缺少 ${path.join(REAL_AGENT_DIR, "notify.json")}：先按 README 配好 token / chatId`);
	}
	const notify = JSON.parse(fs.readFileSync(path.join(agentDir, "notify.json"), "utf8"));
	if (!notify?.telegram?.token || !notify?.telegram?.chatId) {
		throw new Error(`${path.join(agentDir, "notify.json")} 需要 telegram.token 与 telegram.chatId`);
	}
	const sandbox = {
		root,
		agentDir,
		tmpDir,
		queueFile: path.join(root, "queue.json"),
		sentFile: path.join(root, "sent.txt"),
		ctrlDir: path.join(tmpDir, "pi-telegram-bridge"),
		logFile: path.join(agentDir, "pi-telegram.log"),
		chatId: String(notify.telegram.chatId),
	};
	fs.writeFileSync(sandbox.queueFile, "[]");
	fs.writeFileSync(sandbox.sentFile, "");
	return sandbox;
}

function envFor(sandbox, extra = {}) {
	return { ...process.env, PI_CODING_AGENT_DIR: sandbox.agentDir, TEMP: sandbox.tmpDir, TMP: sandbox.tmpDir, ...extra };
}

function startMock(sandbox) {
	const child = spawn(process.execPath, [path.join(__dirname, "mock-telegram.cjs")], {
		env: envFor(sandbox, { MOCK_QUEUE: sandbox.queueFile, MOCK_SENT: sandbox.sentFile }),
		stdio: ["ignore", "pipe", "inherit"],
	});
	return new Promise((resolve, reject) => {
		let buffer = "";
		child.stdout.on("data", (chunk) => {
			buffer += chunk;
			const hit = /PORT=(\d+)/.exec(buffer);
			if (hit) resolve({ child, api: `http://127.0.0.1:${hit[1]}` });
		});
		child.once("exit", (code) => reject(new Error(`假 Telegram 退出（${code}）`)));
	});
}

function spawnPi(sandbox, api, options = {}) {
	const args = [
		CLI,
		"--mode",
		"rpc",
		"--no-session",
		"-nt",
		"--no-extensions",
		"-e",
		options.extension ?? EXT,
	];
	const child = spawn(process.execPath, args, {
		cwd: sandbox.root,
		env: envFor(sandbox, { PI_TELEGRAM_API: api }),
		stdio: ["pipe", "pipe", "pipe"],
	});
	const state = { stderr: "" };
	child.stderr.on("data", (chunk) => (state.stderr += chunk));
	child.stdout.resume();
	return { child, state };
}

function sentLines(sandbox) {
	return fs
		.readFileSync(sandbox.sentFile, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "");
}

function logLines(sandbox) {
	if (!fs.existsSync(sandbox.logFile)) return [];
	return fs.readFileSync(sandbox.logFile, "utf8").split("\n").filter((line) => line.trim() !== "");
}

function enqueue(sandbox, text, extra = {}) {
	const queue = JSON.parse(fs.readFileSync(sandbox.queueFile, "utf8"));
	queue.push({
		update_id: Date.now(),
		message: {
			message_id: 1,
			date: Math.floor(Date.now() / 1000),
			chat: { id: Number(sandbox.chatId) },
			text,
			...extra,
		},
	});
	fs.writeFileSync(sandbox.queueFile, JSON.stringify(queue));
}

async function waitFor(predicate, timeoutMs, label) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await wait(200);
	}
	throw new Error(`等待超时：${label}`);
}

async function stopAll(children) {
	for (const child of children) {
		if (child.exitCode !== null || child.signalCode !== null) continue;
		const started = Date.now();
		child.stdin.end();
		await new Promise((resolve) => child.once("exit", resolve));
		child.__exitMs = Date.now() - started;
	}
}

module.exports = { makeSandbox, startMock, spawnPi, sentLines, logLines, enqueue, waitFor, wait, stopAll, cleanUp };

function cleanUp(sandbox) {
	fs.rmSync(sandbox.root, { recursive: true, force: true });
}
