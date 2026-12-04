/**
 * 边界自检（不调模型）：
 *   1. 关闭期间的陈旧积压（早于 10 分钟）在启动时被丢弃，不注入
 *   2. 非 owner chat 的消息被忽略，不回消息
 *   3. notify.json 缺失时只记日志、不崩、不抢轮询
 *   4. 退出耗时 < 500ms
 *
 * 跑法：node test/guards.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { makeSandbox, startMock, spawnPi, sentLines, logLines, enqueue, waitFor, wait, stopAll, cleanUp } = require("./harness.cjs");

async function main() {
	const sandbox = makeSandbox("guards");
	const failures = [];

	// 1 小时前的积压先进队列，poller 启动时会看到它
	fs.writeFileSync(
		sandbox.queueFile,
		JSON.stringify([
			{
				update_id: 10,
				message: {
					message_id: 1,
					date: Math.floor(Date.now() / 1000) - 3600,
					chat: { id: Number(sandbox.chatId) },
					text: "一小时前的旧消息",
				},
			},
		]),
	);

	const { child: mock, api } = await startMock(sandbox);
	const { child: pi } = spawnPi(sandbox, api);
	let second = null;
	try {
		await waitFor(() => logLines(sandbox).some((line) => line.includes("启动清理")), 45_000, "启动清理日志");
		const cleanup = logLines(sandbox).find((line) => line.includes("启动清理"));
		console.log("--- 启动清理 ---\n" + cleanup);
		if (!cleanup.includes("丢弃 1 条")) failures.push("陈旧积压没有被丢弃");
		if (sentLines(sandbox).length > 0) failures.push("陈旧积压被回推了消息");
		if (logLines(sandbox).some((line) => line.includes("收到（"))) failures.push("陈旧积压被注入了会话");

		// 2. 非 owner chat
		enqueue(sandbox, "陌生人发来的", { chat: { id: 999_999 } });
		await waitFor(() => logLines(sandbox).some((line) => line.includes("忽略其他 chat")), 20_000, "忽略非 owner chat");
		await wait(500);
		if (sentLines(sandbox).length > 0) failures.push(`非 owner chat 竟然收到了回复：${sentLines(sandbox).join(" | ")}`);

		// 3. 缺配置：删掉 notify.json 再起一个实例
		fs.rmSync(path.join(sandbox.agentDir, "notify.json"), { force: true });
		second = spawnPi(sandbox, api).child;
		await waitFor(() => logLines(sandbox).some((line) => line.includes("配置读取失败")), 20_000, "缺配置日志");
		console.log("--- 缺配置 ---\n" + logLines(sandbox).find((line) => line.includes("配置读取失败")));
		if (logLines(sandbox).filter((line) => line.includes("成为 poller")).length !== 1) {
			failures.push("缺配置的实例也去抢了轮询");
		}

		await stopAll([pi, second]);
		console.log(`退出耗时：正常实例 ${pi.__exitMs}ms，缺配置实例 ${second.__exitMs}ms`);
		for (const [name, child] of [["正常实例", pi], ["缺配置实例", second]]) {
			if (!(child.__exitMs < 500)) failures.push(`${name}退出太慢：${child.__exitMs}ms`);
		}
	} finally {
		await stopAll([pi, second].filter(Boolean));
		mock.kill();
	}

	if (failures.length > 0) {
		console.log("\n失败项：\n- " + failures.join("\n- "));
		cleanUp(sandbox);
		process.exitCode = 1;
		return;
	}
	console.log("\n边界自检通过");
	cleanUp(sandbox);
}

main().catch((error) => {
	console.log("测试失败：", error.message);
	process.exitCode = 1;
});
