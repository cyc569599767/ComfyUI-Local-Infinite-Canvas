import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const chat = readFileSync(new URL("../src/pages/home/home-chat-message.tsx", import.meta.url), "utf8");
const media = chat.slice(chat.indexOf("function ChatMedia("), chat.indexOf("function ExecutionSteps("));

const markup = (pattern: RegExp) => {
    const match = chat.match(pattern);
    expect(match).not.toBeNull();
    return match![0];
};

test("输入与输出使用可换行的紧凑媒体组并限制窄屏宽度", () => {
    const input = markup(/<div className="[^"]+" aria-label=\{t\("home.agent.inputMedia"\)\}>/);
    const output = markup(/<div className="[^"]+">\{output\.map/);
    for (const group of [input, output]) {
        expect(group).toContain("flex ");
        expect(group).toContain("flex-wrap");
        expect(group).toContain("min-w-0 max-w-full");
        expect(group).toContain("gap-2");
    }
    expect(media).toContain('item.kind === "image" ? "w-44" : "w-60"');
    expect(media).toContain("min-w-0 max-w-full self-start");
    expect(chat).not.toContain("sm:grid-cols-2");
    expect(chat).not.toContain("max-h-56");
});

test("图片全图缩略图通过原生按钮支持点击和键盘打开", () => {
    const imageButton = markup(/<button type="button" onClick=\{openPreview\}[^>]+><img[\s\S]*?\/><\/button>/);
    expect(imageButton).toContain('aria-label={previewLabel} title={previewLabel}');
    expect(imageButton).toContain('className="h-25 w-full object-contain"');
    expect(media).toContain('t("home.agent.previewMedia", { name: item.name })');
});

test("视频保留行内播放控件并提供图标放大入口", () => {
    const inline = markup(/<video src=\{url\} controls ref=\{inlineVideo\}[\s\S]*?\/>/);
    expect(inline).toContain("playsInline");
    expect(inline).toContain('preload="metadata"');
    expect(inline).toContain("h-[135px] w-full max-w-full");
    const previewButton = markup(/<button[^>]+onClick=\{openPreview\}[^>]+><Maximize2[^>]+\/><\/button>/);
    expect(previewButton).toContain('disabled={!url || failed}');
    expect(previewButton).toContain('aria-label={previewLabel} title={previewLabel}');
    expect(media).toContain('<video src={url} controls ref={previewVideo} playsInline');
});

test("预览前暂停行内视频且关闭时立即暂停弹窗视频", () => {
    const openPreview = markup(/const openPreview = \(\) => \{[\s\S]*?\n    \};/);
    expect(openPreview).toMatch(/inlineVideo\.current\?\.pause\(\);\s+setOpen\(true\)/);
    const closePreview = markup(/const closePreview = \(\) => \{[\s\S]*?\n    \};/);
    expect(closePreview).toMatch(/previewVideo\.current\?\.pause\(\);\s+setOpen\(false\)/);
    expect(media).toContain('onPlay={() => inlineVideo.current?.pause()}');
});

test("预览居中限制动态视口高度并支持 Esc 遮罩关闭及关闭销毁", () => {
    expect(media).toContain("onCancel={closePreview}");
    expect(media).toContain("centered keyboard mask={{ closable: true }} destroyOnHidden");
    expect(media).toContain('container: { maxHeight: "80dvh" }');
    expect(media.match(/max-h-\[calc\(80dvh-96px\)\]/g)).toHaveLength(2);
});

test("媒体名称保留 title，下载和引用图标保留可访问名称与恢复后的 URL", () => {
    const caption = markup(/<figcaption[\s\S]*?<\/figcaption>/);
    expect(caption).toContain('title={item.name}>{label || item.name}</span>');
    expect(caption).toContain('aria-label={t("home.agent.reuse")} title={t("home.agent.reuse")}');
    expect(caption).toContain('onReference({ ...item, url })');
    expect(caption).toContain('href={url} download={item.name}');
    expect(caption).toContain('aria-label={t("home.agent.download")} title={t("home.agent.download")}');
    expect(chat).toContain('label={t(`home.agent.${asset.kind}Reference`, { count: index + 1 })}');
    expect(caption).not.toContain("prompt");
});

test("提示词保留换行与长词折行，不产生内部滚动", () => {
    const prompt = markup(/<pre[^>]+>\{prompt\}<\/pre>/);
    expect(prompt).toContain("whitespace-pre-wrap break-words [overflow-wrap:anywhere]");
    expect(prompt).toContain("min-w-0 max-w-full");
    expect(prompt).not.toMatch(/max-h-|overflow-auto|overflow-y-auto|thin-scrollbar/);
    const content = markup(/<div className="[^"]+" data-chat-content>/);
    expect(content).toContain("[overflow-wrap:anywhere] text-[13px] leading-5");
});

test("保留媒体恢复失败提示与正文步骤去重入口", () => {
    expect(media).toContain('item.kind === "image" ? resolveImageUrl : resolveMediaUrl');
    expect(media).toContain("resolve(item.storageKey, item.url)");
    expect(media).toContain("setUrl(valid ? value : \"\")");
    expect(media).toContain("onError={() => setFailed(true)}");
    expect(media).toContain('t("home.agent.mediaMissing")');
    expect(chat).toContain("homeChatReply(item.content, prompt, ids.length > 0 && job?.status === \"completed\")");
    expect(chat).toContain("homeChatSteps(item.steps || [], content)");
    expect(chat).toContain("hidden={!expanded}");
    expect(chat).toContain("data-step-status={step.status}");
});
