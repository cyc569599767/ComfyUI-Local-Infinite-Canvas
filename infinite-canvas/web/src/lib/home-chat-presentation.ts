import type { HomeJob, HomeMessage, HomeStep } from "./home-generation";

const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();
const lineEndings = (value: string) => value.replace(/\r\n?/g, "\n");
const isPromptLabel = (value: string) => /^(?:提示词|以下是提示词|prompt)\s*[:：]$/i.test(value.trim().replace(/\*\*|__/g, ""));

type Section = { kind: "text" | "label" | "fence"; text: string; body?: string; start: number; end: number };

function sections(value: string): Section[] {
    const lines = lineEndings(value).split("\n");
    const result: Section[] = [];
    const fenceAt = (index: number) => /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[index]);
    for (let start = 0; start < lines.length;) {
        if (!lines[start].trim()) { start++; continue; }
        const fence = fenceAt(start);
        let end = start + 1;
        if (fence) {
            while (end < lines.length) {
                const closing = /^ {0,3}(`{3,}|~{3,})[\t ]*$/.exec(lines[end]);
                if (closing && closing[1][0] === fence[1][0] && closing[1].length >= fence[1].length) break;
                end++;
            }
            const body = end < lines.length ? lines.slice(start + 1, end).join("\n") : undefined;
            end = Math.min(end + 1, lines.length);
            result.push({ kind: "fence", text: lines.slice(start, end).join("\n"), body, start, end });
        } else if (isPromptLabel(lines[start])) {
            result.push({ kind: "label", text: lines[start], start, end });
        } else {
            while (end < lines.length && lines[end].trim() && !fenceAt(end) && !isPromptLabel(lines[end])) end++;
            result.push({ kind: "text", text: lines.slice(start, end).join("\n"), start, end });
        }
        start = end;
    }
    return result;
}

function matchingTextEnd(parts: Section[], start: number, target: string): number {
    let text = "";
    for (let end = start; end < parts.length && parts[end].kind === "text"; end++) {
        text += (text ? " " : "") + normalize(parts[end].text);
        if (text === target) return end;
        if (!target.startsWith(text + " ")) break;
    }
    return -1;
}

function hasStandaloneText(parts: Section[], value: string): boolean {
    const target = normalize(value);
    return !!target && parts.some((part, index) => part.kind === "text" && matchingTextEnd(parts, index, target) >= index);
}

export function homeChatReply(content: string, prompt?: string, hasOutputs = false): string {
    const text = lineEndings(content);
    const target = normalize(prompt || "");
    if (target && normalize(text) === target) return "";
    const parts = sections(text);
    const removed = new Set<number>();
    for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const end = !target ? -1 : part.kind === "fence"
            ? (part.body !== undefined && normalize(part.body) === target ? index : -1)
            : matchingTextEnd(parts, index, target);
        if (end >= index) {
            for (let cursor = index; cursor <= end; cursor++) removed.add(cursor);
            if (parts[index - 1]?.kind === "label") removed.add(index - 1);
            index = end;
        } else if (hasOutputs && part.kind === "text" && /^(?:已生成 \d+ 张图片并保存到资产库。|视频已生成并保存到资产库。)$/.test(part.text.trim())) {
            removed.add(index);
        }
    }
    if (!removed.size) return text.trim();
    const lines = text.split("\n");
    const omitted = new Set<number>();
    for (const index of removed) {
        const part = parts[index];
        let end = part.end;
        while (end < lines.length && !lines[end].trim()) end++;
        for (let line = part.start; line < end; line++) omitted.add(line);
    }
    return lines.filter((_, index) => !omitted.has(index)).join("\n").trim();
}

function latestById<T extends { id: string }>(items: T[]): T[] {
    return [...new Map(items.map((item) => [item.id, item])).values()].map((item) => ({ ...item }));
}

const isError = (step: HomeStep) => step.status === "failed" || step.status === "cancelled";

export function homeChatSteps(steps: HomeStep[], reply: string): HomeStep[] {
    const latest = latestById(steps);
    const children = latest.filter((step) => step.id.startsWith("agent:"));
    const body = sections(reply);
    const visible = latest.filter((step) => {
        if (step.id !== "local:agent" || step.kind === "skill" || !children.length) return true;
        if (!isError(step)) return false;
        if (!children.some((child) => child.status === step.status)) return true;
        // 子步骤失败不一定等同于传输失败，独有错误原因不能随总括步骤消失。
        return !!step.detail && normalize(step.detail) !== normalize(step.title)
            && !hasStandaloneText(body, step.detail)
            && !children.some((child) => normalize(child.detail || "") === normalize(step.detail!) || normalize(child.title) === normalize(step.detail!));
    });
    const owners = new Map<string, number>();
    visible.forEach((step, index) => {
        const detail = normalize(step.detail || "");
        if (!detail || detail === normalize(step.title) || hasStandaloneText(body, detail)) {
            delete step.detail;
            return;
        }
        const owner = owners.get(detail);
        if (owner === undefined || (isError(step) && !isError(visible[owner]))) owners.set(detail, index);
    });
    return visible.map((step, index) => {
        if (step.detail && owners.get(normalize(step.detail)) !== index) delete step.detail;
        return step;
    });
}

function isSnapshotPrefix(previous: string, next: string): boolean {
    const before = sections(previous);
    const after = sections(next);
    return before.length > 0 && before.length < after.length && before.every((part, index) =>
        part.kind === after[index].kind && normalize(part.text) === normalize(after[index].text));
}

function mergeContents(messages: HomeMessage[]): string {
    const contents: string[] = [];
    for (const message of messages) {
        const content = lineEndings(message.content).trim();
        if (!content || contents.some((existing) => existing === content || isSnapshotPrefix(content, existing))) continue;
        const index = contents.findIndex((existing) => isSnapshotPrefix(existing, content));
        if (index === -1) contents.push(content);
        else contents[index] = content;
    }
    return contents.join("\n\n");
}

function projectMessages(messages: HomeMessage[], job?: HomeJob): HomeMessage {
    const first = messages[0];
    const result: HomeMessage = { ...first, content: mergeContents(messages) };
    const prompts: string[] = [];
    for (const message of messages) {
        if (message.prompt !== undefined) result.prompt = message.prompt;
        if (message.prompt?.trim() && !prompts.some((prompt) => normalize(prompt) === normalize(message.prompt!))) prompts.push(message.prompt);
    }
    const previousPrompts = prompts.filter((prompt) => normalize(prompt) !== normalize(result.prompt || ""));
    if (previousPrompts.length) {
        for (const prompt of previousPrompts) result.content = homeChatReply(result.content, prompt);
        result.content = [result.content, ...previousPrompts.map((prompt, index) => {
            // 完整围栏保护旧版本，避免正文清理把其中恰好等于最新提示词的段落删掉。
            const fence = "`".repeat(Math.max(3, ...(prompt.match(/`+/g) || []).map((value) => value.length + 1)));
            return `**此前提示词（版本 ${index + 1}）：**\n\n${fence}text\n${prompt}\n${fence}`;
        })].filter(Boolean).join("\n\n");
    }
    if (messages.some((message) => message.steps !== undefined)) result.steps = latestById(messages.flatMap((message) => message.steps || []));
    if (messages.some((message) => message.attachments !== undefined)) result.attachments = latestById(messages.flatMap((message) => message.attachments || []));
    if (messages.some((message) => message.assetIds !== undefined)) {
        result.assetIds = [...new Set(messages.flatMap((message) => message.assetIds || []))];
    } else if (job?.status === "completed") {
        result.assetIds = [...new Set(job.assetIds)];
    }
    if (result.prompt === undefined && job && job.settings.kind !== "chat" && (job.assetIds.length > 0 || job.task?.id)) {
        result.prompt = job.prompt;
    }
    return result;
}

export function buildHomeChatMessages(messages: HomeMessage[], jobs: HomeJob[]): HomeMessage[] {
    const jobById = new Map(jobs.map((job) => [job.id, job]));
    const groups: HomeMessage[][] = [];
    const turnJobs = new Map<string, HomeMessage[]>();
    for (const message of messages) {
        if (message.role === "user") turnJobs.clear();
        const group = message.role === "assistant" && message.jobId ? turnJobs.get(message.jobId) : undefined;
        if (group) group.push(message);
        else {
            const next = [message];
            groups.push(next);
            if (message.role === "assistant" && message.jobId) turnJobs.set(message.jobId, next);
        }
    }
    return groups.map((group) => {
        const first = group[0];
        if (first.role === "user") return {
            ...first,
            ...(first.attachments !== undefined ? { attachments: first.attachments.map((item) => ({ ...item })) } : {}),
            ...(first.steps !== undefined ? { steps: first.steps.map((step) => ({ ...step })) } : {}),
            ...(first.assetIds !== undefined ? { assetIds: [...first.assetIds] } : {}),
        };
        return projectMessages(group, first.jobId ? jobById.get(first.jobId) : undefined);
    });
}
