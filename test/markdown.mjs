/**
 * markdown → Telegram HTML 自检（不开终端、不连 Telegram）：
 *   1. 常见 markdown 转成 Telegram 认识的标签，内容里的 < & > 一律转义
 *   2. 代码块里的 ** / 链接不参与格式转换
 *   3. 分片：不超长、代码围栏每片自己闭合、内容不丢
 *
 * 跑法：node test/markdown.mjs
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { toTelegramHtml, splitForTelegram } = await import(pathToFileURL(path.join(here, "..", "pi-telegram.ts")).href);

const failures = [];
const eq = (name, actual, expected) => {
	if (actual !== expected) failures.push(`${name}\n    实际 ${JSON.stringify(actual)}\n    期望 ${JSON.stringify(expected)}`);
};
const has = (name, text, needle) => {
	if (!text.includes(needle)) failures.push(`${name}：缺少 ${JSON.stringify(needle)} → ${JSON.stringify(text)}`);
};
const not = (name, text, needle) => {
	if (text.includes(needle)) failures.push(`${name}：不该出现 ${JSON.stringify(needle)} → ${JSON.stringify(text)}`);
};
const FENCE = "```";

// ---- 行内 ----
eq("纯文本原样", toTelegramHtml("已投递，等待回复…"), "已投递，等待回复…");
eq("粗体", toTelegramHtml("这是 **重要** 的"), "这是 <b>重要</b> 的");
eq("删除线", toTelegramHtml("~~旧~~"), "<s>旧</s>");
eq("尖括号与 &", toTelegramHtml("a < b & c > d"), "a &lt; b &amp; c &gt; d");
eq("行内代码里的字符要转义", toTelegramHtml("`a<b&c`"), "<code>a&lt;b&amp;c</code>");
not("行内代码里的 ** 不变粗", toTelegramHtml("`a**b**c`"), "<b>");
eq("链接", toTelegramHtml("[文档](https://x.com?a=1&b=2)"), '<a href="https://x.com?a=1&amp;b=2">文档</a>');
eq("标题只加一层 b", toTelegramHtml("## **重点**"), "<b>重点</b>");
eq("项目符号", toTelegramHtml("- 一\n* 二"), "• 一\n• 二");
eq("引用", toTelegramHtml("> 一句 **重**"), "<blockquote>一句 <b>重</b></blockquote>");
eq("空行保留", toTelegramHtml("a\n\nb"), "a\n\nb");

// ---- 代码块 ----
eq(
	"代码块带语言",
	toTelegramHtml(`${FENCE}js\nconst a = "<div>";\n${FENCE}`),
	'<pre><code class="language-js">const a = "&lt;div&gt;";</code></pre>',
);
not("代码块里不转粗体、不当链接", toTelegramHtml(`${FENCE}\n**x** [a](b)\n${FENCE}`), "<b>");
has("没闭合的代码块也包完", toTelegramHtml(`${FENCE}py\nprint(1)`), "</pre>");
has("没闭合代码块后面的正文不被吞", toTelegramHtml(`${FENCE}py\nprint(1)\n\n后面的话`), "后面的话");

// ---- 表格 ----
const table = ["| a | 状态 |", "|---|---|", "| x | ✅ |"].join("\n");
eq("表格对齐后塞进 <pre>", toTelegramHtml(table), "<pre>a  状态\n-  ----\nx  ✅</pre>");
not("分隔线不用双宽字符", toTelegramHtml(table), "─");

const wideTable = toTelegramHtml(
	["| 字段 | 说明 |", "|---|---|", "| 链接 | Bot API (https://core.telegram.org/bots/api#formatting-options) |"].join("\n"),
);
has("超宽列按上限对齐，不把整行撑开", wideTable, "\n----  " + "-".repeat(30) + "\n");
not("表格里没有竖线", toTelegramHtml(table), "|");

const richTable = toTelegramHtml(["| **粗** | \`c\` |", "|---|---|", "| [x](http://u) | y |"].join("\n"));
not("表格里不放标签", richTable, "<b>");
not("表格里不留反引号", richTable, "\`");
has("链接降级成文字 + 地址", richTable, "x (http://u)");

eq("没有分隔行就不是表格", toTelegramHtml(["| a | b |", "| c | d |"].join("\n")), "| a | b |\n| c | d |");
eq("孤零零的竖线不动", toTelegramHtml("a | b"), "a | b");
// ---- 分片 ----
const long = "长".repeat(10_000);
const longChunks = splitForTelegram(long);
eq("10k 单行切成 3 片", longChunks.length, 3);
eq("分片长度", longChunks.map((chunk) => chunk.length).join("/"), "3900/3900/2200");

const code = [FENCE + "py"];
for (let index = 0; index < 900; index++) code.push(`print(${index})`);
code.push(FENCE, "结尾这句话要还在");
const chunks = splitForTelegram(code.join("\n"));
let balanced = true;
const seen = new Map();
for (const chunk of chunks) {
	const html = toTelegramHtml(chunk);
	if ((html.match(/<pre>/g) ?? []).length !== (html.match(/<\/pre>/g) ?? []).length) balanced = false;
	if (chunk.length > 4000) failures.push(`分片超长：${chunk.length}`);
	for (const hit of chunk.match(/print\((\d+)\)/g) ?? []) seen.set(hit, (seen.get(hit) ?? 0) + 1);
}
if (!balanced) failures.push("分片里的 <pre> 没有闭合");
if (chunks.length < 2) failures.push("长代码块没有被分片");
if (seen.size !== 900) failures.push(`代码行丢了：只见到 ${seen.size}/900`);
if ([...seen.values()].some((count) => count !== 1)) failures.push("有代码行被重复发出");
if (!chunks[chunks.length - 1].includes("结尾这句话要还在")) failures.push("代码块之后的正文丢了");

if (failures.length > 0) {
	console.error(`markdown 自检失败（${failures.length}）：\n- ${failures.join("\n- ")}`);
	process.exit(1);
}
console.log("markdown 自检通过：标签 / 转义 / 代码块 / 分片");
