/**
 * 协议自检（不调模型）：
 *   1. poller 按 presence 选目标（最近活跃），把 .req 写给目标窗口
 *   2. 目标窗口消费 .req、写回 10000 字 .settled -> 校验分片 3900/3900/2207
 *   3. Telegram 里的 /pitg 指令 -> 返回在线会话列表
 *
 * 跑法：node test/protocol.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { makeSandbox, startMock, spawnPi, sentLines, logLines, enqueue, waitFor, wait, stopAll, cleanUp } = require("./harness.cjs");

const FAKE = `fake-window-${Date.now().toString(36)}`;

async function main() {
	const sandbox = makeSandbox("protocol");
	const { child: mock, api } = await startMock(sandbox);
	const { child: pi } = spawnPi(sandbox, api);
	const failures = [];
	try {
		// 等 poller 抢到锁、写好登记
		await waitFor(() => logLines(sandbox).some((line) => line.includes("成为 poller")), 45_000, "poller 启动");

		// 伪造一个"更活跃的窗口"：pid 用 mock 的（活着），updatedAt 更大 -> 应被选中
		fs.mkdirSync(sandbox.ctrlDir, { recursive: true });
		fs.writeFileSync(
			path.join(sandbox.ctrlDir, `${FAKE}.alive`),
			JSON.stringify({
				sid: FAKE,
				pid: mock.pid,
				cwd: "D:\\fake-project",
				sessionFile: null,
				name: "fake",
				busy: false,
				updatedAt: Date.now() + 60_000,
			}),
		);

		const longText = "长".repeat(10_000);
		enqueue(sandbox, "协议自检：分片");

		let request = null;
		await waitFor(
			() => {
				const file = path.join(sandbox.ctrlDir, `${FAKE}.req`);
				if (!fs.existsSync(file)) return false;
				request = JSON.parse(fs.readFileSync(file, "utf8"));
				fs.rmSync(file, { force: true });
				return true;
			},
			30_000,
			".req 投递",
		);
		console.log("收到 .req：", { id: request.id, sid: request.sid, mode: request.mode, text: request.text });
		if (request.sid !== FAKE) failures.push(`.req 目标应是 ${FAKE}，实际 ${request.sid}`);
		if (request.mode !== "auto") failures.push(`空闲时投递方式应是 auto，实际 ${request.mode}`);

		await wait(500);
		fs.writeFileSync(
			path.join(sandbox.ctrlDir, `${FAKE}.settled`),
			JSON.stringify({ id: request.id, text: longText, aborted: false, ts: Date.now() }),
		);

		await waitFor(() => sentLines(sandbox).length >= 4, 30_000, "分片回推");
		const lengths = sentLines(sandbox).map((line) => Number(line.split("\t")[0]));
		console.log("回推各条长度：", lengths.join(" / "));
		if (lengths[0] !== "已投递，等待回复…".length) failures.push(`第一条应是确认回执，实际长度 ${lengths[0]}`);
		const head = "[fake] ".length;
		const chunks = lengths.slice(1);
		const total = chunks.reduce((sum, value) => sum + value, 0);
		if (chunks.slice(0, -1).some((value) => value !== 3900 + head)) failures.push(`除最后一片外都应是 3900 字正文 + 头部，实际 ${chunks.join(",")}`);
		if (total !== longText.length + head * chunks.length) failures.push(`分片总长 ${total} 应等于正文 + 每片头部 ${longText.length + head * chunks.length}`);

		// /tg 指令
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, "/pitg");
		await waitFor(() => sentLines(sandbox).length >= 1, 20_000, "/pitg 回复");
		const status = sentLines(sandbox).join("\n");
		console.log("--- /pitg 回复 ---\n" + status.replace(/\\n/g, "\n"));
		if (!status.includes("在线会话")) failures.push("/pitg 回复里没有会话列表");
		if (!status.includes(FAKE)) failures.push("/pitg 回复里没有列出假窗口");

		fs.writeFileSync(path.join(sandbox.sentFile), "");
		enqueue(sandbox, "退出用的占位"); // 保证有在途长轮询时退出
		await wait(1500);
		await stopAll([pi]);
		console.log(`退出耗时 ${pi.__exitMs}ms（有在途长轮询）`);
		if (!(pi.__exitMs < 500)) failures.push(`退出太慢：${pi.__exitMs}ms`);
	} finally {
		await stopAll([pi]);
		mock.kill();
	}

	if (failures.length > 0) {
		console.log("\n失败项：\n- " + failures.join("\n- "));
		cleanUp(sandbox);
		process.exitCode = 1;
		return;
	}
	console.log("\n协议自检通过");
	cleanUp(sandbox);
}

main().catch((error) => {
	console.log("测试失败：", error.message);
	process.exitCode = 1;
});
