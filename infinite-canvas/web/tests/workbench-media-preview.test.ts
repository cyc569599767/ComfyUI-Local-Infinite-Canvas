import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";

const image = readFileSync(new URL("../src/pages/image/index.tsx", import.meta.url), "utf8");
const video = readFileSync(new URL("../src/pages/video/index.tsx", import.meta.url), "utf8");
const result = video.slice(video.indexOf("function ResultVideoCard("), video.indexOf("function PendingVideoCard("));

for (const [name, source] of [
    ["生图", image],
    ["视频", video],
]) {
    test(`${name}历史卡片按纵向分区排版且选择框与预览独立`, () => {
        const card = source.slice(source.indexOf("function LogCard("), source.indexOf("function readStoredLogs("));
        for (const token of ["generation-log-card", "generation-log-title", "generation-log-summary", "generation-log-footer", "generation-log-error", "aria-pressed={active}", "disabled={generationIsActive(log)}"]) expect(card).toContain(token);
        expect(card).toContain("{log.time}");
        expect(card).not.toContain("grid-cols-[");
        const tree = ts.createSourceFile("card.tsx", card, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        let checkboxCount = 0;
        function walk(node: ts.Node, insideButton = false) {
            if (ts.isJsxElement(node)) insideButton ||= node.openingElement.tagName.getText(tree) === "button";
            if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(tree) === "Checkbox") {
                checkboxCount++;
                expect(insideButton).toBe(false);
            }
            ts.forEachChild(node, child => walk(child, insideButton));
        }
        walk(tree);
        expect(checkboxCount).toBe(1);
    });
    test(`${name}参考图可用鼠标和键盘放大，原图与缩略图分离`, () => {
        expect(source).toContain("setReferencePreview(item)");
        expect(source).toMatch(/<button[^>]*type="button"[^>]*cursor-zoom-in[\s\S]*?setReferencePreview\(item\)/);
        expect(source).toContain("previewUrlFor(item.storageKey) || item.dataUrl");
        expect(source).toContain("src: referencePreview.dataUrl");
        expect(source).toContain("setReferencePreview(null)");
        expect(source).toContain("draggable={false}");
    });
    test(`${name}放大不代替排序删除和文件导入`, () => {
        expect(source).toContain("ReferenceOrderButtons index={index}");
        expect(source).toContain("value.filter((ref) => ref.id !== item.id)");
        expect(source).toContain("addReferences(event.dataTransfer.files)");
        expect(source).toContain("insertPickedAsset(payload)");
    });
}

test("历史卡片长模型与错误可换行，媒体不变形且保留统计", () => {
    const css = readFileSync(new URL("../src/styles/globals.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.generation-log-details dd\s*\{[^}]*overflow-wrap: anywhere/);
    expect(css).toMatch(/\.generation-log-error\s*\{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere/);
    expect(css).toMatch(/\.generation-log-thumbnail\s*\{[^}]*object-fit: contain/);
    expect(css).toMatch(/\.generation-log-footer\s*\{[^}]*flex-wrap: wrap/);
    const card = image.slice(image.indexOf("function LogCard("), image.indexOf("function readStoredLogs("));
    for (const token of ["workbench.successCount", "workbench.failCount", "workbench.itemCount", "{modelLabel}", "{resolution}", "previewUrlFor(image.storageKey)"]) expect(card).toContain(token);
});

test("视频结果保留行内控件并提供放大和两个全屏入口", () => {
    expect(result).toContain("ref={inlineVideo}");
    expect(result).toMatch(/controls\s+playsInline/);
    expect(result).toContain("onDoubleClick={openPreview}");
    expect(result).toContain("onClick={openPreview}");
    expect(result).toContain("requestFullscreen(inlineVideo.current)");
    expect(result).toContain("requestFullscreen(previewVideo.current)");
    expect(result).toContain("element.requestFullscreen()");
    expect(result).toContain("webkitEnterFullscreen");
    expect(result).toContain("fullscreen:max-h-none");
    expect(result).not.toContain("onSaveAsset");
    expect(image).not.toContain('t("common.addToAssets")');
    expect(video).not.toContain('t("common.addToAssets")');
    expect(image).toContain("archiveGenerationOutput");
    expect(video).toContain("archiveGenerationOutput");
    expect(result).toContain("onDownload(video)");
});

test("放大播放保留进度，暂停原播放器，关闭暂停并销毁弹窗", () => {
    const open = result.slice(result.indexOf("const openPreview"), result.indexOf("const closePreview"));
    expect(open).toContain("element?.currentTime");
    expect(open).toContain("element?.pause()");
    const close = result.slice(result.indexOf("const closePreview"), result.indexOf("useEffect("));
    expect(close).toContain("element.pause()");
    expect(close).toContain("document.fullscreenElement === element");
    expect(close).toContain("document.exitFullscreen()");
    expect(close).toContain("inlineVideo.current.currentTime = playbackPosition.current");
    expect(result).toContain("onPlay={() => inlineVideo.current?.pause()}");
    expect(result).toContain("centered keyboard mask={{ closable: true }} destroyOnHidden");
    expect(result).toContain("onCancel={closePreview}");
    expect(result).not.toContain("revokeObjectURL");
});
