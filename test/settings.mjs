/**
 * 设置界面模型自检（不开终端、不碰 pi-tui）：
 *   掩码、行内容、输入框的空值规则、改完后的值。
 *
 * 跑法：node test/settings.mjs
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { apply, acceptText, maskToken, rows } = await import(pathToFileURL(path.join(here, "..", "settings.ts")).href);

const failures = [];
const check = (name, ok) => {
	if (!ok) failures.push(name);
};
const eq = (name, actual, expected) => check(`${name}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`, actual === expected);

const values = { token: "123456789:AAFakeTokenValue", chatId: "-1001234567890", proxy: "", enabled: true, echo: false };
const byId = (list, id) => list.find((row) => row.id === id);

// token 不整条显示
const shown = byId(rows(values), "token").value;
check(`token 被掩码：${shown}`, !shown.includes("FakeToken") && shown.includes("1234") && shown.includes("alue"));

// 空配置也得有能看的值
const empty = rows({ token: "", chatId: "", proxy: "", enabled: false, echo: true });
eq("空 token", byId(empty, "token").value, "（未设置）");
eq("空 chatId", byId(empty, "chatId").value, "（未设置）");
eq("空代理", byId(empty, "proxy").value, "（不用代理）");
eq("开关关", byId(empty, "enabled").value, "关");
eq("回推开", byId(empty, "echo").value, "开");

// 开关行是轮换，文本行是输入框
check("开关行有可选值", Array.isArray(byId(empty, "enabled").values));
check("token 行没有可选值", byId(empty, "token").values === undefined);

// 输入框：只有代理允许留空
eq("token 留空 = 不改", acceptText("token", "  "), undefined);
eq("chatId 留空 = 不改", acceptText("chatId", ""), undefined);
eq("代理留空 = 清掉", acceptText("proxy", "  "), "");
eq("token 去空白", acceptText("token", "  abc:def \n"), "abc:def");
eq("代理去空白", acceptText("proxy", " http://127.0.0.1:7897 "), "http://127.0.0.1:7897");

// 改完后的值
const next = apply(apply(apply(values, { id: "enabled", value: false }), { id: "echo", value: true }), {
	id: "proxy",
	value: "http://127.0.0.1:7897",
});
eq("开关改掉", next.enabled, false);
eq("回推改掉", next.echo, true);
eq("代理改掉", next.proxy, "http://127.0.0.1:7897");
eq("其他字段不动", next.token, values.token);
eq("不改原对象", values.enabled, true);

if (failures.length > 0) {
	console.error(`设置自检失败（${failures.length}）：\n${failures.map((line) => `  - ${line}`).join("\n")}`);
	process.exit(1);
}
console.log("设置自检通过：掩码 / 空值规则 / 轮换 / 代理留空");
