import type { DramaChapter, DramaProject } from "@/services/api/drama";

export const DRAMA_PIPELINE_ORDER = ["novel", "write", "assets", "h3", "storyboard", "shotImage", "shotVideo", "film"] as const;
export type DramaPipelineStage = typeof DRAMA_PIPELINE_ORDER[number];
export type DramaPipelineStages = Record<DramaPipelineStage, boolean> & { locks?: boolean };
export const DEFAULT_DRAMA_STAGES: DramaPipelineStages = { novel: false, write: false, assets: true, h3: true, storyboard: true, shotImage: true, shotVideo: false, film: false };

export function selectedDramaStages(stages: DramaPipelineStages) {
    return DRAMA_PIPELINE_ORDER.filter((stage) => stages[stage]);
}

/** 自动入口不读取旧阶段勾选；新项目直接使用原文，不擅自扩写小说。 */
export const AUTOMATIC_DRAMA_STAGES: DramaPipelineStages = { novel: false, write: false, assets: true, h3: true, storyboard: true, shotImage: true, shotVideo: true, film: true };
const h3Fields = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"] as const;
export function completeDramaH3(shot: DramaProject["shots"][number]) {
    return Boolean(shot.positive?.trim() && shot.h3Prompt && h3Fields.every((field) => shot.h3Prompt?.[field]?.trim()));
}
export function automaticDramaStages(project: DramaProject): DramaPipelineStages {
    return { ...AUTOMATIC_DRAMA_STAGES, novel: project.textGeneration?.chapters?.done === false, write: project.chapters.some((chapter) => chapter.writing?.done === false) };
}
export function automaticDramaProgress(project: DramaProject) {
    const chapters = project.chapters;
    const assets = [...project.assets.characters, ...project.assets.scenes, ...project.assets.props];
    const hasMedia = (item: { url?: string; storageKey?: string }) => Boolean(item.url?.trim() || item.storageKey?.trim());
    const h3Done = (chapter: DramaChapter) => {
        const shots = project.shots.filter((shot) => shot.chapterId === chapter.id);
        const plan = chapter.h3Plan?.length ? chapter.h3Plan : shots;
        return chapter.h3Generation?.done !== false && plan.length > 0 && plan.every(completeDramaH3) && shots.every(completeDramaH3);
    };
    const landed = (chapter: DramaChapter) => {
        const shots = project.shots.filter((shot) => shot.chapterId === chapter.id);
        const ignored = new Set(["id", "chapterId", "seq", "imageStorageKey", "imageUrl", "videoStorageKey", "videoUrl", "videoTask", "status", "error"]);
        return shots.length > 0 && shots.every(completeDramaH3) && (!chapter.h3Plan?.length || (shots.length === chapter.h3Plan.length && chapter.h3Plan.every((draft, index) => shots.some((shot) => shot.seq === index + 1 && Object.entries(draft).every(([field, value]) => ignored.has(field) || JSON.stringify(value) === JSON.stringify(shot[field as keyof typeof shot]))))));
    };
    const filmDone = project.shots.length > 0 && project.films.some((film) => hasMedia(film) && film.shotCount === project.shots.length && film.chapterIds.length === chapters.length && chapters.every((chapter) => film.chapterIds.includes(chapter.id)));
    const items = [
        { key: "source", label: "故事 / 章节", done: chapters.length > 0 && project.textGeneration?.chapters?.done !== false && chapters.every((chapter) => (chapter.content || chapter.outline)?.trim()), detail: chapters.length ? `${chapters.length} 章` : "自动使用故事原文建立单章" },
        ...(chapters.some((chapter) => chapter.writing) ? [{ key: "write", label: "继续未完成正文", done: !chapters.some((chapter) => chapter.writing?.done === false), detail: "保留已有正文，不自动扩写" }] : []),
        { key: "assets", label: "素材（人物 / 场景 / 道具）", done: project.textGeneration?.assets?.done !== false && (project.textGeneration?.assets?.done === true || Object.values(project.assets).some((items) => items.length)), detail: `${assets.length} 条` },
        { key: "costume", label: "素材定妆图", done: assets.every(hasMedia) && (assets.length > 0 || project.textGeneration?.assets?.done === true), detail: `${assets.filter(hasMedia).length}/${assets.length}` },
        { key: "h3", label: "H3 提示词草案", done: chapters.length > 0 && chapters.every(h3Done), detail: `${chapters.filter(h3Done).length}/${chapters.length} 章` },
        { key: "storyboard", label: "根据草案生成分镜", done: chapters.length > 0 && chapters.every(landed), detail: `${project.shots.length} 镜 · 不调用模型` },
        { key: "shotImage", label: "镜头首帧", done: project.shots.length > 0 && project.shots.every((shot) => shot.imageUrl || shot.imageStorageKey), detail: `${project.shots.filter((shot) => shot.imageUrl || shot.imageStorageKey).length}/${project.shots.length}` },
        { key: "shotVideo", label: "镜头视频", done: project.shots.length > 0 && project.shots.every((shot) => shot.videoUrl || shot.videoStorageKey), detail: `${project.shots.filter((shot) => shot.videoUrl || shot.videoStorageKey).length}/${project.shots.length}` },
        { key: "film", label: "自动合成成片", done: filmDone, detail: filmDone ? "已有完整成片" : "等待全部视频完成" },
    ];
    const next = items.findIndex((item) => !item.done);
    return items.map((item, index) => ({ ...item, state: item.done ? "done" as const : index === next ? "next" as const : "waiting" as const }));
}
export function needsAutomaticDramaModel(project: DramaProject) {
    return automaticDramaProgress(project).some((item) => ["assets", "h3", "write"].includes(item.key) && !item.done) || project.textGeneration?.chapters?.done === false;
}

/** 自动流水线不能把部分媒体成功误报成整章成功；手动选镜合成不受影响。 */
export function requireDramaMedia(project: DramaProject, kind: "image" | "video") {
    if (!project.shots.length) throw new Error("没有可生产的分镜，请先完成 H3 → 分镜");
    const missing = project.shots.filter((shot) => kind === "image" ? !shot.imageStorageKey && !shot.imageUrl : !shot.videoStorageKey && !shot.videoUrl);
    if (missing.length) throw new Error(`${kind === "image" ? "分镜首帧" : "镜头视频"}未全部完成（缺 ${missing.length}/${project.shots.length} 镜：${missing.slice(0, 3).map((shot) => shot.title || shot.id).join("、")}），已停止后续阶段；已完成结果保留，继续创作只补缺失项`);
}

export function orderedDramaShots(project: DramaProject, chapterIds: string[]) {
    const chapters = new Map(project.chapters.map((chapter) => [chapter.id, chapter.seq]));
    return project.shots.filter((shot) => chapterIds.includes(shot.chapterId)).sort((a, b) => (chapters.get(a.chapterId) ?? Number.MAX_SAFE_INTEGER) - (chapters.get(b.chapterId) ?? Number.MAX_SAFE_INTEGER) || a.seq - b.seq);
}

export function hasDramaAssets(project: DramaProject) {
    return ["characters", "scenes", "props"].some((kind) => project.assets[kind as "characters"]?.length);
}

export function pendingH3Chapters(project: DramaProject) {
    return project.chapters.filter((chapter) => chapter.h3Generation?.done === false || (!chapter.h3Plan?.length && !project.shots.some((shot) => shot.chapterId === chapter.id)));
}

export function pendingStoryboardChapters(project: DramaProject) {
    return project.chapters.filter((chapter) => !project.shots.some((shot) => shot.chapterId === chapter.id));
}

export function hasChapterH3(project: DramaProject, chapter: DramaChapter) {
    if (chapter.h3Generation?.done === false) return false;
    if (chapter.h3Plan?.length) return true;
    const shots = project.shots.filter((shot) => shot.chapterId === chapter.id);
    return shots.length > 0 && shots.every((shot) => Boolean(shot.h3Prompt));
}

export function needsDramaModel(project: DramaProject, stages: DramaPipelineStages) {
    return (stages.novel && (!project.chapters.length || project.textGeneration?.chapters?.done === false))
        || (stages.write && project.chapters.some((chapter) => chapter.outline.trim() && (!chapter.content.trim() || chapter.writing?.done === false)))
        || (stages.assets && (!hasDramaAssets(project) || project.textGeneration?.assets?.done === false))
        || (stages.h3 && (!project.chapters.length || pendingH3Chapters(project).length > 0));
}

/** 直接使用故事想法，不为创建单章额外调用模型，也不改已有章节正文。 */
export function initialDramaChapters(project: DramaProject, idea: string, generateNovel: boolean): DramaChapter[] {
    if (project.chapters.length || generateNovel || !idea.trim()) return project.chapters;
    return [{ id: "ch-1", seq: 1, title: project.name, outline: idea.trim(), content: "", status: "outlined", shotCount: 0 }];
}
