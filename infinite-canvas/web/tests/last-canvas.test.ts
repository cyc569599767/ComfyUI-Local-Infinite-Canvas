import { beforeEach, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

// 「记住上次打开的画布」这套工具函数，以及首页的一条硬约束：
// 桌面端启动必须停在首页，不再自动跳进上次的画布。
// 三个容易做错的点，这里都锁住：
// 1. 画布已被删除时 resolveResumeCanvasId 必须返回空，不能指向不存在的路由
// 2. 「本会话已处理」标记走 sessionStorage，关掉重开会重置
// 3. 首页不能再消费这个记录 —— 否则首页的对话入口会被自动跳转挡掉

const localStore = new Map<string, string>();
const sessionStore = new Map<string, string>();
Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
        localStorage: {
            getItem: (k: string) => localStore.get(k) ?? null,
            setItem: (k: string, v: string) => localStore.set(k, v),
            removeItem: (k: string) => localStore.delete(k),
        },
        sessionStorage: {
            getItem: (k: string) => sessionStore.get(k) ?? null,
            setItem: (k: string, v: string) => sessionStore.set(k, v),
            removeItem: (k: string) => sessionStore.delete(k),
        },
    },
});

const {
    LAST_CANVAS_KEY,
    forgetLastCanvas,
    hasResumedThisSession,
    markResumedThisSession,
    readLastCanvas,
    rememberLastCanvas,
    resolveResumeCanvasId,
    resolveCanvasMenuPath,
} = await import('../src/lib/canvas/last-canvas');

beforeEach(() => {
    localStore.clear();
    sessionStore.clear();
});

test('记住并读回最后打开的画布', () => {
    expect(readLastCanvas()).toBe('');
    rememberLastCanvas('canvas-a');
    expect(readLastCanvas()).toBe('canvas-a');
    expect(localStore.get(LAST_CANVAS_KEY)).toBe('canvas-a');
});

test('空白 id 不覆盖已有记录', () => {
    rememberLastCanvas('canvas-a');
    rememberLastCanvas('');
    rememberLastCanvas('   ');
    expect(readLastCanvas()).toBe('canvas-a');
});

test('切换画布会覆盖记录，只保留最后一次', () => {
    rememberLastCanvas('canvas-a');
    rememberLastCanvas('canvas-b');
    expect(readLastCanvas()).toBe('canvas-b');
});

test('画布还在时恢复它', () => {
    expect(resolveResumeCanvasId('canvas-a', ['canvas-a', 'canvas-b'])).toBe('canvas-a');
});

test('画布已被删除时回落到首页', () => {
    // 记录还指向已删除的画布：不能跳过去，否则会先到空路由再被重定向，闪一下更难看
    expect(resolveResumeCanvasId('gone', ['canvas-a'])).toBe('');
});

test('没有记录或没有画布时不恢复', () => {
    expect(resolveResumeCanvasId('', ['canvas-a'])).toBe('');
    expect(resolveResumeCanvasId('canvas-a', [])).toBe('');
});

test('从其它菜单返回最后实际打开的画布，而不是列表中的第一张', () => {
    rememberLastCanvas('canvas-a');
    expect(resolveCanvasMenuPath({ canvasActive: false, hydrated: true, lastId: readLastCanvas(), projectIds: ['canvas-b', 'canvas-a'] })).toBe('/canvas/canvas-a');
});

test('切换到另一张画布后，菜单使用最新记录', () => {
    const menuPath = () => resolveCanvasMenuPath({ canvasActive: false, hydrated: true, lastId: readLastCanvas(), projectIds: ['canvas-a', 'canvas-b'] });
    rememberLastCanvas('canvas-a');
    expect(menuPath()).toBe('/canvas/canvas-a');
    rememberLastCanvas('canvas-b');
    expect(menuPath()).toBe('/canvas/canvas-b');
});

test('已经在画布区域时，菜单仍返回画布库', () => {
    expect(resolveCanvasMenuPath({ canvasActive: true, hydrated: true, lastId: 'canvas-a', projectIds: ['canvas-a'] })).toBe('/canvas');
});

test('画布未完成恢复时不使用旧记录，也不清除记录', () => {
    rememberLastCanvas('canvas-a');
    expect(resolveCanvasMenuPath({ canvasActive: false, hydrated: false, lastId: readLastCanvas(), projectIds: ['canvas-a'] })).toBe('/canvas');
    expect(readLastCanvas()).toBe('canvas-a');
    expect(resolveCanvasMenuPath({ canvasActive: false, hydrated: true, lastId: readLastCanvas(), projectIds: ['canvas-a'] })).toBe('/canvas/canvas-a');
});

test('没有记录、项目为空或上次画布已删除时，菜单回落到画布库', () => {
    for (const [lastId, projectIds] of [['', ['canvas-a']], ['canvas-a', []], ['gone', ['canvas-a']]] as [string, string[]][]) {
        expect(resolveCanvasMenuPath({ canvasActive: false, hydrated: true, lastId, projectIds })).toBe('/canvas');
    }
});

test('画布菜单将 id 编码为单个路由参数', () => {
    expect(resolveCanvasMenuPath({ canvasActive: false, hydrated: true, lastId: 'canvas?draft#1', projectIds: ['canvas?draft#1'] })).toBe('/canvas/canvas%3Fdraft%231');
});

test('会话标记同一次使用内保持不变', () => {
    expect(hasResumedThisSession()).toBe(false);
    markResumedThisSession();
    expect(hasResumedThisSession()).toBe(true);
});

test('会话标记走 sessionStorage，关掉重开会重置', () => {
    markResumedThisSession();
    expect(hasResumedThisSession()).toBe(true);
    // 新会话 = sessionStorage 清空（浏览器/桌面端关闭后行为）
    sessionStore.clear();
    expect(hasResumedThisSession()).toBe(false);
});

test('会话标记不影响最后画布的持久化', () => {
    rememberLastCanvas('canvas-a');
    markResumedThisSession();
    // 关掉重开：session 标记没了，但 localStorage 里的画布记录还在
    sessionStore.clear();
    expect(hasResumedThisSession()).toBe(false);
    expect(readLastCanvas()).toBe('canvas-a');
    expect(resolveResumeCanvasId(readLastCanvas(), ['canvas-a'])).toBe('canvas-a');
});

test('forgetLastCanvas 清掉记录后不再恢复', () => {
    rememberLastCanvas('canvas-a');
    forgetLastCanvas();
    expect(readLastCanvas()).toBe('');
    expect(resolveResumeCanvasId(readLastCanvas(), ['canvas-a'])).toBe('');
});

test('storage 抛错时不崩溃（隐私模式）', () => {
    const original = (globalThis as any).window;
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
            get localStorage() { throw new Error('denied'); },
            get sessionStorage() { throw new Error('denied'); },
        },
    });
    try {
        expect(() => rememberLastCanvas('x')).not.toThrow();
        expect(readLastCanvas()).toBe('');
        // 存不了就当作已恢复，宁可这次不跳转，也不要把首页锁死
        expect(hasResumedThisSession()).toBe(true);
        expect(() => markResumedThisSession()).not.toThrow();
    } finally {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: original });
    }
});

test('首页不再自动跳到上次的画布', () => {
    // 桌面端启动会加载 /，如果首页还消费 last_canvas_id，用户就永远回不到首页，
    // 首页新增的对话入口也被这层跳转挡住。这里直接对着源码断言：
    // 首页文件里不能再出现恢复相关的调用（import 和调用都算）。
    const home = fs.readFileSync(path.resolve(import.meta.dir, '../src/pages/home/index.tsx'), 'utf8');
    expect(home).not.toContain('readLastCanvas');
    expect(home).not.toContain('resolveResumeCanvasId');
    expect(home).not.toContain('markResumedThisSession');
    expect(home).not.toContain('hasResumedThisSession');
    expect(home).not.toContain('last-canvas');
    // 首页也不应该自己 navigate 到 /canvas/<id>：那等于换一种写法的自动跳转。
    expect(home).not.toMatch(/navigate\(`\/canvas\/\$\{/);
});
