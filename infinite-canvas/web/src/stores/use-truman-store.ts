import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import { nanoid } from "nanoid";

import { localForageStorage } from "@/lib/localforage-storage";
import { buildSceneFromPrompt, emptyScene } from "@/lib/truman/scene-builder";
import type { CastTrack } from "@/lib/truman/animation";
import type { BlockoutCamera, BlockoutScene } from "@/lib/truman/blockout";

/**
 * 白模预演的场景库。
 *
 * 存在本地（和画布、资产同一套 localforage）：白模预演是「排戏用的草稿」，
 * 几十个方块的数据只有几 KB，没有跨设备同步的必要，
 * 但必须能关掉软件再打开还在。
 */

export type TrumanScene = {
    id: string;
    title: string;
    prompt: string;
    aspect: string;
    duration: string;
    scene: BlockoutScene;
    /** 走位关键帧；空数组表示这个场景还没有动画。 */
    tracks: CastTrack[];
    /** 当前选中的机位，重新打开时接着上次的构图看。 */
    activeCameraId: string;
    createdAt: string;
    updatedAt: string;
};

type TrumanStore = {
    hydrated: boolean;
    scenes: TrumanScene[];
    createScene: (input: { prompt: string; aspect: string; duration: string }) => string;
    createEmptyScene: (title?: string) => string;
    updateScene: (id: string, patch: Partial<Pick<TrumanScene, "title" | "scene" | "tracks" | "activeCameraId" | "aspect" | "duration" | "prompt">>) => void;
    deleteScene: (id: string) => void;
    duplicateScene: (id: string) => string | null;
};

const TRUMAN_STORE_KEY = "infinite-canvas:truman_store";

export const useTrumanStore = create<TrumanStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            scenes: [],
            createScene: ({ prompt, aspect, duration }) => {
                const { scene } = buildSceneFromPrompt(prompt);
                const now = new Date().toISOString();
                const id = nanoid();
                const title = prompt.trim().slice(0, 24) || "未命名预演";
                set((state) => ({
                    scenes: [{ id, title, prompt, aspect, duration, scene, tracks: [], activeCameraId: scene.cameras[0]?.id || "", createdAt: now, updatedAt: now }, ...state.scenes],
                }));
                return id;
            },
            createEmptyScene: (title) => {
                const now = new Date().toISOString();
                const id = nanoid();
                const scene = emptyScene();
                set((state) => ({ scenes: [{ id, title: title || "空白片场", prompt: "", aspect: "16:9", duration: "auto", scene, tracks: [], activeCameraId: scene.cameras[0]?.id || "", createdAt: now, updatedAt: now }, ...state.scenes] }));
                return id;
            },
            updateScene: (id, patch) =>
                set((state) => ({
                    scenes: state.scenes.map((item) => (item.id === id ? { ...item, ...patch, updatedAt: new Date().toISOString() } : item)),
                })),
            deleteScene: (id) => set((state) => ({ scenes: state.scenes.filter((item) => item.id !== id) })),
            duplicateScene: (id) => {
                const source = get().scenes.find((item) => item.id === id);
                if (!source) return null;
                const now = new Date().toISOString();
                const next = nanoid();
                set((state) => ({
                    scenes: [
                        {
                            ...source,
                            id: next,
                            title: `${source.title} 副本`,
                            // 方块和机位都要换 id，否则两份场景在列表里同源同 id
                            scene: {
                                blocks: source.scene.blocks.map((item) => ({ ...item, id: nanoid() })),
                                cameras: source.scene.cameras.map((item) => ({ ...item, id: nanoid() })),
                            },
                            activeCameraId: "",
                            // 关键帧也换新 id，并重新指向复制后的角色组。
                            tracks: source.tracks.map((track) => ({ ...track, keyframes: track.keyframes.map((frame) => ({ ...frame, id: nanoid() })) })),
                            createdAt: now,
                            updatedAt: now,
                        },
                        ...state.scenes,
                    ],
                }));
                return next;
            },
        }),
        {
            name: TRUMAN_STORE_KEY,
            storage: {
                getItem: async (name) => {
                    const value = await localForageStorage.getItem(name);
                    return value ? (JSON.parse(value) as StorageValue<TrumanStore>) : null;
                },
                setItem: (name, value) => localForageStorage.setItem(name, JSON.stringify(value)),
                removeItem: (name) => localForageStorage.removeItem(name),
            } satisfies PersistStorage<TrumanStore>,
            partialize: (state) => ({ scenes: state.scenes }) as StorageValue<TrumanStore>["state"],
            // 直接改 store 里的 hydrated：onRehydrateStorage 拿到的 state 是自定义 storage
            // 反序列化后的对象，改它不会触发订阅，界面会一直停在「加载中」。
            onRehydrateStorage: () => () => {
                useTrumanStore.setState({ hydrated: true });
            },
        },
    ),
);

/** 取某台机位；id 丢失（比如场景被外部改过）时退回首台，避免渲染空白。 */
export function cameraOf(scene: BlockoutScene, cameraId: string): BlockoutCamera | undefined {
    return scene.cameras.find((camera) => camera.id === cameraId) || scene.cameras[0];
}