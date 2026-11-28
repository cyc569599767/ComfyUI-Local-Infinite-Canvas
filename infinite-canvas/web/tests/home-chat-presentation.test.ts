import { expect, test } from "bun:test";
import type { HomeAttachment, HomeJob, HomeMessage, HomeSettings, HomeStep } from "../src/lib/home-generation";
import { buildHomeChatMessages, homeChatReply, homeChatSteps } from "../src/lib/home-chat-presentation";

const createdAt = "2026-11-26T00:00:00.000Z";
const settings: HomeSettings = { kind: "image", imageModel: "qwen21", videoMode: "text", frameMode: "both", ratio: "16:9", resolution: 1024, seconds: 5 };
const message = (id: string, content: string, patch: Partial<HomeMessage> = {}): HomeMessage => ({ id, role: "assistant", content, createdAt, jobId: "job-1", ...patch });
const job = (patch: Partial<HomeJob> = {}): HomeJob => ({ id: "job-1", prompt: "编译后的提示词", settings, status: "completed", createdAt, assetIds: ["asset-1"], ...patch });
const step = (id: string, patch: Partial<HomeStep> = {}): HomeStep => ({ id, kind: "tool", title: id, status: "completed", startedAt: createdAt, ...patch });
const frame = (id: string, patch: Partial<HomeAttachment> = {}): HomeAttachment => ({ id, kind: "image", name: id, url: "blob:shared-frame", storageKey: "image:shared-frame", ...patch });

function freezeDeep<T>(value: T): T {
    if (value && typeof value === "object") {
        Object.values(value).forEach(freezeDeep);
        Object.freeze(value);
    }
    return value;
}

test("同一用户轮次仅合并相同 job 的 assistant，保留第一条位置与独特回复", () => {
    const input = [message("user", "生成小屋", { role: "user" }), message("plan", "已整理需求。"), message("other", "另一任务", { jobId: "job-2" }), message("complete", "已完成归档。"), message("repeat", "已整理需求。")];
    const output = buildHomeChatMessages(input, [job()]);
    expect(output.map((item) => item.id)).toEqual(["user", "plan", "other"]);
    expect(output[1].content).toBe("已整理需求。\n\n已完成归档。");
    expect(output[1].assetIds).toEqual(["asset-1"]);
    expect(output[1].prompt).toBe("编译后的提示词");
    expect(output[2].assetIds).toBeUndefined();
});

test("任何用户消息都是边界，两轮相同 job、相同 prompt、相同回复也不合并", () => {
    const input = [message("first", "同一回复", { prompt: "同一提示词" }), message("user", "再来一次", { role: "user", jobId: undefined }), message("second", "同一回复", { prompt: "同一提示词" })];
    expect(buildHomeChatMessages(input, []).map((item) => item.id)).toEqual(["first", "user", "second"]);
    input[1].jobId = "job-1";
    expect(buildHomeChatMessages(input, [])).toHaveLength(3);
});

test("无 jobId、空 jobId 与不同 job 的相同内容均不合并", () => {
    const input = [message("a", "复读", { jobId: undefined }), message("b", "复读", { jobId: undefined }), message("c", "复读", { jobId: "" }), message("d", "复读", { jobId: "job-2" }), message("e", "复读")];
    expect(buildHomeChatMessages(input, [])).toHaveLength(5);
});

test("累计快照仅在完整段落边界匹配时保留较完整版本", () => {
    expect(buildHomeChatMessages([message("a", "方案 A"), message("b", "方案 A\n\n补充说明 B"), message("c", "方案 A")], [])[0].content).toBe("方案 A\n\n补充说明 B");
    expect(buildHomeChatMessages([message("a", "方案 A\r\n\r\n补充说明 B"), message("b", "方案 A")], [])[0].content).toBe("方案 A\n\n补充说明 B");
    expect(buildHomeChatMessages([message("a", "方案 A"), message("b", "方案 A 不是最终版本")], [])[0].content).toBe("方案 A\n\n方案 A 不是最终版本");
    expect(buildHomeChatMessages([message("a", "方案 A"), message("b", "方案 A\n这还是同一个段落")], [])[0].content).toBe("方案 A\n\n方案 A\n这还是同一个段落");
});

test("完整回复去重，不按共同单句或重复段落抹掉诗歌和对白", () => {
    const poem = "等一场雨。\n\n等一场雨。";
    expect(buildHomeChatMessages([message("poem", poem)], [])[0].content).toBe(poem);
    expect(buildHomeChatMessages([message("a", "相同句子。说明一。"), message("b", "相同句子。说明二。")], [])[0].content).toBe("相同句子。说明一。\n\n相同句子。说明二。");
    expect(buildHomeChatMessages([message("a", "开场一。\n\n共同段落。"), message("b", "开场二。\n\n共同段落。")], [])[0].content).toBe("开场一。\n\n共同段落。\n\n开场二。\n\n共同段落。");
});

test("资产按 ID 去重，步骤保留首次顺序但采用最后状态", () => {
    const output = buildHomeChatMessages([
        message("a", "计划", { assetIds: ["one", "one"], steps: [step("agent:plan", { status: "running" }), step("local:sampling", { status: "running" })] }),
        message("b", "完成", { assetIds: ["two", "one"], steps: [step("agent:plan", { status: "failed", detail: "网络中断", finishedAt: createdAt }), step("local:archive", { status: "cancelled" })] }),
    ], [job()])[0];
    expect(output.assetIds).toEqual(["one", "two"]);
    expect(output.steps?.map((item) => [item.id, item.status])).toEqual([["agent:plan", "failed"], ["local:sampling", "running"], ["local:archive", "cancelled"]]);
    expect(output.steps?.[0].detail).toBe("网络中断");
});

test("相同 storageKey 的首尾双帧不能合并，仅相同附件 ID 更新", () => {
    const first = frame("first", { name: "首帧" });
    const last = frame("last", { name: "尾帧" });
    const output = buildHomeChatMessages([message("a", "计划", { attachments: [first, last] }), message("b", "完成", { attachments: [{ ...first, url: "blob:refreshed" }] })], [])[0];
    expect(output.attachments).toEqual([{ ...first, url: "blob:refreshed" }, last]);
    const user = message("user", "使用同图作为双帧", { role: "user", attachments: [first, last] });
    expect(buildHomeChatMessages([user], [])[0].attachments).toEqual([first, last]);
});

test("不同提示词版本保留在标记正文，最新版本用于卡片，旧版正文不重复", () => {
    const output = buildHomeChatMessages([
        message("a", "解释 A\n\n提示词：\n清晨小屋", { prompt: "清晨小屋" }),
        message("b", "解释 B", { prompt: "正午小屋" }),
        message("c", "解释 C", { prompt: "傍晚小屋" }),
    ], [])[0];
    expect(output.prompt).toBe("傍晚小屋");
    expect(output.content).toContain("解释 A");
    expect(output.content).toContain("解释 B");
    expect(output.content).toContain("解释 C");
    expect(output.content).toContain("**此前提示词（版本 1）：**\n\n```text\n清晨小屋\n```");
    expect(output.content).toContain("**此前提示词（版本 2）：**\n\n```text\n正午小屋\n```");
    expect(output.content.split("清晨小屋")).toHaveLength(2);
    expect(buildHomeChatMessages([output], [])[0]).toEqual(output);
});

test("历史提示词包含最新提示词段落及 Markdown 围栏时仍完整保留", () => {
    const previous = "相同主体\n\n旧版光照\n\n```text\n旧版代码\n```";
    const output = buildHomeChatMessages([message("a", "旧版说明", { prompt: previous }), message("b", "新版说明", { prompt: "相同主体" })], [])[0];
    expect(output.content).toContain(`\n\n\`\`\`\`text\n${previous}\n\`\`\`\``);
    expect(homeChatReply(output.content, output.prompt)).toContain(previous);
});

test("相同提示词不产生历史版本，缺少 prompt 的完成回复不覆盖已有卡片", () => {
    const output = buildHomeChatMessages([message("a", "方案", { prompt: "相同提示词" }), message("b", "完成", { prompt: "相同提示词" }), message("c", "说明")], [])[0];
    expect(output.prompt).toBe("相同提示词");
    expect(output.content).not.toContain("此前提示词");
});

test("只有完成的 legacy 消息回填资产，显式空数组不回填", () => {
    expect(buildHomeChatMessages([message("a", "旧计划"), message("b", "旧完成")], [job()])).toHaveLength(1);
    expect(buildHomeChatMessages([message("a", "旧计划"), message("b", "旧完成")], [job()])[0].assetIds).toEqual(["asset-1"]);
    expect(buildHomeChatMessages([message("a", "新回复", { assetIds: [] })], [job()])[0].assetIds).toEqual([]);
    expect(buildHomeChatMessages([message("a", "旧计划"), message("b", "新完成", { assetIds: [] })], [job()])[0].assetIds).toEqual([]);
    for (const status of ["planning", "queued", "running", "failed", "cancelled"] as const) expect(buildHomeChatMessages([message("a", "旧计划")], [job({ status })])[0].assetIds).toBeUndefined();
});

test("legacy prompt 只允许真实资产或任务的非 chat 任务回填，不把初始需求当提示词", () => {
    const input = [message("a", "回复")];
    expect(buildHomeChatMessages(input, [job({ assetIds: [] })])[0].prompt).toBeUndefined();
    expect(buildHomeChatMessages(input, [job({ settings: { ...settings, kind: "chat" } })])[0].prompt).toBeUndefined();
    expect(buildHomeChatMessages(input, [job({ assetIds: [], task: { id: "remote-video", provider: "openai", model: "video" }, status: "running" })])[0].prompt).toBe("编译后的提示词");
    expect(buildHomeChatMessages(input, [job()])[0].prompt).toBe("编译后的提示词");
    expect(buildHomeChatMessages([message("a", "明确不提供提示词", { prompt: "" })], [job()])[0].prompt).toBe("");
});

test("投影和步骤清理不修改冻结输入，用户未知字段与原文保持不变", () => {
    const user = { ...message("user", "  原始输入\r\n不变  ", { role: "user", attachments: [frame("first"), frame("last")], steps: [step("user-step")], assetIds: ["user-asset"] }), futureField: { selectedFrame: "last" } };
    const input = freezeDeep([user, message("a", "旧版", { prompt: "旧提示词", attachments: [frame("ref")], steps: [step("agent:one", { detail: "相同正文" })] }), message("b", "新版", { prompt: "新提示词", assetIds: ["asset"] })]);
    const jobs = freezeDeep([job()]);
    const original = structuredClone({ input, jobs });
    const output = buildHomeChatMessages(input, jobs);
    expect(output[0]).toEqual(user);
    expect(homeChatSteps(output[1].steps!, "相同正文")[0].detail).toBeUndefined();
    expect({ input, jobs }).toEqual(original);
    output[0].attachments![0].name = "修改投影";
    output[0].assetIds!.push("展示层");
    output[1].steps![0].title = "修改步骤";
    expect({ input, jobs }).toEqual(original);
});

test("独立提示词段及紧邻 label 删除，保留前后解释和警告", () => {
    for (const label of ["**提示词：**", "Prompt:", "以下是提示词：", "__提示词：__"]) {
        expect(homeChatReply(`分析如下。\n\n${label}\n\n清晨小屋\n\n警告：不要添加水印。`, "清晨小屋")).toBe("分析如下。\n\n警告：不要添加水印。");
    }
    expect(homeChatReply("清晨小屋", "清晨小屋")).toBe("");
    expect(homeChatReply("以下是提示词：\n清晨小屋", "清晨小屋")).toBe("");
});

test("提示词完整段比较兼容 CRLF、空白差异与多段提示词", () => {
    expect(homeChatReply("说明\r\n\r\nPrompt:\r\n  quiet   cabin\r\nsoft light  \r\n\r\n警告", "quiet cabin\nsoft light")).toBe("说明\n\n警告");
    expect(homeChatReply("说明\n\n山间小屋\n\n清晨薄雾\n\n警告", "山间小屋\n\n清晨薄雾")).toBe("说明\n\n警告");
    expect(homeChatReply("  quiet\r\n cabin  ", "quiet cabin")).toBe("");
});

test("完整 fenced prompt 删除但保留其他代码、解释与未闭合代码块", () => {
    const content = "说明\n\n**提示词：**\n```text\nquiet cabin\nsoft light\n```\n\n```js\nconsole.log('quiet cabin');\n```\n\n警告";
    expect(homeChatReply(content, "quiet cabin\nsoft light")).toBe("说明\n\n```js\nconsole.log('quiet cabin');\n```\n\n警告");
    expect(homeChatReply("以下是提示词：\n~~~text\n小屋\n~~~", "小屋")).toBe("");
    expect(homeChatReply("````text\n小屋\n````", "小屋")).toBe("");
    expect(homeChatReply("```text\n小屋", "小屋")).toBe("```text\n小屋");
    expect(homeChatReply("```text\n小屋\n\n附加内容\n```", "小屋")).toBe("```text\n小屋\n\n附加内容\n```");
});

test("短 prompt 出现在分析、引用、否定或行内代码中不能删除", () => {
    for (const content of ["不要使用小屋作为主体。", "这里的小屋只是解释，不是提示词。", "“小屋”是主题引用。", "> 小屋", "`小屋`", "提示词：小屋", "分析句\n小屋\n仍属于同一段落", "小屋不是城堡", "小屋。", "分析一下\n\n不是小屋"]) expect(homeChatReply(content, "小屋")).toBe(content);
    expect(homeChatReply("Prompt:\n\n这段不是提示词。\n\n小屋", "小屋")).toBe("Prompt:\n\n这段不是提示词。");
});

test("只移除已知独立产物模板，须有产物，不能删除分析或引用", () => {
    const content = "构图解释。\n\n已生成 2 张图片并保存到资产库。\n\n警告：请检查细节。\n\n视频已生成并保存到资产库。";
    expect(homeChatReply(content, undefined, true)).toBe("构图解释。\n\n警告：请检查细节。");
    expect(homeChatReply(content, undefined, false)).toBe(content);
    for (const other of ["尚未确认视频已生成并保存到资产库。", "已生成 2 张图片并保存到资产库。请检查。", "> 视频已生成并保存到资产库。", "已生成两张图片并保存到资产库。", "```text\n视频已生成并保存到资产库。\n```", "分析\n视频已生成并保存到资产库。\n仍是分析"]) expect(homeChatReply(other, undefined, true)).toBe(other);
});

test("正文清理绝不通用去重，诗歌与对白的有意重复全部保留", () => {
    const content = "等一场雨。\n\n等一场雨。\n\n甲：你好。\n乙：你好。\n\n甲：你好。\n乙：你好。";
    expect(homeChatReply(content, "不同提示词", true)).toBe(content);
});

test("步骤按 ID 采用末态并保留顺序，不伪造 completed", () => {
    const output = homeChatSteps([step("a", { status: "running" }), step("b", { status: "running" }), step("a", { status: "failed", detail: "网络错误" }), step("c", { status: "cancelled" })], "");
    expect(output.map((item) => [item.id, item.status])).toEqual([["a", "failed"], ["b", "running"], ["c", "cancelled"]]);
    expect(output[0].detail).toBe("网络错误");
});

test("有细分步骤隐藏 local:agent 总括，但保留所有 skill", () => {
    const output = homeChatSteps([step("local:agent"), step("agent:understand", { kind: "skill" }), step("local:skill", { kind: "skill" }), step("local:sampling")], "");
    expect(output.map((item) => item.id)).toEqual(["agent:understand", "local:skill", "local:sampling"]);
    expect(homeChatSteps([step("local:agent")], "")).toHaveLength(1);
    expect(homeChatSteps([step("local:agent", { kind: "skill" }), step("agent:understand")], "")).toHaveLength(2);
});

test("总括独有的 failed 或 cancelled 不因完成子步骤而隐藏", () => {
    for (const status of ["failed", "cancelled"] as const) {
        const output = homeChatSteps([step("local:agent", { status, detail: "网络连接中断" }), step("agent:understand")], "");
        expect(output[0]).toMatchObject({ id: "local:agent", status, detail: "网络连接中断" });
        expect(output[1].status).toBe("completed");
        expect(homeChatSteps([step("local:agent", { status }), step("agent:understand", { status: status === "failed" ? "cancelled" : "failed" })], "")).toHaveLength(2);
    }
});

test("相同错误子步骤可替代总括，独有网络错误原因不能丢失", () => {
    const same = [step("local:agent", { status: "failed", detail: "网关不可达" }), step("agent:understand", { status: "failed", detail: "网关不可达" })];
    expect(homeChatSteps(same, "")).toEqual([same[1]]);
    const different = [same[0], step("agent:understand", { status: "failed", detail: "远端拒绝请求" })];
    expect(homeChatSteps(different, "").map((item) => item.detail)).toEqual(["网关不可达", "远端拒绝请求"]);
    expect(homeChatSteps(different, "网关不可达").map((item) => item.detail)).toEqual(["远端拒绝请求"]);
});

test("detail 与标题或正文独立完整段相同才隐藏，不做 substring 删除", () => {
    const output = homeChatSteps([
        step("a", { title: "理解需求", detail: " 理解需求 " }),
        step("b", { detail: "网络连接中断", status: "failed" }),
        step("c", { detail: "小屋", status: "running" }),
        step("d", { detail: "多行\r\n说明" }),
    ], "网络连接中断\n\n分析小屋的结构。\n\n多行 说明");
    expect(output.map((item) => item.detail)).toEqual([undefined, undefined, "小屋", undefined]);
    expect(output.map((item) => item.status)).toEqual(["completed", "failed", "running", "completed"]);
    expect(homeChatSteps([step("a", { detail: "网关错误" })], "发生网关错误，请重试")[0].detail).toBe("网关错误");
    expect(homeChatSteps([step("a", { detail: "网关错误" })], "> 网关错误")[0].detail).toBe("网关错误");
});

test("重复 detail 只显示一次且错误步骤优先，正文中的完整错误原因优先", () => {
    const input = [step("normal", { detail: "连接断开" }), step("failed", { status: "failed", detail: "连接断开" }), step("cancelled", { status: "cancelled", detail: "连接断开" })];
    const output = homeChatSteps(input, "");
    expect(output.map((item) => item.detail)).toEqual([undefined, "连接断开", undefined]);
    expect(output.map((item) => item.status)).toEqual(["completed", "failed", "cancelled"]);
    expect(homeChatSteps(input, "连接断开").map((item) => item.detail)).toEqual([undefined, undefined, undefined]);
    expect(homeChatSteps(freezeDeep(input), "")[1].detail).toBe("连接断开");
    expect(input.every((item) => item.detail === "连接断开")).toBe(true);
});
