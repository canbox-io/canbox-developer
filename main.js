/**
 * canbox-developer — 主进程入口
 *
 * 标准 Electron APP，通过 canbox-core 注入启动：
 *   electron -r canbox-core/injection.js canbox-developer/ --app-id=canbox-developer
 *
 * 注册 developer 专用 IPC handlers（脚手架创建、源码目录调试启动、打包发布）。
 */

if (process.env.NODE_ENV === 'development') {
    process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const taskbar = require('./lib/taskbar');

// 在窗口创建前设置 AppUserModelID，保证任务栏分组与固定项能关联到本 APP。
// 该 API 仅 Windows 有效（canbox-core/env.js 已按 appId 设置过，这里用于不经 injection 直接启动的场景），
// 非 Windows 平台显式跳过，避免依赖“其它平台为 no-op”这一实现细节。
if (process.platform === 'win32') {
    app.setAppUserModelId(taskbar.appUserModelId());
}

// 获取 canbox-core 注入的环境信息（injection.js 通过 -r 预加载时挂到 global）
const env = global.__CANBOX_ENV__;
const USERS_PATH = env.usersPath;
// canbox-core 根目录路径（用于 require store 等模块）
const CORE_PATH = global.__CANBOX_CORE_PATH__;
const { createNativeMeta, createWebMeta, writeCanboxMeta, readCanboxMeta } = require(path.join(CORE_PATH, 'lib', 'canbox-meta'));

/**
 * 获取 canbox-core 注入的 logger（log4js），写入 {usersPath}/logs/canbox.log
 * 若 logger 未初始化（injection.js 的 logger.init() 在 app.whenReady() 之后异步执行），降级为 console
 * 注意：不在模块加载时获取，而是每次使用时动态获取
 */
function _getLogger() {
    try {
        const loggerModule = require(path.join(CORE_PATH, 'lib', 'logger'));
        return loggerModule.get() || console;
    } catch (_) {
        return console;
    }
}
const logger = {
    info: (...args) => _getLogger().info(...args),
    error: (...args) => _getLogger().error(...args)
};

let mainWindow = null;

// 活跃的流水线构建任务：taskId → { stop, startTime, logs[], currentStep, currentStepName, appId, sourceDir }
const activeTasks = new Map();

// ====== Developer 专用 IPC Handlers ======

/**
 * 获取 canbox-core 的 injection.js 路径
 * 直接从全局变量读取（injection.js 启动时挂载）
 */
function getCoreInjectionPath() {
    const corePath = global.__CANBOX_CORE_PATH__;
    if (!corePath) {
        throw new Error('canbox-core path not found (global.__CANBOX_CORE_PATH__ not set)');
    }
    return path.join(corePath, 'injection.js');
}

/**
 * 启动源码目录中的 APP 进行调试
 * @param {string} sourceDir - APP 源码目录（含 package.json）
 * @returns {Promise<{success: boolean, error?: string}>}
 */
ipcMain.handle('developer.apps.launch', async (_e, sourceDir) => {
    if (!fs.existsSync(sourceDir)) {
        return { success: false, error: 'Source directory not found' };
    }

    const pkgPath = path.join(sourceDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return { success: false, error: 'package.json not found in source directory' };
    }

    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        const appId = pkg.name;
        if (!appId) {
            return { success: false, error: 'package.json must have a "name" field' };
        }

        const coreInjection = getCoreInjectionPath();

        const args = ['-r', coreInjection, sourceDir, `--app-id=${appId}`, '--no-sandbox'];
        const env = { ...process.env, NODE_ENV: 'development' };

        logger.info('[launch] developer.apps.launch: execPath=%s args=%s NODE_ENV=%s appId=%s',
            process.execPath, JSON.stringify(args), env.NODE_ENV, appId);

        const child = spawn(process.execPath, args, {
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });

        let launchError = null;
        let earlyExit = false;

        // 转发子进程 stdout/stderr 到 logger（与 developer 终端同步）
        child.stdout.on('data', (data) => {
            logger.info('[launch] [%s] %s', appId, data.toString().trim());
        });
        child.stderr.on('data', (data) => {
            logger.error('[launch] [%s] %s', appId, data.toString().trim());
        });
        child.on('error', (err) => {
            logger.error('[launch] [%s] 进程启动失败: %s', appId, err.stack || err.message);
            launchError = err;
        });
        child.on('exit', (code, signal) => {
            logger.info('[launch] [%s] 进程退出, code=%s signal=%s', appId, code, signal);
            // 如果在等待期内退出，标记为早期退出
            earlyExit = true;
        });

        // 等待 2 秒确认进程是否存活
        await new Promise(resolve => setTimeout(resolve, 2000));

        if (earlyExit) {
            return { success: false, error: `APP 进程启动后立即退出（请查看 {usersPath}/logs/canbox.log 排查）` };
        }
        if (launchError) {
            return { success: false, error: launchError.message };
        }

        child.unref();

        return { success: true, appId };
    } catch (e) {
        logger.error('[launch] developer.apps.launch: exception: %s', e.stack || e.message);
        return { success: false, error: e.message };
    }
});

/**
 * 发布 APP：弹出模式选择对话框
 *   0 = 完整构建（自动 install → build → dist → zip）
 *   1 = 仅打包（手动选择已有构建产物目录）
 *   2 = 取消
 * 完整构建返回 taskId，前端需订阅 developer:buildProgress 来跟踪进度
 * 仅打包返回 zip 路径（与原行为一致）
 * @param {string} sourceDir - APP 源码目录
 */
ipcMain.handle('developer.apps.publish', async (_e, sourceDir) => {
    logger.info('[publish] developer.apps.publish: start, sourceDir=%s', sourceDir);

    const { response } = await dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
        type: 'question',
        title: '打包分发',
        message: '选择打包模式',
        detail: '完整构建将自动执行 install → build → dist → zip，首次可能较慢。仅打包则手动选择已有构建产物目录。',
        buttons: ['完整构建', '仅打包', '取消'],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
    });

    // 2 = 取消
    if (response === 2) {
        logger.info('[publish] canceled by user');
        return { success: false, canceled: true };
    }

    // 0 = 完整构建
    if (response === 0) {
        // 先快速探测一下，提前发现"没 dist 脚本"的情况
        const { detectPipelineConfig } = require(path.join(__dirname, 'scripts', 'canbox-publish.js'));
        const config = detectPipelineConfig(sourceDir);
        if (!config.success) {
            // 降级为"仅打包"，提示原因
            const fallback = await dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
                type: 'warning',
                title: '完整构建不可用',
                message: `无法自动构建：${config.error}`,
                detail: '将自动切换为「仅打包」模式，请手动选择构建产物目录。',
                buttons: ['手动选择', '取消'],
                defaultId: 0,
                cancelId: 1,
            });
            if (fallback.response !== 0) return { success: false, canceled: true };
            return runManualPack(sourceDir);
        }
        if (!config.distScript) {
            const fallback = await dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
                type: 'warning',
                title: '完整构建不可用',
                message: '该项目的 package.json 中没有 Electron 打包脚本（dist / package / make 等）',
                detail: '将自动切换为「仅打包」模式，请先手动执行 npm run dist，然后选择构建产物目录。',
                buttons: ['手动选择', '取消'],
                defaultId: 0,
                cancelId: 1,
            });
            if (fallback.response !== 0) return { success: false, canceled: true };
            return runManualPack(sourceDir);
        }
        // 启动完整构建流水线
        logger.info('[publish] starting full build pipeline for %s', sourceDir);
        const task = startPipeline(sourceDir);
        return { success: true, mode: 'fullbuild', taskId: task.taskId };
    }

    // 1 = 仅打包（手动选目录）
    return runManualPack(sourceDir);
});

/**
 * 仅打包模式：弹目录选择对话框 + packCanboxZip
 * 从原 publish handler 抽出，供完整构建不可用时降级调用
 */
async function runManualPack(sourceDir) {
    // 弹出目录选择对话框，选构建产物目录（含 app.asar 的目录）
    const result = await dialog.showOpenDialog({
        title: '打包分发：请选择包含 app.asar 的资源目录（通常为 dist/xxx-unpacked/resources/）',
        defaultPath: sourceDir,
        properties: ['openDirectory']
    });
    if (result.canceled || result.filePaths.length === 0) {
        logger.info('[publish] manual pack: dialog canceled');
        return { success: false, canceled: true };
    }

    const resourcesDir = result.filePaths[0];
    logger.info('[publish] manual pack: resourcesDir=%s', resourcesDir);

    // 调用共享模块打包（与 CLI canbox-publish.js 共用同一逻辑）
    try {
        const { packCanboxZip } = require(path.join(__dirname, 'scripts', 'canbox-publish.js'));
        const r = packCanboxZip(sourceDir, resourcesDir);
        if (r.success) {
            logger.info('[publish] manual pack: success, path=%s', r.path);
        } else {
            logger.error('[publish] manual pack: failed, error=%s', r.error);
        }
        return r;
    } catch (e) {
        logger.error('[publish] manual pack: exception: %s', e.stack || e.message);
        return { success: false, error: e.message };
    }
}

/**
 * 启动完整构建流水线（runPipeline），并广播进度到渲染层
 * @param {string} sourceDir - APP 源码目录
 * @returns {{ taskId: string }}
 */
function startPipeline(sourceDir) {
    const { runPipeline } = require(path.join(__dirname, 'scripts', 'canbox-publish.js'));
    const pkgPath = path.join(sourceDir, 'package.json');
    let appId = path.basename(sourceDir);
    try {
        appId = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).name || appId;
    } catch (_) {}

    const startTime = Date.now();
    // 提前生成 taskId：必须在 runPipeline 调用前声明，否则 callbacks 里引用 taskId 会触发 TDZ
    const taskId = `pipeline-${appId}-${Date.now()}`;
    const taskMeta = {
        startTime,
        sourceDir,
        appId,
        logs: [],
        currentStep: 0,
        currentStepName: '',
        status: 'running', // running | success | failed | stopped
        zipPath: null,
        error: null,
    };

    const send = (payload) => {
        BrowserWindow.getAllWindows().forEach(win => {
            if (!win.isDestroyed()) win.webContents.send('developer:buildProgress', payload);
        });
    };

    const { stop } = runPipeline(sourceDir, {
        taskId,
        callbacks: {
            onStepStart: ({ step, name }) => {
                taskMeta.currentStep = step;
                taskMeta.currentStepName = name;
                send({ taskId, type: 'step', data: { step, name } });
            },
            onStepEnd: ({ step, name, duration }) => {
                send({ taskId, type: 'stepDone', data: { step, name, duration } });
            },
            onLog: ({ text, stream }) => {
                taskMeta.logs.push({ text, stream, time: Date.now() });
                // 限制内存中的日志条数（前端只存最近 2000 行，超出只广播不存内存）
                if (taskMeta.logs.length > 2000) taskMeta.logs.shift();
                send({ taskId, type: 'log', data: { text, stream } });
            },
            onDone: ({ success, zipPath, error, stopped, logs, duration }) => {
                taskMeta.status = stopped ? 'stopped' : (success ? 'success' : 'failed');
                taskMeta.zipPath = zipPath || null;
                taskMeta.error = error || null;
                const doneType = stopped ? 'stopped' : (success ? 'done' : 'failed');
                send({
                    taskId,
                    type: doneType,
                    data: {
                        success,
                        stopped,
                        zipPath,
                        error,
                        duration,
                        sourceDir,
                        appId,
                    },
                });
                // 清理任务记录（延迟 60 秒，让前端有足够时间拉取最终状态）
                setTimeout(() => {
                    activeTasks.delete(taskId);
                    logger.info('[pipeline] task %s cleaned up', taskId);
                }, 60000);
            },
        },
    });

    activeTasks.set(taskId, { stop, ...taskMeta });
    logger.info('[pipeline] task started: %s (app=%s)', taskId, appId);
    send({ taskId, type: 'started', data: { sourceDir, appId, startTime } });

    return { taskId };
}

// ====== 流水线 IPC Handlers ======

/**
 * 停止正在执行的流水线任务
 */
ipcMain.handle('developer.pipeline.stop', async (_e, taskId) => {
    const task = activeTasks.get(taskId);
    if (!task) {
        return { success: false, error: '任务不存在或已结束' };
    }
    if (task.status !== 'running') {
        return { success: false, error: `任务状态为 ${task.status}，无法停止` };
    }
    logger.info('[pipeline] stopping task %s', taskId);
    task.stop();
    return { success: true };
});

/**
 * 查询流水线任务当前状态（含已累积的日志）
 */
ipcMain.handle('developer.pipeline.status', async (_e, taskId) => {
    const task = activeTasks.get(taskId);
    if (!task) {
        return { success: false, error: '任务不存在或已结束' };
    }
    return {
        success: true,
        status: {
            taskId,
            startTime: task.startTime,
            sourceDir: task.sourceDir,
            appId: task.appId,
            currentStep: task.currentStep,
            currentStepName: task.currentStepName,
            status: task.status,
            zipPath: task.zipPath,
            error: task.error,
            logs: task.logs,
        },
    };
});

/**
 * 骨架默认图标目录（随 developer 一起分发）
 */
const DEFAULT_APP_ICON_DIR = path.join(__dirname, 'assets', 'default-app');

/**
 * 将骨架默认图标复制到新创建的 APP 工程目录
 * @param {string} targetDir - APP 工程目录
 */
function copyDefaultAppIcons(targetDir) {
    if (!fs.existsSync(DEFAULT_APP_ICON_DIR)) return;
    const iconFiles = ['logo.svg', 'logo.png', 'icons/48.png', 'icons/128.png', 'icons/256.png', 'icons/512.png'];
    iconFiles.forEach((relPath) => {
        const source = path.join(DEFAULT_APP_ICON_DIR, relPath);
        if (!fs.existsSync(source)) return;
        const dest = path.join(targetDir, relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(source, dest);
    });
}

/**
 * 从模板创建新 APP 项目骨架
 * 所选 targetDir 即工程目录，工程文件直接写入该目录（目录需为空）
 * @param {string} targetDir - 工程目录
 * @param {object} options - { name, displayName, description, author, template, settingsMode, electronRange, category }
 * @returns {Promise<{success: boolean, sourceDir?: string, appId?: string, code?: string, error?: string}>}
 */
ipcMain.handle('developer.scaffold.create', async (_e, targetDir, options) => {
    const { name, description, author, template, settingsMode } = options;
    // 展示名非必填；缺省时由 scaffold 回退为 name
    const displayName = typeof options.displayName === 'string' ? options.displayName.trim() : '';

    if (!name) {
        return { success: false, code: 'NAME_REQUIRED', error: 'APP name is required' };
    }
    const { buildScaffold, isValidAppName } = require(path.join(__dirname, 'scripts', 'scaffold'));
    if (!isValidAppName(name)) {
        return { success: false, code: 'INVALID_NAME', error: 'APP name contains invalid characters' };
    }
    if (!targetDir) {
        return { success: false, code: 'DIR_REQUIRED', error: 'Project directory is required' };
    }

    try {
        // 目标目录即工程目录：已存在的非空目录直接拒绝，避免覆盖用户已有文件
        if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
            return { success: false, code: 'DIR_NOT_EMPTY', error: 'Target directory is not empty' };
        }

        // options.electronRange 优先，默认用当前 builtin electron 版本（锁死，不带 ^）
        const electronRange = options.electronRange || process.versions.electron;
        const { files } = buildScaffold({
            name,
            displayName,
            description,
            author,
            template,
            settingsMode,
            injectionPath: getCoreInjectionPath(),
            electronRange
        });

        Object.keys(files).forEach((relPath) => {
            const fullPath = path.join(targetDir, relPath);
            fs.mkdirSync(path.dirname(fullPath), { recursive: true });
            fs.writeFileSync(fullPath, files[relPath]);
        });

        // 预置默认 APP 图标（开发者可随时替换）
        copyDefaultAppIcons(targetDir);

        // 创建 .canbox-app（canbox 平台配置，JSON 格式）
        const meta = createNativeMeta(electronRange);
        // 分类归一（非法或缺省归 other）
        const { normalizeCategory } = require(path.join(CORE_PATH, 'lib', 'category'));
        meta.category = normalizeCategory(options.category);
        writeCanboxMeta(targetDir, meta);

        logger.info('[scaffold] developer.scaffold.create: created dir=%s template=%s settingsMode=%s appId=%s',
            targetDir, template || 'vue3-js', settingsMode || 'view', name);

        return { success: true, sourceDir: targetDir, appId: name };
    } catch (e) {
        logger.error('[scaffold] developer.scaffold.create: failed: %s', e.stack || e.message);
        return { success: false, error: e.message };
    }
});

// ====== 开发项目管理（通过 core store 持久化到 data/canbox-developer/store/） ======

/**
 * 获取 devApps store（黑盒式，appId=canbox-developer 自动路由）
 */
function getDevAppsStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-developer', 'devApps', path.join(USERS_PATH, 'data'));
}

/**
 * 获取 developer settings store（黑盒式，appId=canbox-developer 自动路由）
 */
function getSettingsStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-developer', 'settings', path.join(USERS_PATH, 'data'));
}

/**
 * 工程目录规范化：作为开发项目的唯一主键
 * 存在的目录优先取 realpath（消除软链接差异），目录已不存在时退回 resolve 结果，
 * 这样目录被删除后重新出现仍能命中同一条记录。
 * @param {string} sourceDir - APP 源码目录
 * @returns {string} 规范化后的绝对路径
 */
function normalizeSourceDir(sourceDir) {
    if (!sourceDir) return '';
    const resolved = path.resolve(sourceDir);
    try {
        return fs.realpathSync.native(resolved);
    } catch (e) {
        // 目录已不存在时 realpath 会失败，保留 resolve 结果
        return resolved;
    }
}

// 项目元数据读取状态
const APP_STATUS_OK = 'ok';
const APP_STATUS_MISSING_DIR = 'missing-dir';
const APP_STATUS_MISSING_PACKAGE = 'missing-package';
const APP_STATUS_INVALID_JSON = 'invalid-json';

// 上次成功读取的元数据（内存态）：目录被删除或 package.json 短暂不可读时继续展示
const lastGoodInfo = new Map();

/**
 * 从 package.json 实时读取 APP 元数据，并区分失败原因
 * store 只存结构性数据（sourceDir/addedAt），元数据每次实时读
 * @param {string} sourceDir - APP 源码目录
 * @returns {{status: string, info: object|null}} 状态与元数据；失败时 info 为 null
 */
function readAppInfo(sourceDir) {
    let stat = null;
    try {
        stat = fs.statSync(sourceDir);
    } catch (e) {
        stat = null;
    }
    if (!stat || !stat.isDirectory()) {
        return { status: APP_STATUS_MISSING_DIR, info: null };
    }

    const pkgPath = path.join(sourceDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return { status: APP_STATUS_MISSING_PACKAGE, info: null };
    }

    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    } catch (e) {
        return { status: APP_STATUS_INVALID_JSON, info: null };
    }

    return {
        status: APP_STATUS_OK,
        info: {
            appId: pkg.name,
            name: pkg.displayName || pkg.name || '',
            version: pkg.version || '0.0.0',
            description: pkg.description || '',
            author: pkg.author || '',
            sourceDir,
            logo: detectLogo(sourceDir, pkg),
            keywords: pkg.keywords || [],
            platforms: pkg.platforms || [],
        }
    };
}

/**
 * 读取开发项目记录（结构性数据），按 sourceDir 归一化并去重
 * 兼容旧记录：早期版本以 appId 为主键并快照 appId 字段，这里统一迁移为 { sourceDir, addedAt }
 * @returns {Array<{sourceDir: string, addedAt: number}>}
 */
function loadRecords() {
    const devApps = getDevAppsStore();
    const raw = devApps.get('list') || [];
    const seen = new Set();
    const records = [];
    let changed = false;

    for (const item of raw) {
        if (!item || !item.sourceDir) {
            changed = true;
            continue;
        }
        const sourceDir = normalizeSourceDir(item.sourceDir);
        if (seen.has(sourceDir)) {
            changed = true;
            continue;
        }
        seen.add(sourceDir);
        if (sourceDir !== item.sourceDir || item.appId !== undefined) changed = true;
        records.push({ sourceDir, addedAt: item.addedAt || Date.now() });
    }

    if (changed) devApps.set('list', records);
    return records;
}

/**
 * 把最新项目列表同步到元数据监听器
 * 变化后通知渲染进程重新拉取列表（数据仍由 list 实时读取，监听只负责失效通知）
 * @param {Array<{sourceDir: string}>} records - 开发项目记录
 */
function syncAppsWatcher(records) {
    const watcher = require(path.join(__dirname, 'scripts', 'apps-watcher'));
    watcher.sync(records, () => {
        BrowserWindow.getAllWindows().forEach(win => {
            if (!win.isDestroyed()) win.webContents.send('developer:appsChanged');
        });
    });
}

/**
 * 选择 package.json 文件，加入开发项目列表
 * store 只存 {sourceDir, addedAt}，元数据 list 时实时读
 */
ipcMain.handle('developer.apps.add', async (_e, presetSourceDir) => {
    // presetSourceDir: 可选，由前端"选版本后重试"流程传入，跳过文件选择对话框
    let sourceDir = presetSourceDir;
    if (!sourceDir) {
        const result = await dialog.showOpenDialog({
            title: '选择 APP 的 package.json',
            filters: [{ name: 'package.json', extensions: ['json'] }],
            properties: ['openFile']
        });
        if (result.canceled || result.filePaths.length === 0) {
            return { success: false, canceled: true };
        }
        sourceDir = path.dirname(result.filePaths[0]);
    }

    try {
        const normalized = normalizeSourceDir(sourceDir);
        const { status, info } = readAppInfo(normalized);
        if (!info) {
            return {
                success: false,
                error: status === APP_STATUS_INVALID_JSON ? 'package.json 解析失败' : '无法读取 package.json'
            };
        }
        if (!info.appId) {
            return { success: false, error: 'package.json 必须有 name 字段' };
        }

        // 检查 .canbox-app 是否存在且 electron.range 有效
        // 不满足时返回结构化错误，让前端弹窗让用户选版本并写入
        const meta = readCanboxMeta(normalized);
        if (!meta || !meta.electron || !meta.electron.range) {
            return {
                success: false,
                code: 'ELECTRON_RANGE_REQUIRED',
                sourceDir: normalized,
                appId: info.appId,
                appInfo: info
            };
        }

        const records = loadRecords();

        // 以工程目录为唯一主键去重：改 name 不会产生重复记录
        if (records.some(item => item.sourceDir === normalized)) {
            return { success: false, code: 'APP_ALREADY_ADDED', error: '该 APP 已在开发列表中' };
        }

        // 只存结构性数据
        const record = {
            sourceDir: normalized,
            addedAt: Date.now()
        };
        records.push(record);
        getDevAppsStore().set('list', records);
        syncAppsWatcher(records);

        // 返回时合并元数据
        return { success: true, app: { ...record, status: APP_STATUS_OK, ...info } };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

/**
 * 查询 canbox 纳入白名单的 electron 版本列表（供前端下拉选择）
 * 返回版本号数组，按降序排列
 */
ipcMain.handle('developer.electron.listAllowed', async () => {
    try {
        const { ALLOWED_ELECTRON } = require(path.join(CORE_PATH, 'lib', 'electron-selector'));
        const versions = Object.keys(ALLOWED_ELECTRON).sort((a, b) => {
            const pa = a.split('.').map(Number);
            const pb = b.split('.').map(Number);
            for (let i = 0; i < 3; i++) {
                if (pa[i] !== pb[i]) return pb[i] - pa[i];
            }
            return 0;
        });
        return { success: true, versions };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

/**
 * 为 APP 写入 .canbox-app（添加已有 APP 时，缺失 .canbox-app 由前端弹窗选版本后调用）
 * @param {string} sourceDir - APP 源码目录
 * @param {string} electronRange - electron 版本范围（如 '42.5.1'）
 * @param {string} [type='native'] - APP 类型，native | web
 */
ipcMain.handle('developer.apps.writeCanboxMeta', async (_e, sourceDir, electronRange, type, category) => {
    try {
        if (!sourceDir || !electronRange) {
            return { success: false, error: 'sourceDir 和 electronRange 必填' };
        }
        const { normalizeCategory } = require(path.join(CORE_PATH, 'lib', 'category'));
        const meta = type === 'web'
            ? createWebMeta(electronRange, null)
            : createNativeMeta(electronRange);
        meta.category = normalizeCategory(category);
        writeCanboxMeta(sourceDir, meta);
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

/**
 * 探测 APP 的 logo 并读取为 base64 data URI
 * 优先 package.json 的 logo 字段，其次自动探测常见图标文件
 * @param {string} sourceDir - APP 源码目录
 * @param {object} pkg - package.json 内容
 * @returns {string} logo 的 data URI，找不到返回空字符串
 */
function detectLogo(sourceDir, pkg) {
    const logoCandidates = pkg && pkg.logo
        ? [pkg.logo]
        : ['logo.png', 'logo.svg', 'icon.png', 'favicon.png', 'logo.jpg'];
    for (const candidate of logoCandidates) {
        const candidatePath = path.join(sourceDir, candidate);
        if (fs.existsSync(candidatePath)) {
            try {
                const ext = path.extname(candidate).slice(1).toLowerCase();
                const mimeMap = { png: 'image/png', svg: 'image/svg+xml', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif' };
                const mime = mimeMap[ext] || 'image/png';
                const buf = fs.readFileSync(candidatePath);
                return `data:${mime};base64,${buf.toString('base64')}`;
            } catch (e) {
                // 读取失败，继续尝试下一个
            }
        }
    }
    return '';
}

/**
 * 列出所有开发项目
 * 从 store 读结构性数据（sourceDir/addedAt），实时从 package.json 读元数据
 * 目录丢失 / package.json 缺失或不可解析时返回 status，并优先展示上次成功读取的元数据
 */
ipcMain.handle('developer.apps.list', async () => {
    const records = loadRecords();

    const result = records.map((record) => {
        const { status, info } = readAppInfo(record.sourceDir);
        if (info) {
            lastGoodInfo.set(record.sourceDir, info);
            return { ...record, status: APP_STATUS_OK, ...info };
        }

        const cached = lastGoodInfo.get(record.sourceDir) || {};
        return {
            ...record,
            status,
            appId: cached.appId || '',
            name: cached.name || path.basename(record.sourceDir),
            version: cached.version || '',
            description: cached.description || '',
            author: cached.author || '',
            logo: cached.logo || '',
            keywords: cached.keywords || [],
            platforms: cached.platforms || []
        };
    });

    syncAppsWatcher(records);
    return result;
});

/**
 * 从开发列表中移除（不删源码，只删记录）
 * @param {string} sourceDir - 工程目录（唯一主键）
 */
ipcMain.handle('developer.apps.remove', async (_e, sourceDir) => {
    const target = normalizeSourceDir(sourceDir);
    const records = loadRecords().filter(item => item.sourceDir !== target);
    getDevAppsStore().set('list', records);
    lastGoodInfo.delete(target);
    syncAppsWatcher(records);
    return { success: true };
});

/**
 * 重新定位：把已有记录指向新选择的 package.json 所在目录
 * 用于工程被移动、或整目录删除后重建的场景，保留原 addedAt
 * @param {string} oldSourceDir - 原工程目录
 * @param {string} [presetNewDir] - 由前端"选版本后重试"流程传入，跳过文件选择对话框
 */
ipcMain.handle('developer.apps.relocate', async (_e, oldSourceDir, presetNewDir) => {
    let newDir = presetNewDir;
    if (!newDir) {
        const result = await dialog.showOpenDialog({
            title: '重新选择该工程的 package.json',
            defaultPath: normalizeSourceDir(oldSourceDir),
            filters: [{ name: 'package.json', extensions: ['json'] }],
            properties: ['openFile']
        });
        if (result.canceled || result.filePaths.length === 0) {
            return { success: false, canceled: true };
        }
        newDir = path.dirname(result.filePaths[0]);
    }

    try {
        const oldDir = normalizeSourceDir(oldSourceDir);
        const normalized = normalizeSourceDir(newDir);
        const { status, info } = readAppInfo(normalized);
        if (!info) {
            return {
                success: false,
                error: status === APP_STATUS_INVALID_JSON ? 'package.json 解析失败' : '无法读取 package.json'
            };
        }
        if (!info.appId) {
            return { success: false, error: 'package.json 必须有 name 字段' };
        }

        // 缺失 .canbox-app 时复用前端"选版本并写入"流程
        const meta = readCanboxMeta(normalized);
        if (!meta || !meta.electron || !meta.electron.range) {
            return {
                success: false,
                code: 'ELECTRON_RANGE_REQUIRED',
                sourceDir: normalized,
                appId: info.appId,
                appInfo: info
            };
        }

        const records = loadRecords();
        const index = records.findIndex(item => item.sourceDir === oldDir);
        if (index < 0) {
            return { success: false, error: '该工程已不在开发列表中' };
        }
        if (normalized !== oldDir && records.some(item => item.sourceDir === normalized)) {
            return { success: false, code: 'APP_ALREADY_ADDED', error: '该 APP 已在开发列表中' };
        }

        records[index] = { sourceDir: normalized, addedAt: records[index].addedAt };
        getDevAppsStore().set('list', records);
        lastGoodInfo.delete(oldDir);
        syncAppsWatcher(records);

        return { success: true, app: { ...records[index], status: APP_STATUS_OK, ...info } };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

/**
 * 清除 APP 运行数据（删 data/{appId}/）
 */
ipcMain.handle('developer.apps.clearData', async (_e, appId) => {
    const dataDir = path.join(USERS_PATH, 'data', appId);
    try {
        if (fs.existsSync(dataDir)) {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

/**
 * 打开 APP 数据目录
 */
ipcMain.handle('developer.apps.openDataDir', async (_e, appId) => {
    const dataDir = path.join(USERS_PATH, 'data', appId);
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }
    shell.openPath(dataDir);
    return { success: true };
});

// ====== 缩放 ======

ipcMain.handle('developer.zoom.get', async () => {
    return { success: true, factor: getSettingsStore().get('zoomFactor') || 1.0 };
});

// ====== 设置（通用 key-value，用于语言等偏好持久化）======

ipcMain.handle('developer.settings.get', async (_e, key) => {
    return getSettingsStore().get(key);
});

ipcMain.handle('developer.settings.set', async (_e, key, value) => {
    getSettingsStore().set(key, value);
    return { success: true };
});

ipcMain.handle('developer.settings.getAll', async () => {
    return getSettingsStore().store || {};
});

ipcMain.handle('developer.zoom.set', async (_e, factor) => {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(factor * 10) / 10));
    getSettingsStore().set('zoomFactor', clamped);

    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
            win.webContents.setZoomFactor(clamped);
            win.webContents.send('developer:zoomChanged', clamped);
        }
    });
    return { success: true, factor: clamped };
});

ipcMain.handle('developer.zoom.reset', async () => {
    getSettingsStore().set('zoomFactor', 1.0);

    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
            win.webContents.setZoomFactor(1.0);
            win.webContents.send('developer:zoomChanged', 1.0);
        }
    });
    return { success: true, factor: 1.0 };
});

ipcMain.handle('developer.dialog.showOpenDialog', async (_e, options) => {
    return dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), options);
});

ipcMain.handle('developer.shell.openUrl', async (_e, url) => {
    logger.info('[shell] openUrl: %s', url);
    return shell.openExternal(url);
});

// 打开本地文件/目录（用于"打开所在目录"按钮等场景）
ipcMain.handle('developer.shell.openPath', async (_e, targetPath) => {
    logger.info('[shell] openPath: %s', targetPath);
    // 不能 await：部分 Linux 桌面下 xdg-open 会拉起常驻的文件管理器服务，
    // shell.openPath 返回的 Promise 长时间不 resolve，导致 IPC 永不回复，
    // renderer 侧报 "Error invoking remote method ...: reply was never sent"
    Promise.resolve(shell.openPath(targetPath))
        .then((error) => {
            if (error) logger.error('[shell] openPath failed: %s', error);
        })
        .catch((e) => logger.error('[shell] openPath error: %s', e && e.message));
    return { success: true };
});

// ====== 窗口创建 ======

// 获取窗口状态 store（按 appId 物理隔离，黑盒式）
function getWinStateStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-developer', 'winState', path.join(USERS_PATH, 'data'));
}

// 保存窗口状态（含位置、大小、最大化、全屏）
// 节流 300ms，避免 resize/move 高频写盘
let winStateSaveTimer = null;
function saveWindowState() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (winStateSaveTimer) clearTimeout(winStateSaveTimer);
    winStateSaveTimer = setTimeout(() => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const store = getWinStateStore();
            // 最大化或全屏时只存状态，不存 bounds（否则会把巨大化的尺寸当默认值）
            const isMaximized = mainWindow.isMaximized();
            const isFullScreen = mainWindow.isFullScreen();
            const bounds = (isMaximized || isFullScreen) ? null : mainWindow.getBounds();
            store.set('state', {
                bounds,
                isMaximized,
                isFullScreen
            });
        } catch (e) {
            // 忽略保存失败
        }
    }, 300);
}

// 读取并校验上次窗口状态（多显示器边界校验，窗口在屏幕外则丢弃 x/y）
function loadWindowState() {
    const { screen } = require('electron');
    const store = getWinStateStore();
    const state = store.get('state');
    if (!state) return null;

    if (state.isMaximized || state.isFullScreen || !state.bounds) {
        return { isMaximized: !!state.isMaximized, isFullScreen: !!state.isFullScreen };
    }

    // 校验 bounds 是否在某个显示器可视范围内
    const bounds = state.bounds;
    const display = screen.getDisplayMatching(bounds);
    const visibleArea = display.workArea;
    const isVisible =
        bounds.x + bounds.width > visibleArea.x &&
        bounds.x < visibleArea.x + visibleArea.width &&
        bounds.y + bounds.height > visibleArea.y &&
        bounds.y < visibleArea.y + visibleArea.height;

    if (!isVisible) {
        // 窗口在屏幕外（如副屏已拔除），丢弃位置只保留尺寸
        return { width: bounds.width, height: bounds.height };
    }

    return {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized: false,
        isFullScreen: false
    };
}

function createWindow() {
    // 恢复上次窗口状态
    const saved = loadWindowState();
    const defaultWidth = 960;
    const defaultHeight = 680;

    mainWindow = new BrowserWindow({
        width: (saved && saved.width) || defaultWidth,
        height: (saved && saved.height) || defaultHeight,
        x: (saved && saved.x !== undefined) ? saved.x : undefined,
        y: (saved && saved.y !== undefined) ? saved.y : undefined,
        minWidth: 800,
        minHeight: 600,
        title: 'Canbox Developer',
        icon: path.join(__dirname, 'logo.png'),
        backgroundColor: '#f7f8fa',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    });

    const isDev = process.env.NODE_ENV === 'development';
    if (isDev) {
        mainWindow.loadURL('http://localhost:5102');
        mainWindow.webContents.openDevTools({ mode: 'detach' });
    } else {
        mainWindow.loadFile(path.join(__dirname, 'build', 'index.html'));
    }

    // 恢复最大化 / 全屏状态（需在窗口 show 之后才生效）
    if (saved && saved.isMaximized) {
        mainWindow.maximize();
    } else if (saved && saved.isFullScreen) {
        mainWindow.setFullScreen(true);
    }

    // 监听窗口状态变化，节流持久化（resize/move/close 都会触发）
    mainWindow.on('resize', saveWindowState);
    mainWindow.on('move', saveWindowState);
    mainWindow.on('maximize', saveWindowState);
    mainWindow.on('unmaximize', saveWindowState);
    mainWindow.on('enter-full-screen', saveWindowState);
    mainWindow.on('leave-full-screen', saveWindowState);
    mainWindow.on('close', saveWindowState);

    // 应用保存的缩放比例（dom-ready 后设置，避免闪烁）
    mainWindow.webContents.on('dom-ready', () => {
        try {
            const zoomFactor = getSettingsStore().get('zoomFactor') || 1.0;
            if (zoomFactor !== 1.0) {
                mainWindow.webContents.setZoomFactor(zoomFactor);
                logger.info('[startup] Applied zoom factor: %s', zoomFactor);
            }
        } catch (e) {
            // 忽略
        }
    });
}

ipcMain.handle('developer.appReady', () => {
    if (mainWindow && !mainWindow.isVisible()) {
        mainWindow.show();
    }
});

app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    logger.info('[startup] canbox-developer ready, version=%s electron=%s', require('./package.json').version, process.versions.electron);
    createWindow();
    // 确保任务栏固定项与进程 AppUserModelID 关联（Windows）
    taskbar.ensure();
});

app.on('window-all-closed', () => app.quit());
app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
