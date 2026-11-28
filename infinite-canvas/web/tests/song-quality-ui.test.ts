import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const page = readFileSync(new URL("../src/pages/song-creation/index.tsx", import.meta.url), "utf8");
test("歌曲预检仅为建议，原生成入口和原始下载保留", () => {
    expect(page).toContain("analyzeSongLyrics(draft.lyrics, draft.params.max_duration)");
    expect(page).toContain('aria-label="歌词预检"');
    expect(page).toContain("不会阻止按原参数生成");
    expect(page).toContain("开始创作歌曲");
    expect(page).toContain("下载歌曲");
    const generate = page.slice(page.indexOf("async function generate()"), page.indexOf("const resume ="));
    expect(generate).not.toContain("lyricCheck");
});
test("质量检查显式启动、可取消且不冒充歌词或真峰值检查", () => {
    expect(page).toContain('aria-label="音频质量检查"');
    expect(page).toContain("inspectSongQuality(log.id, controller.signal)");
    expect(page).toContain("取消本地检查");
    expect(page).toContain("qualityController.current?.abort()");
    expect(page).toContain("不是真峰值／LUFS检测");
    expect(page).toContain("不判断漏唱、音准和情感");
    expect(page).toContain("不代表歌词、旋律或听感已合格");
    expect(page).toContain("}, [active?.id, deleted]);");
});
test("低峰值副本二次确认，独立命名且不覆盖原始资产", () => {
    expect(page).toContain('title="导出独立低峰值副本"');
    expect(page).toContain("setHeadroomConfirm(active)");
    expect(page).toContain("exportSongHeadroom(log.id, controller.signal)");
    expect(page).toContain("-headroom.wav");
    expect(page).toContain("原始文件和资产不变");
    expect(page).toContain("不会放大、加淡出、拼接或补唱");
    const action = page.slice(page.indexOf("async function qualityAction"), page.indexOf("async function checkDependencies"));
    expect(action).not.toContain("runSongGeneration");
    expect(action).not.toContain("setMediaBlob");
    expect(action).not.toContain("archiveGenerationOutput");
});
