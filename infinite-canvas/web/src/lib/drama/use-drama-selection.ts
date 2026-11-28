import { useSearchParams } from "react-router-dom";
import { resolveDramaSelection } from "./navigation";

/** 切标签与菜单都保留选择；已删除的章节使用当前项目的有效默认值。 */
export function useDramaSelection(key: "novelChapter" | "h3Chapter" | "storyboardChapter" | "assetKind", allowed: readonly string[], fallback: string) {
    const [params, setParams] = useSearchParams();
    const value = resolveDramaSelection(params.get(key), allowed, fallback);
    const setValue = (next: string) => {
        setParams((current) => {
            const updated = new URLSearchParams(current);
            updated.set(key, resolveDramaSelection(next, allowed, fallback));
            return updated;
        }, { replace: true });
    };
    return [value, setValue] as const;
}
