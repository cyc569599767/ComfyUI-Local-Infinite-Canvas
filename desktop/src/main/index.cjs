'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, WebContentsView, ipcMain, session, dialog, shell, crashReporter } = require('electron');
const { getRuntimeInfo, isTrustedSender } = require('./runtime.cjs');
const { ServiceManager, request } = require('./services.cjs');
const { createApplication } = require('./application.cjs');
const { isAllowedNavigation, isExternalLink, resolveGatewayAssetUrl, sessionResponse, installComfyMediaHeaderPolicy, rendererRecoveryUrl, rendererFailureDiagnostic } = require('./content-policy.cjs');

const rendererPath = path.join(__dirname, '../renderer/index.html');
const rendererUrl = pathToFileURL(rendererPath).href;
const isSmokeTest = process.argv.includes('--smoke-test');
const isDistributionTest = process.argv.includes('--distribution-smoke');
const isManagedTest = process.argv.includes('--managed-integration') || isDistributionTest;
const isIntegrationTest = process.argv.includes('--integration-smoke') || isManagedTest;
const testing = isSmokeTest || isIntegrationTest;
const isDevelopment = !app.isPackaged && process.argv.includes('--dev');
const root = path.resolve(__dirname, '../../..');
const runtimeRoot = app.isPackaged ? path.join(process.resourcesPath, 'runtime') : path.join(root, 'desktop/.build/runtime');
const testWorkspace = testing && process.argv.find(arg => arg.startsWith('--test-workspace='))?.slice('--test-workspace='.length);
if (isDistributionTest) {
  const testData = process.argv.find(arg => arg.startsWith('--test-user-data='))?.slice('--test-user-data='.length);
  if (!testData || !path.isAbsolute(testData)) throw new Error('Distribution smoke requires an absolute temporary --test-user-data');
  app.setPath('userData', testData);
}
const manager = new ServiceManager({ root: testWorkspace ? path.resolve(testWorkspace) : (testing && !isDistributionTest ? root : runtimeRoot) });
let application = null;
const contentSessionName = testing ? 'desktop-test-content' : 'persist:canvas-desktop';
const toolbarHeight = 64;
let mainWindow = null;
let contentView = null;
let contentSession = null;
let activePage = 'dashboard';
let theme = 'dark';
let themeFile = null;
let quitting = false;
let allowQuit = false;
let navigationId = 0;
let lastRendererFailure = null;
// Populated only by the isolated packaged smoke, never during normal startup.
let distributionModelCatalog = null;
const popups = new Set();
const pageViews = new Map();
const trustedContents = new Set();

function currentOrigins() {
  // Theme-only preload bridge is restricted to trusted embedded service pages.
  return new Set(Object.values(manager.state.services || {}).map((service) => service.url));
}

function readPersistedTheme(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    return null;
  }
}

function persistTheme() {
  if (!themeFile) return;
  const temporary = `${themeFile}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(themeFile), { recursive: true });
    fs.writeFileSync(temporary, `${JSON.stringify(theme)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, themeFile);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}

function publishTheme() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:theme', theme);
  // 只同步用户指定的两个嵌入页面。ComfyUI 的外观由它自己的配置管理。
  for (const [page, view] of pageViews) {
    if (page === 'comfy' || view.webContents.isDestroyed()) continue;
    try { view.webContents.send('app:theme', theme); } catch { /* page may be closing */ }
    applyThemeToContent(view);
  }
}

function setTheme(nextTheme) {
  if (nextTheme !== 'light' && nextTheme !== 'dark') throw new Error('主题必须是 light 或 dark');
  if (theme === nextTheme) {
    publishTheme();
    return theme;
  }
  theme = nextTheme;
  persistTheme();
  publishTheme();
  return theme;
}

function themeScript(nextTheme) {
  // 只发布统一主题状态，不覆盖嵌入服务页面自己的配色变量。
  // 无界工作台和网关管理页分别消费 data-* 属性；ComfyUI 保留其自身主题配置。
  return `(function () {
    const theme = ${JSON.stringify(nextTheme)};
    const root = document.documentElement;
    root.dataset.infiniteCanvasTheme = theme;
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    root.classList.toggle('dark', theme === 'dark');
    window.dispatchEvent(new CustomEvent('infinite-canvas-theme-change', { detail: theme }));
  })();`;
}

function applyThemeToContent(view) {
  if (!view || view.webContents.isDestroyed() || !view.webContents.getURL()) return;
  void view.webContents.executeJavaScript(themeScript(theme), true).catch(() => {});
}

function publish() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app:state', { ...manager.snapshot(), activePage, rendererFailure: lastRendererFailure });
  }
}
manager.on('change', publish);

async function externalLink(url) {
  if (testing || !isExternalLink(url)) return;
  const answer = await dialog.showMessageBox(mainWindow, {
    type: 'question', title: '打开外部链接', message: '是否在系统浏览器打开此地址？',
    detail: url, buttons: ['取消', '打开浏览器'], defaultId: 0, cancelId: 0,
  });
  if (answer.response === 1) await shell.openExternal(url);
}

function secureContents(contents) {
  trustedContents.add(contents.id);
  contents.once('destroyed', () => trustedContents.delete(contents.id));
  contents.on('will-attach-webview', (event) => event.preventDefault());
  for (const eventName of ['will-navigate', 'will-redirect']) {
    contents.on(eventName, (event, url) => {
      if (!isAllowedNavigation(url, currentOrigins())) {
        event.preventDefault();
        if (eventName === 'will-navigate') void externalLink(url);
      }
    });
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (!isAllowedNavigation(url, currentOrigins())) {
      void externalLink(url);
      return { action: 'deny' };
    }
    return { action: 'allow', overrideBrowserWindowOptions: {
      width: 1100, height: 800, autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true,
        webSecurity: true, webviewTag: false, partition: contentSessionName,
        preload: path.join(__dirname, '../preload/content-theme.cjs') },
    } };
  });
  contents.on('did-create-window', (window) => {
    popups.add(window);
    secureContents(window.webContents);
    window.on('closed', () => popups.delete(window));
  });
}

async function configureContentSession() {
  contentSession = session.fromPartition(contentSessionName);
  installComfyMediaHeaderPolicy(contentSession, () => manager.state.services?.comfy?.url);
  const canvasClipboard = (contents) => Boolean(contents && trustedContents.has(contents.id)
    && isAllowedNavigation(contents.getURL(), new Set([manager.state.services?.canvas.url])));
  contentSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    if (permission === 'fullscreen') return canvasClipboard(contents) && details?.isMainFrame === true
      && isAllowedNavigation(requestingOrigin, new Set([manager.state.services?.canvas.url]));
    return ['clipboard-read', 'clipboard-sanitized-write'].includes(permission) && canvasClipboard(contents)
      && details?.isMainFrame === true && isAllowedNavigation(requestingOrigin, new Set([manager.state.services?.canvas.url]));
  });
  contentSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission === 'fullscreen') return callback(canvasClipboard(contents) && details?.isMainFrame === true
      && isAllowedNavigation(details.requestingUrl, new Set([manager.state.services?.canvas.url])));
    if (!canvasClipboard(contents) || details?.isMainFrame !== true
      || !isAllowedNavigation(details.requestingUrl, new Set([manager.state.services?.canvas.url]))) return callback(false);
    if (permission === 'clipboard-sanitized-write') return callback(true);
    if (permission !== 'clipboard-read' || testing) return callback(false);
    dialog.showMessageBox(mainWindow, {
      type: 'question', title: '读取剪贴板', message: '允许画布读取剪贴板以粘贴内容？',
      buttons: ['取消', '允许本次'], defaultId: 0, cancelId: 0,
    }).then(({ response }) => callback(response === 1), () => callback(false));
  });
  contentSession.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ title: '保存画布导出文件' });
  });
  await contentSession.protocol.handle('http', (req) => {
    const services = manager.state.services;
    if (isDistributionTest && distributionModelCatalog && req.method === 'GET'
      && req.url === `${services.gateway.url}/v1/models`) {
      return new Response(JSON.stringify(distributionModelCatalog), { headers: {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'access-control-allow-origin': services.canvas.url,
      } });
    }
    const response = services && sessionResponse(req, services.gateway.url, services.canvas.url);
    // Preserve POST bodies, streaming/SSE, cookies and CORS of ordinary requests.
    return response || contentSession.fetch(req, { bypassCustomProtocolHandlers: true, redirect: 'manual' }).catch(() =>
      new Response('{"error":"Local service unavailable"}', { status: 502, headers: { 'content-type': 'application/json' } }));
  });
}

function layoutContent() {
  if (!contentView || !mainWindow) return;
  const [width, height] = mainWindow.getContentSize();
  const top = contentView.htmlFullscreen ? 0 : toolbarHeight;
  contentView.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
}

async function showPage(target) {
  if (!['dashboard', 'canvas', 'gateway', 'comfy'].includes(target)) throw new Error('未知页面');
  const ticket = ++navigationId;
  if (target === 'dashboard') {
    for (const view of pageViews.values()) view.setVisible(false);
    activePage = target;
    publish();
    return;
  }
  const service = manager.state.services?.[target];
  if (!service?.ready) throw new Error('该服务尚未就绪，请在服务面板检查连接');
  const url = `${service.url}${target === 'gateway' ? '/admin' : '/'}`;
  for (const view of pageViews.values()) view.setVisible(false);
  contentView = pageViews.get(target);
  if (!contentView) {
    contentView = new WebContentsView({ webPreferences: {
      partition: contentSessionName, contextIsolation: true, nodeIntegration: false,
      sandbox: true, webSecurity: true, webviewTag: false, backgroundThrottling: false,
      // ComfyUI owns its own appearance and does not receive the desktop theme bridge.
      preload: target === 'comfy' ? undefined : path.join(__dirname, '../preload/content-theme.cjs'),
    } });
    pageViews.set(target, contentView);
    mainWindow.contentView.addChildView(contentView);
    secureContents(contentView.webContents);
    const createdView = contentView;
    const rememberPage = (_event, address, isMainFrame = true) => {
      if (isMainFrame && isAllowedNavigation(address, new Set([manager.state.services?.[target]?.url]))) createdView.lastPageUrl = address;
    };
    createdView.webContents.on('did-navigate', rememberPage);
    createdView.webContents.on('did-navigate-in-page', rememberPage);
    let recentProcessMetrics = [];
    const sampleProcess = () => {
      if (createdView.webContents.isDestroyed()) return;
      try {
        const pid = createdView.webContents.getOSProcessId();
        const metric = app.getAppMetrics().find(item => item.pid === pid);
        if (metric) recentProcessMetrics = [...recentProcessMetrics.slice(-3), { at: new Date().toISOString(), pid, memory: metric.memory }];
      } catch { /* Diagnostics cannot change the page lifecycle. */ }
    };
    const metricTimer = setInterval(sampleProcess, 5000);
    metricTimer.unref();
    createdView.webContents.on('dom-ready', sampleProcess);
    createdView.webContents.once('destroyed', () => { clearInterval(metricTimer); recentProcessMetrics = []; });
    createdView.webContents.on('enter-html-full-screen', () => {
      createdView.htmlFullscreen = true;
      if (contentView === createdView) layoutContent();
    });
    createdView.webContents.on('leave-html-full-screen', () => {
      createdView.htmlFullscreen = false;
      if (contentView === createdView) layoutContent();
    });
    createdView.webContents.on('did-finish-load', () => {
      if (target !== 'comfy') applyThemeToContent(createdView);
    });
    const failed = (reason) => {
      createdView.needsReload = true;
      manager.log(reason);
      if (activePage === target) void showPage('dashboard').catch(error => manager.log(`返回服务面板失败：${error.message}`));
    };
    createdView.webContents.on('render-process-gone', (_event, details) => {
      if (quitting || details.reason === 'clean-exit') return;
      const info = rendererFailureDiagnostic(target, details, createdView.lastPageUrl || createdView.webContents.getURL());
      lastRendererFailure = { ...info, at: new Date().toISOString() };
      // Capture process metadata only: never request DOM, chat text or credentials.
      try {
        const pid = createdView.webContents.getOSProcessId();
        const metrics = app.getAppMetrics().filter(item => item.pid === pid || item.type === 'GPU').map(item => ({ pid: item.pid, type: item.type, memory: item.memory }));
        manager.log(`页面崩溃诊断：${JSON.stringify({ ...lastRendererFailure, metrics, recentProcessMetrics, electron: process.versions.electron, chrome: process.versions.chrome })}`);
      } catch { manager.log(`页面崩溃诊断：${JSON.stringify(lastRendererFailure)}`); }
      failed(`页面进程退出：${details.reason}（${target}，exitCode=${info.exitCode} / ${info.exitCodeHex}）；后台服务未停止，重新打开页签只恢复页面`);
    });
    createdView.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) failed(`页面加载失败：${description} (${code})`);
    });
  }
  layoutContent();
  contentView.setVisible(true);
  activePage = target;
  publish();
  try {
    if (contentView.needsReload || !contentView.webContents.getURL() || new URL(contentView.webContents.getURL()).origin !== service.url) {
      const restoreUrl = contentView.needsReload ? rendererRecoveryUrl(contentView.lastPageUrl, service.url, url) : url;
      await contentView.webContents.loadURL(restoreUrl);
      contentView.needsReload = false;
      if (lastRendererFailure?.page === target) { lastRendererFailure = null; publish(); }
    }
    if (target !== 'comfy') applyThemeToContent(contentView);
  } catch (error) {
    if (ticket === navigationId) { await showPage('dashboard'); throw error; }
  }
}

async function connect(existingOnly = false) {
  await manager.connect({ existingOnly });
  if (!quitting) await showPage('canvas');
  return { ...manager.snapshot(), activePage, rendererFailure: lastRendererFailure };
}

async function createWindow() {
  const window = new BrowserWindow({
    width: 1440, height: 960, minWidth: 980, minHeight: 660, show: false,
    title: 'ComfyUI · 本地无限画布桌面端', backgroundColor: '#10131a', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, '../preload/index.cjs'), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webSecurity: true, webviewTag: false },
  });
  mainWindow = window;
  window.once('ready-to-show', () => {
    if (!testing) window.show();
    else if (isIntegrationTest) window.showInactive();
  });
  window.on('resize', layoutContent);
  window.on('close', (event) => { if (!allowQuit) { event.preventDefault(); void requestQuit(); } });
  window.on('closed', () => { mainWindow = null; });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  await window.loadFile(rendererPath);
  return window;
}

async function requestQuit(relaunch = false) {
  if (quitting) return;
  quitting = true;
  try {
    if (!testing && (pageViews.has('canvas') || await manager.activeWork())) {
      const busy = await manager.activeWork();
      const answer = await dialog.showMessageBox(mainWindow, {
        type: busy ? 'warning' : 'question', title: '退出桌面端',
        message: busy ? '检测到任务、其他浏览器会话，或无法确认任务状态。' : '确认已保存最近的编辑并退出？',
        detail: '关闭画布会中断尚未完成的页面请求。桌面端启动的服务将停止；外部服务不由桌面端主动停止。请等待生成完成后再退出。',
        buttons: ['继续使用', '确认退出'], defaultId: 0, cancelId: 0,
      });
      if (answer.response !== 1) { quitting = false; return; }
      // Give the shipped canvas's 400 ms debounced write a chance to run.
      // This is not a formal application-level save acknowledgment.
      await new Promise(resolve => setTimeout(resolve, 600));
      contentSession.flushStorageData();
    }
    for (const popup of popups) popup.destroy();
    for (const view of pageViews.values()) {
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
    pageViews.clear();
    contentView = null;
    await manager.stop();
    allowQuit = true;
    if (relaunch) app.relaunch();
    app.quit();
  } catch (error) {
    manager.log(error.message);
    await showPage('dashboard');
    quitting = false;
    if (!testing) dialog.showErrorBox('服务清理未完成', error.message);
    else { console.error(error); app.exit(1); }
  }
}

function registerIPC() {
  const handlers = {
    'app:get-runtime-info': () => ({ ...getRuntimeInfo(app), packaged: app.isPackaged, development: isDevelopment }),
    'app:get-config': () => application ? { config: application.readConfig(), userData: application.userData, workflowConflicts: application.conflicts } : null,
    'app:save-config': (_event, value) => {
      if (!application) throw new Error('测试模式不修改用户配置');
      application.saveConfig(value);
      return { saved: true, restartRequired: true };
    },
    'app:choose-comfy': async () => {
      const result = await dialog.showOpenDialog(mainWindow, { title: '选择 ComfyUI 安装目录', properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0];
    },
    'app:open-data': () => application && shell.openPath(application.userData),
    'app:restart': () => requestQuit(true),
    'app:get-theme': () => theme,
    'app:set-theme': (_event, value) => setTheme(value),
    'app:get-state': () => ({ ...manager.snapshot(), activePage, theme, rendererFailure: lastRendererFailure }),
    'app:connect': () => connect(),
    'app:refresh': () => manager.connect({ existingOnly: true }),
    // 服务启停：只允许改动受管启动器自己拉起的进程。
    'service:start': async (_event, name) => {
      await manager.startService(name);
      await manager.connect({ existingOnly: true }).catch(() => {});
      return { ...manager.snapshot(), activePage, rendererFailure: lastRendererFailure };
    },
    'service:stop': async (_event, name) => {
      await manager.stopService(name);
      await manager.connect({ existingOnly: true }).catch(() => {});
      return { ...manager.snapshot(), activePage, rendererFailure: lastRendererFailure };
    },
    'app:show-page': (_event, target) => showPage(target),
    'app:reload-page': () => {
      if (activePage !== 'dashboard') contentView?.webContents.reload();
    },
    'app:devtools': () => {
      if (isDevelopment) (activePage === 'dashboard' ? mainWindow.webContents : contentView?.webContents)?.openDevTools({ mode: 'detach' });
    },
  };
  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args) => {
      const themeSender = (channel === 'app:get-theme' || channel === 'app:set-theme')
        && [...pageViews.values()].some((view) => view.webContents === event.sender)
        && event.senderFrame === event.sender.mainFrame
        && isAllowedNavigation(event.senderFrame?.url, currentOrigins());
      if (!isTrustedSender(event, mainWindow, rendererUrl) && !themeSender) throw new Error('Untrusted IPC sender');
      return handler(event, ...args);
    });
  }
}

async function captureTestImage(contents, file) {
  // Windows compositor may temporarily have no surface after switching native
  // child views. Retry only the read-only screenshot, not application actions.
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.writeFileSync(file, (await contents.capturePage()).toPNG()); return; }
    catch (error) {
      if (attempt === 2) {
        try { application?.log(`Optional smoke screenshot unavailable (${path.basename(file)}): ${error.message}`); } catch { /* test artifact only */ }
        return false;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

async function runSmokeTest() {
  const result = await mainWindow.webContents.executeJavaScript(`(async () => {
    const info = await window.desktop.getRuntimeInfo();
    const deadline = Date.now() + 5000;
    while (document.documentElement.dataset.ready !== 'true') {
      if (Date.now() > deadline) throw new Error('Renderer did not become ready');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return { info, nodeIsolated: typeof process === 'undefined' && typeof require === 'undefined',
      displayedElectron: document.getElementById('electron-version').textContent,
      desktopTabs: [...document.querySelectorAll('.tabs [data-page]')].map(button => ({ page: button.dataset.page, label: button.textContent.trim() })) };
  })()`);
  const expectedTabs = [
    { page: 'canvas', label: '无界工作台' }, { page: 'comfy', label: 'ComfyUI' },
    { page: 'dashboard', label: '服务面板' }, { page: 'gateway', label: '网关管理' },
  ];
  if (JSON.stringify(result.desktopTabs) !== JSON.stringify(expectedTabs)) throw new Error('Desktop toolbar order mismatch');
  if (result.info.electron !== '41.0.3' || !result.nodeIsolated || result.displayedElectron !== '41.0.3') {
    throw new Error(`Smoke test failed: ${JSON.stringify(result)}`);
  }
  result.serviceLogs = await require('./log-smoke.cjs').verifyServiceLogView(mainWindow.webContents, manager);
  result.dashboardLayout = await mainWindow.webContents.executeJavaScript(`(() => {
    const logs = document.getElementById('logs').getBoundingClientRect();
    const panel = document.getElementById('logs-panel').getBoundingClientRect();
    if (document.getElementById('settings-panel').open || document.querySelector('.hero')) throw new Error('Dashboard compact default regressed');
    if (panel.top > 330 || logs.height < 170 || document.documentElement.scrollWidth > innerWidth + 1) throw new Error('Dashboard wastes space or overflows');
    return { compact: true, logPanelTop: panel.top, logHeight: logs.height, viewport: {width:innerWidth,height:innerHeight} };
  })()`);
  if (isIntegrationTest) {
    await connect(!isManagedTest); // Managed integration uses an explicitly isolated test workspace.
    const url = manager.state.services.gateway.url;
    const before = await request(`${url}/api/session/status`);
    result.canvas = await contentView.webContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 20000;
      while (!document.querySelector('#root')?.children.length) {
        if (Date.now() > deadline) throw new Error('Canvas did not mount');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const health = await fetch(${JSON.stringify(url + '/health')}).then(r => r.json());
      const lifecycle = await fetch(${JSON.stringify(url + '/api/session/close')}, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({id:'desktop-smoke-no-side-effects'})
      }).then(r => r.json());
      return { title: document.title, rootChildren: document.querySelector('#root').children.length,
        nodeIsolated: typeof process === 'undefined' && typeof require === 'undefined',
        noPrivilegedBridge: typeof window.desktop === 'undefined', health: health.status,
        lifecycleIsolated: lifecycle.desktop === true };
    })()`);
    const after = await request(`${url}/api/session/status`);
    if (!result.canvas.nodeIsolated || !result.canvas.noPrivilegedBridge || !result.canvas.lifecycleIsolated
      || result.canvas.health !== 'ok' || before?.json.closedAt !== after?.json.closedAt) {
      throw new Error(`Integration failed: ${JSON.stringify(result)}`);
    }
    result.services = manager.state.services;
    const canvasContents = contentView.webContents;
    if (isDistributionTest) {
      result.desktopMenu = await mainWindow.webContents.executeJavaScript("document.querySelector('[data-page=canvas]').textContent");
      if (result.desktopMenu !== '无界工作台') throw new Error('Desktop workbench label mismatch');
      result.navigation = await canvasContents.executeJavaScript(`(async () => {
        // 启动必须停在首页，并且左侧导航是布局层提供的（首页 / 画布 / 资产都在里面）。
        // 侧栏项是 <a>（用 Link 才能中键新开、右键复制地址），不是 button。
        const deadline = Date.now() + 10000;
        const items = () => [...document.querySelectorAll('aside nav a')].map(link => link.textContent.trim());
        while (items().length < 3) {
          if (Date.now() > deadline) throw new Error('App sidebar did not render');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (location.pathname !== '/') throw new Error('Desktop did not start on the home page: ' + location.pathname);
        const labels = items();
        if (JSON.stringify(labels) !== JSON.stringify(['首页', '我的画布', '我的资产'])) {
          throw new Error('App sidebar entries mismatch: ' + JSON.stringify(labels));
        }
        // 「我的项目」已下线，不该再出现任何指向它的死链。
        if ([...document.querySelectorAll('a[href="/projects"]')].length) throw new Error('My Projects link should not exist');
        const canvasEntry = [...document.querySelectorAll('aside nav a')].find(link => link.textContent.trim() === '我的画布');
        canvasEntry.click();
        while (document.querySelector('main h1')?.textContent !== '我的画布') {
          if (Date.now() > deadline) throw new Error('Canvas menu did not open its library');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return { order: labels, path: location.pathname, search: location.search,
          active: canvasEntry.getAttribute('aria-current') };
      })()`);
      if (result.navigation.path !== '/' || result.navigation.search !== '?section=canvas' || result.navigation.active !== 'page') {
        throw new Error(`Canvas route/active state mismatch: ${JSON.stringify(result.navigation)}`);
      }
      // 旧地址 /canvas 保留为别名，应重定向到首页的画布面板而不是 404。
      await canvasContents.loadURL(`${manager.state.services.canvas.url}/canvas`);
      await canvasContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 10000;
        while (!(location.pathname === '/' && new URLSearchParams(location.search).get('section') === 'canvas'
          && document.querySelector('main h1')?.textContent === '我的画布')) {
          if (Date.now() > deadline) throw new Error('Canvas deep-link reload failed: ' + location.href);
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      })()`);
      result.navigation.deepLinkReload = true;
      const navigationDir = path.join(application.userData, 'test-artifacts');
      fs.mkdirSync(navigationDir, { recursive: true });
      await captureTestImage(canvasContents, path.join(navigationDir, 'canvas-menu.png'));
    }
    await canvasContents.loadURL(`${manager.state.services.canvas.url}/canvas?mode=recent`);
    result.project = await canvasContents.executeJavaScript(`(async () => {
      const deadline = Date.now() + 15000;
      while (!(location.pathname.startsWith('/canvas/') && document.querySelector('main.flex.min-h-0.overflow-hidden'))) {
        if (Date.now() > deadline) throw new Error('Canvas editor did not mount: ' + location.href + '; ' + (document.querySelector('main')?.outerHTML.slice(0,600) || document.body.innerText.slice(0,300)));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      window.__desktopTestMarker = 'preserved';
      return { path: location.pathname, toolbar: true, projectId: location.pathname.split('/').pop() };
    })()`);
    if (isDistributionTest) {
      await canvasContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 10000;
        const database = await new Promise((resolve, reject) => {
          const open = indexedDB.open('infinite-canvas');
          open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
        });
        try {
          for (;;) {
            const saved = await new Promise((resolve, reject) => {
              const read = database.transaction('app_state').objectStore('app_state').get('infinite-canvas:canvas_store');
              read.onsuccess = () => resolve(read.result); read.onerror = () => reject(read.error);
            });
            if (saved && JSON.parse(saved).state.projects.some(project => '/canvas/' + project.id === location.pathname)) break;
            if (Date.now() > deadline) throw new Error('Project was not persisted before library navigation');
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        } finally { database.close(); }
      })()`);
      // 画布库现在是首页的一个面板（曾用 /projects、/canvas 两个地址，都已合并）。
      await canvasContents.loadURL(`${manager.state.services.canvas.url}/?section=canvas`);
      const projectPath = result.project.path;
      await canvasContents.executeJavaScript(`(async () => {
        const deadline = Date.now() + 10000;
        let title;
        while (!(title = document.querySelector('main article button h2'))) {
          if (Date.now() > deadline) throw new Error('Canvas library did not show the saved canvas');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        title.closest('button').click();
        while (!(location.pathname.startsWith('/canvas/') && document.querySelector('main.flex.min-h-0.overflow-hidden'))) {
          if (Date.now() > deadline) throw new Error('Opening project from library failed');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (location.pathname !== ${JSON.stringify(projectPath)}) throw new Error('Canvas library opened a different canvas');
        window.__desktopTestMarker = 'preserved';
      })()`);
      result.navigation.projectOpen = true;
    }
    const [adminResponse, workflowResponse, loraResponse] = await Promise.all([
      request(`${url}/admin`), request(`${url}/api/workflows`), request(`${url}/api/loras`),
    ]);
    if (isDistributionTest) {
      const localAsset = resolveGatewayAssetUrl('/files/3d-model.ply', manager.state.services.gateway.url);
      if (localAsset !== `${manager.state.services.gateway.url}/files/3d-model.ply`) throw new Error(`Gateway asset URL resolution failed: ${localAsset}`);
      result.gatewayAssetRouting = 'ok';
    }
    if (!adminResponse?.text.includes('id="workflows"')) throw new Error('Gateway /admin did not serve the HTML management page');
    if (!Array.isArray(workflowResponse?.json?.workflows)) throw new Error('Updated gateway workflow API failed');
    if (!Array.isArray(loraResponse?.json?.loras)) throw new Error('Updated gateway LoRA catalog API failed');
    result.gatewayWorkflowCount = workflowResponse.json.workflows.length;
    result.loraCatalog = 'ok';
    await showPage('gateway');
    result.gatewayPage = await contentView.webContents.executeJavaScript(`(async () => {
      if (document.title !== 'ComfyUI Gateway' || !document.getElementById('workflows')) {
        throw new Error('Gateway management page is missing or is an HTTP error document');
      }
      const deadline = Date.now() + 15000;
      while (document.getElementById('workflows').textContent === '加载中…') {
        if (Date.now() > deadline) throw new Error('Gateway workflows did not load');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (document.getElementById('workflows').textContent.startsWith('加载失败：')) {
        throw new Error(document.getElementById('workflows').textContent);
      }
      const response = await fetch('/api/workflows');
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.workflows)) throw new Error('Gateway workflow API failed');
      return { title: document.title, renderedWorkflows: Number(document.getElementById('count').textContent), workflowApi: true };
    })()`);
    const gatewayArtifacts = application ? path.join(application.userData, 'test-artifacts') : path.join(root, 'desktop/test/artifacts');
    fs.mkdirSync(gatewayArtifacts, { recursive: true });
    await captureTestImage(contentView.webContents, path.join(gatewayArtifacts, 'gateway-admin.png'));
    if (process.argv.includes('--test-redirect')) {
      await contentView.webContents.loadURL(`${manager.state.services.gateway.url}/desktop-test-redirect`).catch(() => {});
      result.externalRedirectBlocked = !await contentView.webContents.executeJavaScript("document.body.innerText.includes('Untrusted redirect')");
      if (!result.externalRedirectBlocked) throw new Error('External redirect was not blocked');
      result.postBodyForwarded = await canvasContents.executeJavaScript(`fetch(${JSON.stringify(url + '/desktop-test-echo')}, {
        method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({desktopProbe:'body-preserved'})
      }).then(r => r.json()).then(body => body.desktopProbe === 'body-preserved')`);
      if (!result.postBodyForwarded) throw new Error('HTTP POST body not preserved');
    }
    if (manager.state.services.comfy.ready) {
      await showPage('comfy');
      result.comfyPage = await contentView.webContents.executeJavaScript('document.body.children.length > 0');
    }
    await showPage('canvas');

    result.projectPreserved = contentView.webContents.id === canvasContents.id
      && await canvasContents.executeJavaScript("window.__desktopTestMarker === 'preserved'");
    if (!result.projectPreserved) throw new Error('Switching tabs reloaded the canvas');
    const artifactDir = application ? path.join(application.userData, 'test-artifacts') : path.join(root, 'desktop/test/artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    const downloadPath = path.join(artifactDir, 'download-smoke.txt');
    const downloaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Blob download timed out')), 5000);
      contentSession.once('will-download', (_event, item) => {
        item.setSavePath(downloadPath);
        item.once('done', (_event, state) => {
          clearTimeout(timer);
          state === 'completed' ? resolve() : reject(new Error(`Download ${state}`));
        });
      });
    });
    await canvasContents.executeJavaScript(`{
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['desktop-download-ok'], {type:'text/plain'}));
      link.download = 'download-smoke.txt'; link.click();
    }`);
    await downloaded;
    if (fs.readFileSync(downloadPath, 'utf8') !== 'desktop-download-ok') throw new Error('Blob download content mismatch');
    result.blobDownload = true;
    await captureTestImage(contentView.webContents, path.join(artifactDir, 'canvas.png'));
    if (isDistributionTest) {
      result.webSync = await require('./web-sync-smoke.cjs').verifyWebSync({ contents: contentView.webContents,
        canvasUrl: manager.state.services.canvas.url, gatewayUrl: manager.state.services.gateway.url,
        runtimeRoot, artifactDir, captureTestImage: captureTestImage,
        setModelCatalog: value => { distributionModelCatalog = value; } });
    }
    await showPage('dashboard');
    await mainWindow.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    await captureTestImage(mainWindow.webContents, path.join(artifactDir, 'dashboard.png'));
    fs.writeFileSync(path.join(artifactDir, 'integration-result.json'), JSON.stringify(result, null, 2));
  }
  console.log(`${isIntegrationTest ? 'INTEGRATION' : 'SMOKE'}_TEST_OK ${JSON.stringify(result)}`);
  await requestQuit();
}

async function fail(error) {
  console.error('[desktop]', error);
  try { application?.log(error.stack || error.message); } catch { /* no writable log yet */ }
  if (!mainWindow && !testing) { dialog.showErrorBox('桌面应用启动失败', error.message); allowQuit = true; app.exit(1); return; }
  if (testing) { await manager.stop().catch(console.error); app.exit(1); }
  else manager.update({ phase: 'error', message: error.message });
}

if (!testing && !app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { mainWindow.restore(); mainWindow.focus(); } });
  app.on('before-quit', (event) => { if (!allowQuit) { event.preventDefault(); void requestQuit(); } });
  app.on('window-all-closed', () => { if (!allowQuit) void requestQuit(); });
  app.whenReady().then(async () => {
    app.setAppUserModelId('com.comfycanvas.desktop');
    // Local minidumps only. Never upload process memory or attach model credentials.
    if (!testing) {
      try { crashReporter.start({ uploadToServer: false, compress: true }); }
      catch (error) { manager.log(`本地崩溃记录未能启用：${error.message}`); }
    }
    app.on('child-process-gone', (_event, details) => {
      if (!quitting && details.reason !== 'clean-exit') manager.log(`子进程异常：${JSON.stringify({ type: details.type, reason: details.reason, exitCode: details.exitCode, name: details.name })}`);
    });
    if (!testing || isDistributionTest) {
      application = createApplication({ runtimeRoot, userData: app.getPath('userData') });
      manager.root = application.runtimeRoot;
      manager.env = application.env;
      themeFile = path.join(application.userData, 'theme.json');
      theme = readPersistedTheme(themeFile) || theme;
      let lastLog = '';
      manager.on('change', (state) => {
        const message = state.logs.at(-1);
        if (message && message !== lastLog) { lastLog = message; try { application.log(message); } catch { /* disk failures must not crash */ } }
      });
      application.log(`启动桌面端 ${app.getVersion()} (${app.isPackaged ? 'installed' : 'development'})`);
    }
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    await configureContentSession();
    registerIPC();
    await createWindow();
    if (testing) await runSmokeTest();
    else await connect();
  }).catch(fail);
}
