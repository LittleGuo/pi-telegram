/**
 * 会话路由自检（不调模型）：
 *   1. 回推文本带头部：有 name 用 name，没有就用 session id 后四位
 *   2. 不带“回复”的消息 -> 走最近通讯过的会话（首次是最近活跃的）
 *   3. 带“回复”的消息 -> 投给被回复消息头部那个会话
 *   4. 回复的头部找不到在线会话 -> 明确报错，不乱投
 *   5. /pitg off 后不再投递，/pitg on 恢复
 *
 * 跑法：node test/routing.cjs
 */
const fs = require("node:fs");
const path = require("node:path");
const { makeSandbox, startMock, spawnPi, sentLines, logLines, enqueue, waitFor, wait, stopAll, cleanUp } = require("./harness.cjs");

const WITH_NAME = { sid: "sess-alpha-1111", name: "alpha" }; // 头部 alpha
const NO_NAME = { sid: "sess-beta-2222", name: null }; // 头部 2222

function writePresence(sandbox, who, pid, updatedAt) {
	fs.writeFileSync(
		path.join(sandbox.ctrlDir, `${who.sid}.alive`),
		JSON.stringify({
			sid: who.sid,
			pid,
			cwd: "D:\\demo",
			sessionFile: null,
			name: who.name,
			busy: false,
			updatedAt,
		}),
	);
}

async function main() {
	const sandbox = makeSandbox("routing");
	const { child: mock, api } = await startMock(sandbox);
	const { child: pi } = spawnPi(sandbox, api);
	const failures = [];
	const reqFile = (sid) => path.join(sandbox.ctrlDir, `${sid}.req`);
	const settledFile = (sid) => path.join(sandbox.ctrlDir, `${sid}.settled`);

	async function actAs(who, reply) {
		await waitFor(() => fs.existsSync(reqFile(who.sid)), 20_000, `${who.sid} 收到 .req`);
		const request = JSON.parse(fs.readFileSync(reqFile(who.sid), "utf8"));
		fs.rmSync(reqFile(who.sid), { force: true });
		fs.writeFileSync(settledFile(who.sid), JSON.stringify({ id: request.id, text: reply, aborted: false, ts: Date.now() }));
		return request;
	}

	async function send(text, extra) {
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, text, extra);
		await waitFor(() => sentLines(sandbox).length >= 1, 20_000, `回执照 ${text}`);
	}

	async function expectDeliveredTo(who, text, extra, expectedReplyHeader) {
		await send(text, extra);
		const request = await actAs(who, `回自 ${who.name ?? who.sid}`);
		await waitFor(() => sentLines(sandbox).some((line) => line.includes(`回自 ${who.name ?? who.sid}`)), 20_000, "回推");
		const replyLine = sentLines(sandbox).find((line) => line.includes(`回自 ${who.name ?? who.sid}`));
		const replyText = replyLine.split("\t")[1].replace(/\\n/g, "\n");
		if (!replyText.startsWith(`[${expectedReplyHeader}] `)) {
			failures.push(`${text}：回推头部应是 [${expectedReplyHeader}]，实际 ${JSON.stringify(replyText.slice(0, 30))}`);
		}
		return request;
	}

	async function expectNoRequest(text, extra, expectSaid) {
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, text, extra);
		await waitFor(() => sentLines(sandbox).some((line) => line.includes(expectSaid)), 20_000, `错误提示 ${text}`);
		await wait(800);
		for (const who of [WITH_NAME, NO_NAME]) {
			if (fs.existsSync(reqFile(who.sid))) failures.push(`${text}：不该投给它，却写了 .req`);
		}
	}

	try {
		await waitFor(() => logLines(sandbox).some((line) => line.includes("成为 poller")), 45_000, "poller 启动");
		fs.mkdirSync(sandbox.ctrlDir, { recursive: true });
		// 两个假窗口：beta 更“活跃”，alpha 有 name
		writePresence(sandbox, NO_NAME, mock.pid, Date.now() + 2000);
		writePresence(sandbox, WITH_NAME, mock.pid, Date.now() + 1000);

		// 1. 不带回复 -> 最近活跃的是 beta(2222)
		const first = await expectDeliveredTo(NO_NAME, "第一条", undefined, "2222");
		if (first.mode !== "auto") failures.push(`空闲时应为 auto，实际 ${first.mode}`);
		if (first.sid !== NO_NAME.sid) failures.push(`第一条应投给 ${NO_NAME.sid}，实际 ${first.sid}`);

		// 2. 不带回复 -> 最近通讯过的还是 beta
		await expectDeliveredTo(NO_NAME, "第二条", undefined, "2222");

		// 3. 回复 [alpha] 那条 -> 投给 alpha，回推头部 alpha
		await expectDeliveredTo(WITH_NAME, "第三条", { reply_to_message: { text: "[alpha] 回自 alpha" } }, "alpha");

		// 4. 不带回复 -> 最近通讯变成 alpha 了
		await expectDeliveredTo(WITH_NAME, "第四条", undefined, "alpha");

		// 5. 回复一个不存在的头部 -> 明确报错、不投递
		await expectNoRequest("第五条", { reply_to_message: { text: "[ghost] 早就没了" } }, "找不到会话");

		// 6. /pitg off -> 不再投递
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, "/pitg off");
		await waitFor(() => sentLines(sandbox).some((line) => line.includes("不再投进 pi")), 20_000, "off 回执");
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, "关闭期间发的一条");
		await waitFor(() => sentLines(sandbox).some((line) => line.includes("这条没有投递")), 20_000, "关闭提示");
		await wait(800);
		for (const who of [WITH_NAME, NO_NAME]) {
			if (fs.existsSync(reqFile(who.sid))) failures.push("/pitg off 期间仍然投递了");
		}
		if (!logLines(sandbox).some((line) => line.includes("桥已关闭，丢弃消息"))) {
			failures.push("/pitg off 期间没有留下丢弃日志");
		}

		// 7. /pitg on -> 恢复，直发仍走最近通讯的 alpha
		fs.writeFileSync(sandbox.sentFile, "");
		enqueue(sandbox, "/pitg on");
		await waitFor(() => sentLines(sandbox).some((line) => line.includes("已开启")), 20_000, "on 回执");
		await expectDeliveredTo(WITH_NAME, "开回来后的第一条", undefined, "alpha");

		await stopAll([pi]);
		console.log(`退出耗时 ${pi.__exitMs}ms`);
		if (!(pi.__exitMs < 500)) failures.push(`退出太慢：${pi.__exitMs}ms`);
	} catch (error) {
		console.log("--- 失败时日志尾部 ---\n" + logLines(sandbox).slice(-12).join("\n"));
		console.log("--- 失败时回推尾部 ---\n" + sentLines(sandbox).slice(-4).join("\n"));
		throw error;
	} finally {
		await stopAll([pi]);
		mock.kill();
	}

	if (failures.length > 0) {
		console.log("\n--- 日志尾部 ---\n" + logLines(sandbox).slice(-15).join("\n"));
		console.log("--- 回推尾部 ---\n" + sentLines(sandbox).slice(-5).join("\n"));
		console.log("\n失败项：\n- " + failures.join("\n- "));
		cleanUp(sandbox);
		process.exitCode = 1;
		return;
	}
	console.log("\n路由自检通过");
	cleanUp(sandbox);
}

main().catch((error) => {
	console.log("测试失败：", error.message);
	process.exitCode = 1;
});
