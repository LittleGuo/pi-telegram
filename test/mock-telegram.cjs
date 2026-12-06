/**
 * 假 Telegram：getUpdates 每次从 queue 文件读（投出去的从文件里删掉），
 * sendMessage 把「长度 + 全文」追加到 sent 文件。
 * 只监听 127.0.0.1 随机端口，扩展用 PI_TELEGRAM_API 指过来，绝不碰真 Telegram。
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(require("node:os").homedir(), ".pi", "agent");
const cfg = JSON.parse(fs.readFileSync(path.join(agentDir, "notify.json"), "utf8")).telegram;
const queueFile = process.env.MOCK_QUEUE;
const sentFile = process.env.MOCK_SENT;
if (!queueFile || !sentFile) throw new Error("需要 MOCK_QUEUE 与 MOCK_SENT");

let nextMessageId = 1; // 跟真 Telegram 一样每发一条涨一个，测试靠它认消息
const server = http.createServer((request, response) => {
	let body = "";
	request.on("data", (chunk) => (body += chunk));
	request.on("end", () => {
		const params = new URLSearchParams(body);
		const method = request.url.split("/").pop();
		const reply = (value) => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify(value));
		};
		if (method === "getUpdates") {
			const offset = Number(params.get("offset") || 0);
			const queue = JSON.parse(fs.readFileSync(queueFile, "utf8"));
			const out = queue.filter((update) => update.update_id >= offset);
			if (out.length > 0) fs.writeFileSync(queueFile, JSON.stringify(queue.filter((update) => update.update_id < offset)));
			// 真 Telegram 的长轮询会挂住一会儿，这里补上，免得扩展空转
			const hold = Number(params.get("timeout") || 0) > 0 ? 800 : 0;
			return setTimeout(() => reply({ ok: true, result: out }), hold);
		}
		if (method === "sendMessage") {
			const text = params.get("text") || "";
			fs.appendFileSync(sentFile, `${text.length}\t${text.replace(/\n/g, "\\n")}\n`);
			return reply({ ok: true, result: { message_id: nextMessageId++ } });
		}
		reply({ ok: false, error_code: 404, description: "Not Found" });
	});
});

server.listen(0, "127.0.0.1", () => console.log(`PORT=${server.address().port} CHAT=${cfg.chatId}`));
