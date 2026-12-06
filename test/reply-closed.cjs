/**
 * 「回复已关闭会话」自检（不调模型）：
 *   回复一条来自已退出窗口的推送 → 明确说「已经关闭」，且不投递给任何在线 pi。
 *
 * 跑法：node test/reply-closed.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { makeSandbox, startMock, spawnPi, sentLines, logLines, enqueue, waitFor, wait, stopAll, cleanUp } = require("./harness.cjs");

const DEAD = `dead-window-${Date.now().toString(36)}`;
const GONE_MESSAGE_ID = 777;

async function main() {
	const sandbox = makeSandbox("reply-closed");
	const { child: mock, api } = await startMock(sandbox);
	const { child: pi } = spawnPi(sandbox, api);
	const failures = [];
	try {
		await waitFor(() => logLines(sandbox).some((line) => line.includes("成为 poller")), 45_000, "poller 启动");

		// 伪造一条"之前推过、窗口已经关了"的消息记录
		fs.writeFileSync(
			path.join(sandbox.agentDir, "pi-telegram-pushed.json"),
			JSON.stringify([{ id: GONE_MESSAGE_ID, sid: DEAD, label: "gone", at: Date.now() - 60_000 }]),
		);

		enqueue(sandbox, "这条不该投递", {
			reply_to_message: { message_id: GONE_MESSAGE_ID, text: "[gone] 上一轮的结果" },
		});
		await waitFor(() => sentLines(sandbox).some((line) => line.includes("已经关闭")), 20_000, "已关闭提示");

		const notice = sentLines(sandbox).find((line) => line.includes("已经关闭"));
		console.log(`--- 提示 ---\n${notice}`);
		if (!notice.includes("[gone]")) failures.push(`提示里应点名那个会话：${notice}`);
		if (!notice.includes("没有投递")) failures.push(`提示里应说明没有投递：${notice}`);

		await wait(500);
		const leftovers = fs.existsSync(sandbox.ctrlDir)
			? fs.readdirSync(sandbox.ctrlDir).filter((name) => name.endsWith(".req"))
			: [];
		if (leftovers.length > 0) failures.push(`不应给任何窗口写投递请求：${leftovers.join(", ")}`);
		if (logLines(sandbox).some((line) => line.includes("已注入"))) failures.push("消息被投进了某个还活着的 pi");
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
	console.log("\n回复已关闭会话自检通过");
	cleanUp(sandbox);
}

main().catch((error) => {
	console.log("测试失败：", error.message);
	process.exitCode = 1;
});
