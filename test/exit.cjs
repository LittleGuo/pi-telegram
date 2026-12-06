/**
 * 退出通知自检（不调模型）：
 *   1. 每个窗口退出都发一条通知；还有别的窗口在跑时说明还剩几个
 *   2. 最后一个窗口退出时额外说明「桥离线」
 *   3. 这个通知不拖慢退出
 *
 * 跑法：node test/exit.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { makeSandbox, startMock, spawnPi, sentLines, logLines, waitFor, stopAll, cleanUp } = require("./harness.cjs");

const OTHER = `other-window-${Date.now().toString(36)}`;

function fakeWindow(sandbox, pid) {
	fs.mkdirSync(sandbox.ctrlDir, { recursive: true });
	fs.writeFileSync(
		path.join(sandbox.ctrlDir, `${OTHER}.alive`),
		JSON.stringify({
			sid: OTHER,
			pid,
			cwd: "D:\\other-project",
			sessionFile: null,
			name: null,
			busy: false,
			updatedAt: Date.now(),
		}),
	);
}

async function main() {
	const sandbox = makeSandbox("exit");
	const { child: mock, api } = await startMock(sandbox);
	const { child: pi } = spawnPi(sandbox, api);
	const failures = [];
	let second = null;
	try {
		await waitFor(() => logLines(sandbox).some((line) => line.includes("成为 poller")), 45_000, "poller 启动");

		// 1. 还有别的窗口在线：也要发，但要说清楚还剩几个
		fakeWindow(sandbox, mock.pid);
		await stopAll([pi]);
		const first = sentLines(sandbox).find((line) => line.includes("窗口已退出"));
		console.log(`退出通知（有别的窗口）：${first ?? "（没有）"}`);
		if (!first) failures.push("还有别的窗口在线时没有发退出通知");
		else if (!first.includes("还有 1 个窗口")) failures.push(`应该说明还有 1 个窗口在跑：${first}`);

		// 2. 最后一个窗口：说明桥离线
		fs.rmSync(path.join(sandbox.ctrlDir, `${OTHER}.alive`), { force: true });
		fs.writeFileSync(sandbox.sentFile, "");
		second = spawnPi(sandbox, api).child;
		await waitFor(() => logLines(sandbox).filter((line) => line.includes("成为 poller")).length >= 2, 45_000, "第二个窗口成为 poller");
		await stopAll([second]);
		console.log(`退出耗时 ${second.__exitMs}ms`);
		const offline = sentLines(sandbox).find((line) => line.includes("桥离线"));
		console.log(`退出通知（最后一个）：${offline ?? "（没有）"}`);
		if (!offline) failures.push("最后一个窗口退出时没有发「桥离线」通知");
		if (!(second.__exitMs < 5000)) failures.push(`退出太慢：${second.__exitMs}ms`);
	} finally {
		await stopAll([pi, second].filter((child) => child && child.exitCode === null));
		mock.kill();
	}

	if (failures.length > 0) {
		console.log("\n失败项：\n- " + failures.join("\n- "));
		cleanUp(sandbox);
		process.exitCode = 1;
		return;
	}
	console.log("\n退出通知自检通过");
	cleanUp(sandbox);
}

main().catch((error) => {
	console.log("测试失败：", error.message);
	process.exitCode = 1;
});
