import { ArrowUpRight, Clapperboard, LoaderCircle, Sparkles } from "lucide-react";
import { App, Button, Input, Select } from "antd";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";

import { ShotReel } from "@/components/truman/shot-reel";
import { TrumanSceneCard, TrumanSceneEditor } from "@/components/truman/truman-scene-editor";
import { useThemeStore } from "@/stores/use-theme-store";
import { useTrumanStore } from "@/stores/use-truman-store";
import { buildSceneFromPrompt } from "@/lib/truman/scene-builder";
import { forgetLastTrumanScene, readLastTrumanScene, rememberLastTrumanScene } from "@/lib/truman/last-scene";

const ASPECTS = ["16:9", "9:16", "2.39:1", "1.85:1", "4:3"];
const DURATIONS = ["auto", "5", "10", "15"];

/** 示例描述：点一下填进输入框，让用户知道该写什么颗粒度的东西。 */
const SUGGESTIONS = ["truman.suggestionA", "truman.suggestionB", "truman.suggestionC"];

/**
 * 白模预演（TrumanMap）。
 *
 * 对齐 Toonflow 首页的那一屏：顶部多机位镜头条 → 标题与一句说明 →
 * 一句话生成白模的输入区 → 示例描述 → 「我的白模场景」列表。
 * 点开哪个场景就进编辑器，编辑器全屏接管这块内容区。
 *
 * 与原版的差别：原版把描述交给内置 Agent + 远程 3D 插件去摆方块；
 * 本项目没有那条链路，改成确定性的关键词解析（scene-builder.ts），
 * 描述进去立刻出白模，不用等模型。
 */
export default function TrumanMapPage() {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const theme = useThemeStore((state) => state.theme);
    const accent = theme === "dark" ? "#a5b4fc" : "#4f46e5";

    const scenes = useTrumanStore((state) => state.scenes);
    const hydrated = useTrumanStore((state) => state.hydrated);
    const createScene = useTrumanStore((state) => state.createScene);
    const createEmptyScene = useTrumanStore((state) => state.createEmptyScene);
    const deleteScene = useTrumanStore((state) => state.deleteScene);
    const duplicateScene = useTrumanStore((state) => state.duplicateScene);

    const [searchParams] = useSearchParams();
    const navigate = useNavigate();
    const openSceneId = searchParams.get("scene") || "";
    const sceneExists = scenes.some((scene) => scene.id === openSceneId);
    const openScene = (id: string) => navigate(`/truman?scene=${encodeURIComponent(id)}`);

    useEffect(() => {
        if (!hydrated || !openSceneId) return;
        if (!sceneExists) {
            if (readLastTrumanScene() === openSceneId) forgetLastTrumanScene();
            navigate("/truman", { replace: true });
            return;
        }
        rememberLastTrumanScene(openSceneId);
    }, [hydrated, navigate, openSceneId, sceneExists]);

    const [prompt, setPrompt] = useState("");
    const [aspect, setAspect] = useState(ASPECTS[0]!);
    const [duration, setDuration] = useState(DURATIONS[0]!);
    const [previewIndex, setPreviewIndex] = useState(0);

    // 镜头条展示的是「输入框里这句话大概会拍成什么样」：边打字边更新，
    // 用一个轻量预览场景，不写进场景库。
    const preview = useMemo(() => buildSceneFromPrompt(prompt || "街").scene, [prompt]);
    const previewCameraIndex = Math.min(previewIndex, preview.cameras.length - 1);

    if (openSceneId && !hydrated) return <div className="grid h-full place-items-center"><LoaderCircle className="size-4 animate-spin" /></div>;
    if (openSceneId && sceneExists) return <TrumanSceneEditor key={openSceneId} sceneId={openSceneId} onBack={() => navigate("/truman")} />;

    const generate = () => {
        const text = prompt.trim();
        if (!text) {
            message.warning(t("truman.promptRequired"));
            return;
        }
        const id = createScene({ prompt: text, aspect, duration });
        setPrompt("");
        openScene(id);
    };

    return (
        <div className="app-fixed-layout">
            <div className="app-page-content app-fixed-layout">
                <section className="app-page-header app-fixed-header mb-3" data-fixed-title>
                    <h1 className="app-page-title">{t("truman.title")}</h1>
                    <Button data-execute-action type="primary" icon={<Sparkles className="size-4" />} onClick={generate}>{t("truman.generate")}</Button>
                </section>
                <div className="app-scroll-body thin-scrollbar" data-scroll-body>
                <ShotReel scene={preview} aspect={aspect} accent={accent} activeIndex={previewCameraIndex} onSelect={setPreviewIndex} />

                <div className="app-panel mx-auto mt-3 max-w-[800px] transition focus-within:border-ring">
                    <Input.TextArea
                        value={prompt}
                        onChange={(event) => setPrompt(event.target.value)}
                        onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                event.preventDefault();
                                generate();
                            }
                        }}
                        variant="borderless"
                        autoSize={{ minRows: 3, maxRows: 8 }}
                        placeholder={t("truman.promptPlaceholder")}
                        aria-label={t("truman.promptLabel")}
                        className="!px-0.5 !py-0.5 !text-[15px] !leading-7"
                    />
                    <div className="mt-1.5 flex flex-wrap items-center gap-2.5">
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                            {/* 这里不放模型选择：白模场景是本地关键词解析出来的（scene-builder），
                                不调用任何模型，选了也不会生效。等真接上「描述→模型→布局」那条链路再加回来。 */}
                            <Select value={aspect} onChange={setAspect} options={ASPECTS.map((value) => ({ value, label: value }))} className="!w-[124px]" aria-label={t("truman.aspect")} />
                            <Select
                                value={duration}
                                onChange={setDuration}
                                options={DURATIONS.map((value) => ({ value, label: value === "auto" ? t("truman.autoDuration") : t("truman.seconds", { count: value }) }))}
                                className="!w-[124px]"
                                aria-label={t("truman.duration")}
                            />
                        </div>
                    </div>
                </div>

                <div className="mx-auto mt-4 flex max-w-[800px] flex-wrap justify-center gap-2">
                    {SUGGESTIONS.map((key) => (
                        <button
                            key={key}
                            type="button"
                            onClick={() => setPrompt(t(key))}
                            className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-stone-200 bg-white/50 px-3.5 py-1.5 text-[13px] leading-5 text-stone-500 transition hover:border-stone-400 hover:text-stone-900 dark:border-stone-800 dark:bg-white/[.03] dark:text-stone-400 dark:hover:border-stone-600 dark:hover:text-stone-100"
                        >
                            <span className="truncate">{t(key)}</span>
                            <ArrowUpRight className="size-3.5 shrink-0 opacity-60" />
                        </button>
                    ))}
                </div>

                <section className="mt-14" aria-labelledby="truman-scenes">
                    <h2 id="truman-scenes" className="app-sticky-heading mb-4 text-lg font-semibold">
                        {t("truman.myScenes")}
                    </h2>
                    {!hydrated ? (
                        <div className="grid min-h-40 place-items-center rounded-2xl border border-dashed border-stone-200 text-sm text-stone-500 dark:border-stone-800">
                            <LoaderCircle className="size-4 animate-spin" />
                        </div>
                    ) : (
                        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                            <button
                                type="button"
                                onClick={() => openScene(createEmptyScene(t("truman.blankScene")))}
                                className="group relative flex cursor-pointer flex-col items-center justify-center gap-3 rounded-2xl border border-stone-200 bg-white/55 text-stone-500 transition hover:border-stone-400 hover:text-stone-900 dark:border-stone-800 dark:bg-white/[.03] dark:text-stone-400 dark:hover:border-stone-600 dark:hover:text-stone-100"
                                style={{ aspectRatio: "16 / 10" }}
                            >
                                {/* 一点透视网格地面：暗示这是「搭场景」的入口。
                                    裁剪必须挂在独立的绝对定位层上：<button> 的 overflow 在部分浏览器里
                                    不生效，装饰层会直接铺满整页。 */}
                                <span aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl bg-stone-100/60 dark:bg-white/[.02]">
                                    <span
                                        className="absolute inset-x-[-40%] bottom-[-50%] top-[46%] opacity-30 dark:opacity-25"
                                        style={{
                                            backgroundImage: "linear-gradient(currentColor 1px, transparent 1px), linear-gradient(90deg, currentColor 1px, transparent 1px)",
                                            backgroundSize: "32px 32px",
                                            transform: "perspective(360px) rotateX(58deg)",
                                            transformOrigin: "top",
                                            maskImage: "linear-gradient(transparent, #000 42%)",
                                            WebkitMaskImage: "linear-gradient(transparent, #000 42%)",
                                        }}
                                    />
                                </span>
                                <span className="relative grid size-[52px] place-items-center rounded-full border border-stone-300 bg-white/80 backdrop-blur transition group-hover:scale-105 group-hover:border-stone-900 group-hover:bg-stone-900 group-hover:text-white dark:border-stone-700 dark:bg-stone-900/70 dark:group-hover:bg-stone-100 dark:group-hover:text-stone-900">
                                    <Clapperboard className="size-5" />
                                </span>
                                <span className="relative text-sm font-medium">{t("truman.newScene")}</span>
                            </button>

                            {scenes.map((scene) => (
                                <TrumanSceneCard
                                    key={scene.id}
                                    scene={scene}
                                    onOpen={() => openScene(scene.id)}
                                    onDelete={() => deleteScene(scene.id)}
                                    onDuplicate={() => {
                                        const id = duplicateScene(scene.id);
                                        if (id) openScene(id);
                                    }}
                                />
                            ))}
                        </div>
                    )}
                </section>
                </div>
            </div>
        </div>
    );
}
