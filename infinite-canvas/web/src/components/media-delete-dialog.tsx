import { Alert, Checkbox, Modal, Spin } from "antd";
import { useEffect, useRef, useState } from "react";
import { executeMediaDeletion, prepareMediaDeletion, type MediaDeleteTarget, type MediaDeletionPlan } from "@/services/media-deletion";

export function MediaDeleteDialog({ targets, gatewayBaseUrl, onCancel, onDeleted, beforeDelete }: { targets: MediaDeleteTarget[] | null; gatewayBaseUrl?: string; onCancel: () => void; onDeleted: () => Promise<void> | void; beforeDelete?: () => Promise<void> | void }) {
    const [plan, setPlan] = useState<MediaDeletionPlan | null>(null);
    const [error, setError] = useState("");
    const [confirmed, setConfirmed] = useState(false);
    const [busy, setBusy] = useState(false);
    const [revision, setRevision] = useState(0);
    const executing = useRef(false);
    const fingerprint = JSON.stringify({ targets, gatewayBaseUrl });
    useEffect(() => {
        if (executing.current) return;
        let alive = true;
        setPlan(null); setError(""); setConfirmed(false);
        if (targets) void prepareMediaDeletion(targets, gatewayBaseUrl).then(plan => { if (alive) setPlan(plan); }, error => { if (alive) setError(String(error instanceof Error ? error.message : error)); });
        return () => { alive = false; };
    }, [fingerprint, revision]);
    const remove = async () => {
        if (!plan || !confirmed || executing.current) return;
        executing.current = true; setBusy(true); setError("");
        try {
            await beforeDelete?.();
            await executeMediaDeletion(plan);
            await onDeleted();
        } catch (error) {
            setError(error instanceof Error ? error.message : String(error));
        } finally { executing.current = false; setBusy(false); }
    };
    return <Modal open={targets !== null} title="删除素材及本地文件" onCancel={() => { if (!busy) onCancel(); }} onOk={() => void remove()} okText="确认删除文件" cancelText="取消" confirmLoading={busy} okButtonProps={{ danger: true, disabled: !plan || !confirmed }} cancelButtonProps={{ disabled: busy }} closable={!busy} mask={{ closable: !busy }} keyboard={!busy} width={720} destroyOnHidden>
        <p className="font-bold text-red-600 dark:text-red-400">此操作非常危险，可能导致不可逆的数据丢失！</p>
        <p className="text-sm">即使其他资产、历史记录或画布共用以下文件，也将删除；它们的引用会失效。不会删除最初上传的源文件、模型或工作流。输入区移除参考素材及画布移除不执行此操作。</p>
        {!plan && !error ? <Spin tip="正在核对对应文件…"><div className="h-20" /></Spin> : null}
        {error ? <Alert type="error" title={error} action={<button type="button" disabled={busy} onClick={() => setRevision(r => r + 1)}>重新核对</button>} /> : null}
        {plan ? <>
            <div className="my-3 max-h-64 overflow-auto rounded border border-stone-200 p-3 dark:border-stone-700">
                {!plan.localFiles.length && !plan.remote?.files.length ? <p>未找到可删除的文件，将只移除当前记录。</p> : null}
                {plan.localFiles.map(file => <div key={file.key} className="mb-2 break-all text-xs"><strong>{file.label}</strong><br />IndexedDB / infinite-canvas / {file.kind === "image" ? "image_files + image_previews" : "media_files"} / {file.key} · {file.bytes} 字节</div>)}
                {plan.remote?.files.map(file => <div key={file.path} className="mb-2 break-all text-xs">{file.path} · {file.bytes} 字节</div>)}
            </div>
            {plan.warnings.length ? <Alert type="warning" title="未定位或需注意" description={plan.warnings.map((warning, i) => <p key={i} className="mb-1 break-all">{warning}</p>)} /> : null}
            <p className="mt-3 break-all text-xs text-stone-500">本地缓存先备份到 IndexedDB / media_delete_backups / {plan.backupKey}。磁盘文件先备份后移入系统回收站，不进行永久删除；备份和回收站仍占用磁盘空间。{plan.remote?.backupPath ? ` 磁盘备份：${plan.remote.backupPath}` : ""}</p>
            <Checkbox checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)}>我已核对文件清单，并确认删除共享文件会使其他引用失效</Checkbox>
        </> : null}
    </Modal>;
}
