'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('渲染崩溃记录退出码且恢复原页面，不自动重启或重提任务', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/index.cjs'), 'utf8');
  const renderer = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  assert.match(main, /crashReporter\.start\(\{ uploadToServer: false, compress: true \}\)/);
  assert.match(main, /rendererFailureDiagnostic\(target, details/);
  assert.match(main, /recentProcessMetrics\.slice\(-3\)/);
  assert.match(main, /once\('destroyed', \(\) => \{ clearInterval\(metricTimer\)/);
  assert.match(main, /on\('did-navigate-in-page', rememberPage\)/);
  assert.match(main, /rendererRecoveryUrl\(contentView.lastPageUrl, service.url, url\)/);
  const handler = main.slice(main.indexOf("createdView.webContents.on('render-process-gone'"), main.indexOf("createdView.webContents.on('did-fail-load'"));
  assert.doesNotMatch(handler, /manager\.(stop|connect)|loadURL|\.reload\(/);
  assert.match(handler, /exitCode=/);
  assert.match(renderer, /后台服务未因此停止/);
});

test('崩溃路由仅恢复原服务来源，诊断日志不包含查询密钥', () => {
  const { rendererRecoveryUrl, rendererFailureDiagnostic } = require('../src/main/content-policy.cjs');
  const origin = 'http://127.0.0.1:23110';
  const route = `${origin}/drama/p1?tab=agent#detail`;
  assert.equal(rendererRecoveryUrl(route, origin, origin), route);
  for (const value of ['https://other.invalid/drama/p1', 'http://user:key@127.0.0.1:23110/drama', 'javascript:alert(1)', '', 'http://127.0.0.1:23111/drama']) assert.equal(rendererRecoveryUrl(value, origin, origin), origin);
  const info = rendererFailureDiagnostic('canvas', { reason: 'crashed', exitCode: -1073741819 }, `${origin}/drama/p1?token=private#secret`);
  assert.equal(info.exitCodeHex, '0xc0000005');
  assert.equal(info.location, `${origin}/drama/p1`);
  assert.doesNotMatch(JSON.stringify(info), /private|secret|token/);
  assert.equal(rendererFailureDiagnostic('canvas', {}).exitCode, null);
});

test('desktop tabs follow the requested order and preserve their service routes', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const tabs = [...html.matchAll(/<button\b([^>]*\bdata-page="([^"]+)"[^>]*)>([^<]*)<\/button>/g)]
    .map(([, attributes, page, label]) => ({ page, label: label.trim(), disabled: /\bdisabled\b/.test(attributes), active: /class="active"/.test(attributes) }));
  assert.deepEqual(tabs, [
    { page: 'canvas', label: '无界工作台', disabled: true, active: false },
    { page: 'comfy', label: 'ComfyUI', disabled: true, active: false },
    { page: 'dashboard', label: '服务面板', disabled: false, active: true },
    { page: 'gateway', label: '网关管理', disabled: true, active: false },
  ]);
});

test('主题入口存在且桌面面板按钮受主题桥接驱动', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '../src/preload/index.cjs'), 'utf8');
  assert.match(html, /id="theme-toggle"/);
  assert.match(app, /window\.desktop\.getTheme\(\)/);
  assert.match(app, /window\.desktop\.setTheme\(/);
  assert.match(preload, /getTheme:/);
  assert.match(preload, /setTheme:/);
  assert.match(preload, /onThemeChange:/);
});

test('ComfyUI 页面保留自身主题配置，统一主题只注入无界工作台和网关管理页', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/index.cjs'), 'utf8');
  assert.match(main, /只同步用户指定的两个嵌入页面/);
  assert.match(main, /if \(page === 'comfy' \|\| view\.webContents\.isDestroyed\(\)\) continue/);
  assert.match(main, /preload: target === 'comfy' \? undefined : path\.join\(__dirname, '\.\.\/preload\/content-theme\.cjs'\)/);
  assert.match(main, /if \(target !== 'comfy'\) applyThemeToContent\(createdView\)/);
  assert.match(main, /if \(target !== 'comfy'\) applyThemeToContent\(contentView\)/);
});

test('嵌入页主题预加载脚本只暴露主题 API', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../src/preload/content-theme.cjs'), 'utf8');
  assert.match(preload, /getTheme:/);
  assert.match(preload, /setTheme:/);
  assert.match(preload, /onThemeChange:/);
  assert.doesNotMatch(preload, /getState|saveConfig|startService|openDevTools/);
});

test('全屏权限只给受信任工作台主框架，不放开其他权限', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/index.cjs'), 'utf8');
  const start = main.indexOf('  const canvasClipboard =');
  const end = main.indexOf("  contentSession.on('will-download'", start);
  let check, request;
  const contentSession = {
    setPermissionCheckHandler(fn) { check = fn; },
    setPermissionRequestHandler(fn) { request = fn; },
  };
  const { isAllowedNavigation } = require('../src/main/content-policy.cjs');
  new Function('contentSession', 'trustedContents', 'manager', 'isAllowedNavigation', 'testing', 'dialog', 'mainWindow', main.slice(start, end))(
    contentSession, new Set([7]), { state: { services: { canvas: { url: 'http://127.0.0.1:23110' } } } }, isAllowedNavigation, true, {}, null,
  );
  const contents = { id: 7, getURL: () => 'http://127.0.0.1:23110/video' };
  const origin = 'http://127.0.0.1:23110';
  const details = { isMainFrame: true, requestingUrl: `${origin}/video` };
  assert.equal(check(contents, 'fullscreen', origin, details), true);
  assert.equal(check(contents, 'fullscreen', origin, { isMainFrame: false }), false);
  assert.equal(check(contents, 'fullscreen', 'https://external.invalid', details), false);
  assert.equal(check({ ...contents, id: 9 }, 'fullscreen', origin, details), false);
  assert.equal(check(contents, 'media', origin, details), false);
  for (const [permission, detail, expected] of [['fullscreen', details, true], ['fullscreen', { ...details, isMainFrame: false }, false], ['fullscreen', { ...details, requestingUrl: 'https://external.invalid' }, false], ['media', details, false]]) {
    let granted;
    request(contents, permission, value => { granted = value; }, detail);
    assert.equal(granted, expected);
  }
});
