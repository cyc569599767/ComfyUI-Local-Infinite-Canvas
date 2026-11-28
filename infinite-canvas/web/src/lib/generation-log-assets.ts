import { flushAssetPersistence, useAssetStore, type Asset } from "@/stores/use-asset-store";

type OutputAsset = Omit<Asset, "id" | "createdAt" | "updatedAt">;

/** 同一任务同一产物只归档一次，恢复与手动收藏共用文件引用。 */
export async function archiveGenerationOutput(generationId: string, outputId: string, asset: OutputAsset) {
    if (!useAssetStore.getState().hydrated) {
        await useAssetStore.persist.rehydrate();
        if (!useAssetStore.getState().hydrated) throw new Error("资产目录读取失败，已保留生成产物，请恢复本地存储后再保存。");
    }
    const existing = useAssetStore.getState().assets.find((item) => item.metadata?.source === asset.metadata?.source && item.metadata?.generationId === generationId && item.metadata?.outputId === outputId);
    const id = existing?.id || useAssetStore.getState().addAsset({ ...asset, metadata: { ...asset.metadata, generationId, outputId } });
    await flushAssetPersistence();
    const options = useAssetStore.persist.getOptions();
    const saved = options.name ? await options.storage?.getItem(options.name) : null;
    if (!saved?.state.assets.some((item) => item.id === id)) throw new Error("产物已生成，但资产目录未能保存，请检查本地存储空间。");
    return id;
}
