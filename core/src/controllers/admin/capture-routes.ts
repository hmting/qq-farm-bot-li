import type { Application, Request, Response } from 'express';
import type { AdminContext } from './context';
export {};

/**
 * 抓包登录路由（MITM 代理抓 Code）。
 *
 * 逻辑移植自旧版 Xb-Fishing/qq-farm-evolution 的 admin-capture-routes.js，
 * 按新版适配：
 * - 只走进程内嵌入模式（createCaptureCore），不走独立 HTTP 服务 / apiBase / apiToken；
 * - 开关持久化到 <dataDir>/capture/admin-config.json（新版 store 没有 capture 配置）；
 * - 面板只有一个超级管理员，flow 归属固定为 admin，不用 req.currentUser；
 * - 账号 gid 在新版 store 里存为 uin / qq（addOrUpdateAccount 白名单没有 gid / loginType）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const store = require('../../models/store');
const { addOrUpdateAccount } = store;
const { getDataDir } = require('../../config/runtime-paths');
const { createModuleLogger } = require('../../services/logger');
const { createCaptureCore } = require('../../capture');
const { createAuthRequired, getAccountList, resolveAccId } = require('./middleware');

const captureLogger = createModuleLogger('capture');

const CAPTURE_REQUEST_TIMEOUT_MS = 15_000;
const CAPTURE_FLOW_TTL_MS = 15 * 60 * 1000;
const QQ_FRIEND_COLLECTION_MAX_MS = 15_000;
const QQ_FRIEND_COLLECTION_POLL_MS = 1500;
const CAPTURE_ACCOUNT_START_DELAY_MS = 1500;
const COMPLETE_QQ_FRIEND_SOURCES = new Set([
    'gamepb.friendpb.FriendService.GetAll',
    'gamepb.friendpb.FriendService.SyncAll',
]);
const FLOW_OWNER = 'admin';
const captureFlows = new Map<string, any>();

// ---------- 抓包开关（持久化到 <dataDir>/capture/admin-config.json） ----------

function getAdminConfigPath(): string {
    return path.join(getDataDir(), 'capture', 'admin-config.json');
}

function readAdminConfig(): { enabled: boolean; autoImportQqGids: boolean } {
    try {
        const raw = JSON.parse(fs.readFileSync(getAdminConfigPath(), 'utf8'));
        return {
            enabled: raw.enabled !== false,
            autoImportQqGids: raw.autoImportQqGids !== false,
        };
    }
    catch {
        return { enabled: true, autoImportQqGids: true };
    }
}

function writeAdminConfig(next: { enabled: boolean; autoImportQqGids: boolean }): { enabled: boolean; autoImportQqGids: boolean } {
    const file = getAdminConfigPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    return next;
}

// ---------- 进程内嵌入的抓包服务核心（懒加载单例） ----------

let embeddedCaptureCore: any = null;

function getEmbeddedCaptureCore(): any {
    if (!embeddedCaptureCore) {
        embeddedCaptureCore = createCaptureCore({
            dataDir: getDataDir(),
            log: (level: string, message: string, extra?: any) => {
                try {
                    if (level === 'error') captureLogger.error(message, extra);
                    else if (level === 'warn') captureLogger.warn(message, extra);
                    else captureLogger.info(message, extra);
                }
                catch { /* 日志失败不影响抓包流程 */ }
            },
        });
    }
    return embeddedCaptureCore;
}

async function captureRequest(path: string, options: any = {}): Promise<any> {
    const core = getEmbeddedCaptureCore();
    const result = await core.handleApiRequest(
        options.method || 'GET',
        path,
        options.body,
        { sessionId: options.sessionId },
    );
    const data = result?.body || {};
    if (result?.status >= 400 || data?.ok === false) {
        const error: any = new Error(data?.error || `抓包服务请求失败（${result?.status || 500}）`);
        error.captureStatus = result?.status;
        throw error;
    }
    return data;
}

// ---------- 小工具（与旧版一致） ----------

function getCaptureBypassHosts(req: Request): string[] {
    const values = [
        (req as any)?.hostname,
        req?.headers?.['x-forwarded-host'],
        req?.headers?.host,
        req?.headers?.origin,
        req?.headers?.referer,
    ];
    const hosts: string[] = [];
    for (const value of values) {
        const raw = String(value || '').split(',')[0].trim();
        if (!raw) continue;
        try {
            const host = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname
                .replace(/^\[|\]$/g, '')
                .toLowerCase();
            if (host && !hosts.includes(host)) hosts.push(host);
        }
        catch { /* 忽略非法地址 */ }
    }
    return hosts.slice(0, 8);
}

// 嵌入 Docker 时网卡自动探测只能看到容器 IP；此时使用浏览器访问面板的地址。
function getCaptureAdvertiseHost(req: Request): string {
    const values = [
        req?.headers?.['x-forwarded-host'],
        req?.headers?.host,
        req?.headers?.origin,
        req?.headers?.referer,
        (req as any)?.hostname,
    ];
    for (const value of values) {
        const raw = String(value || '').split(',')[0].trim();
        if (!raw) continue;
        try {
            const host = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname
                .replace(/^\[|\]$/g, '')
                .toLowerCase();
            if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') return host;
        }
        catch { /* 忽略非法地址 */ }
    }
    return '';
}

function isCertificateTokenValid(flow: any, token: string): boolean {
    const expected = Buffer.from(String(flow?.certificateToken || ''), 'utf8');
    const supplied = Buffer.from(String(token || ''), 'utf8');
    return expected.length > 0
        && expected.length === supplied.length
        && crypto.timingSafeEqual(expected, supplied);
}

function mergeKnownFriendGids(existingGids: any, capturedGids: any, accountGid: any): number[] {
    const ownGid = Number(accountGid);
    return [...new Set([
        ...(Array.isArray(existingGids) ? existingGids : []).map(Number),
        ...capturedGids,
    ])].filter(
        (gid) => Number.isSafeInteger(gid) && gid > 0 && gid !== ownGid,
    );
}

function isCompleteQqFriendSource(source: string): boolean {
    return COMPLETE_QQ_FRIEND_SOURCES.has(String(source || '').trim());
}

function isSameAccountInstance(accountId: string, accountCreatedAt: any): boolean {
    const account = store.getAccounts().accounts.find(
        (item: any) => String(item.id) === String(accountId),
    );
    return !!account && String(account.createdAt || '') === String(accountCreatedAt || '');
}

function findDuplicateCapturedAccount(accounts: any[], flow: any, excludedAccountId = ''): any {
    const code = String(flow?.code || '').trim();
    const gid = String(flow?.accountGid || '').trim();
    const platform = flow?.platform === 'wx' ? 'wx' : 'qq';
    return (Array.isArray(accounts) ? accounts : []).find((account: any) => {
        if (String(account?.id || '') === String(excludedAccountId || '')) return false;
        if ((account?.platform === 'wx' ? 'wx' : 'qq') !== platform) return false;
        return (code && String(account?.code || '').trim() === code)
            || (gid && (String(account?.uin || '').trim() === gid || String(account?.qq || '').trim() === gid));
    }) || null;
}

function addCapturedValues(flow: any, snapshot: any): void {
    const data = snapshot?.data || snapshot?.state || snapshot;
    if (!data || typeof data !== 'object') return;
    const channel = data.channels?.[flow.platform];
    const entries = Array.isArray(channel?.codes) ? channel.codes : [];
    const codeEntry = entries.find((item: any) => String(item?.code || '').trim());
    const gidEntry = entries.find((item: any) => String(item?.gid || '').trim());
    const openIdEntry = entries.find((item: any) => String(item?.openid || item?.open_id || '').trim());
    if (!flow.code && codeEntry) flow.code = String(codeEntry.code).trim();
    if (!flow.accountGid && gidEntry) flow.accountGid = String(gidEntry.gid).trim();
    if (!flow.openId && openIdEntry) {
        flow.openId = String(openIdEntry.openid || openIdEntry.open_id).trim();
    }

    const friends = Array.isArray(data.friends?.items) ? data.friends.items : [];
    for (const friend of friends) {
        const gid = Number(friend?.gid);
        if (Number.isSafeInteger(gid) && gid > 0) flow.friendGids.add(gid);
    }
    const friendSource = String(data.friends?.source || '').trim();
    if (friendSource) flow.friendSource = friendSource;
    if (isCompleteQqFriendSource(friendSource)) flow.friendListComplete = true;

    flow.publicInfo = data.publicInfo || flow.publicInfo;
    flow.proxy = data.proxy || flow.proxy;
    flow.captureStatus = channel?.status || flow.captureStatus;
    flow.updatedAt = Date.now();
}

async function refreshFlow(flow: any): Promise<any> {
    const snapshot = await captureRequest(
        `/api/sessions/${encodeURIComponent(flow.remoteSessionId)}/state`,
        { sessionId: flow.remoteSessionId },
    );
    addCapturedValues(flow, snapshot);
    return flow;
}

function serializeFlow(flow: any): any {
    const autoStopSec = Number(flow.publicInfo?.mitmProxyAutoStopSec) || 0;
    const startedAt = Date.parse(flow.proxy?.startedAt || '');
    const elapsedSec = Number.isFinite(startedAt) ? Math.floor((Date.now() - startedAt) / 1000) : 0;
    return {
        id: flow.id,
        platform: flow.platform,
        codeCaptured: !!flow.code,
        accountGid: flow.accountGid,
        friendCount: flow.friendGids.size,
        captureStatus: flow.captureStatus,
        proxy: {
            running: flow.proxy?.running === true,
            status: String(flow.proxy?.status || ''),
            error: String(flow.proxy?.error || ''),
        },
        publicInfo: {
            host: String(flow.publicInfo?.host || ''),
            addresses: Array.isArray(flow.publicInfo?.addresses) ? flow.publicInfo.addresses : [],
            mitmPort: Number(flow.publicInfo?.mitmPort) || 0,
            mitmProxyAutoStopSec: autoStopSec,
            remainingSec: autoStopSec ? Math.max(0, autoStopSec - elapsedSec) : 0,
            certificateUrl: `/api/public/capture-certificate/${encodeURIComponent(flow.id)}/${encodeURIComponent(flow.certificateToken)}`,
        },
        completed: flow.completed === true,
        result: flow.result || null,
    };
}

async function stopRemoteFlow(flow: any): Promise<boolean> {
    let lastError: any = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
            await captureRequest(
                `/api/sessions/${encodeURIComponent(flow.remoteSessionId)}`,
                { method: 'DELETE', sessionId: flow.remoteSessionId },
            );
            return true;
        }
        catch (error) {
            lastError = error;
        }

        try {
            await captureRequest('/api/capture/stop', {
                method: 'POST',
                sessionId: flow.remoteSessionId,
                body: {},
            });
            return true;
        }
        catch (error) {
            lastError = error;
        }

        if (attempt < 3) await waitForNextCollectionPoll(attempt * 500);
    }
    throw lastError || new Error('抓包服务代理释放失败');
}

function scheduleRemoteStop(flow: any, delayMs = 5000): void {
    const timer = setTimeout(() => {
        void stopRemoteFlow(flow).catch((error: any) => {
            captureLogger.warn('抓包服务代理释放失败', {
                owner: flow.owner,
                remoteSessionId: flow.remoteSessionId,
                error: error.message,
            });
        });
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
}

function waitForNextCollectionPoll(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
    });
}

async function collectQqFriendGids(options: any): Promise<number> {
    const {
        flow,
        accountId,
        accountCreatedAt,
        refresh = refreshFlow,
        stop = stopRemoteFlow,
        wait = waitForNextCollectionPoll,
        now = Date.now,
        maxWaitMs = QQ_FRIEND_COLLECTION_MAX_MS,
        pollMs = QQ_FRIEND_COLLECTION_POLL_MS,
        afterStop,
    } = options;
    const ctx = options.ctx;
    const deadline = now() + maxWaitMs;
    let lastRefreshError: any = null;

    try {
        while (!flow.cancelled && now() < deadline) {
            if (!isSameAccountInstance(accountId, accountCreatedAt)) {
                flow.cancelled = true;
                captureLogger.info('账号已删除或替换，停止旧的好友 GID 后台同步', {
                    owner: flow.owner,
                    accountId,
                });
                return 0;
            }
            if (flow.friendListComplete) break;

            try {
                await refresh(flow);
                lastRefreshError = null;
            }
            catch (error) {
                lastRefreshError = error;
            }
            if (flow.friendListComplete) break;

            const remainingMs = deadline - now();
            if (remainingMs > 0) await wait(Math.min(pollMs, remainingMs));
        }

        if (flow.cancelled || !isSameAccountInstance(accountId, accountCreatedAt)) return 0;
        const knownGids = store.getKnownFriendGids(accountId);
        const gids = mergeKnownFriendGids(knownGids, flow.friendGids, flow.accountGid);
        const previousGids = new Set(knownGids.map(Number));
        const importedFriendCount = gids.filter((gid: number) => !previousGids.has(gid)).length;
        if (importedFriendCount > 0) {
            store.setKnownFriendGids(accountId, gids);
            if (ctx?.provider && typeof ctx.provider.broadcastConfig === 'function') {
                ctx.provider.broadcastConfig(accountId);
            }
        }
        if (flow.result) flow.result.importedFriendCount = importedFriendCount;
        captureLogger.info('抓包登录好友 GID 后台同步完成', {
            owner: flow.owner,
            accountId,
            capturedFriendCount: flow.friendGids.size,
            importedFriendCount,
            friendSource: flow.friendSource || '',
            completeFriendList: flow.friendListComplete === true,
            refreshError: lastRefreshError?.message || '',
        });
        return importedFriendCount;
    }
    finally {
        await stop(flow);
        if (captureFlows.get(flow.id) === flow) captureFlows.delete(flow.id);
        if (
            typeof afterStop === 'function'
            && !flow.cancelled
            && isSameAccountInstance(accountId, accountCreatedAt)
        ) {
            await afterStop();
        }
    }
}

function scheduleQqFriendCollection(options: any): void {
    const { flow } = options;
    if (flow.friendCollectionScheduled) return;
    flow.friendCollectionScheduled = true;
    void collectQqFriendGids(options).catch((error: any) => {
        captureLogger.warn('抓包登录账号已添加，但好友 GID 后台同步失败', {
            owner: flow.owner,
            accountId: options.accountId,
            error: error.message,
        });
    });
}

function scheduleCapturedAccountStart(options: any): any {
    const {
        ctx,
        flow,
        account,
        isUpdate,
        wasRunning,
        delayMs = CAPTURE_ACCOUNT_START_DELAY_MS,
        schedule = setTimeout,
    } = options;
    const timer = schedule(async () => {
        try {
            if (isUpdate) {
                if (wasRunning) await ctx.provider.restartAccount(account.id);
            }
            else {
                await ctx.provider.startAccount(account.id);
            }
        }
        catch (error: any) {
            const startError = error.message || '账号启动失败';
            if (flow.result) flow.result.startError = startError;
            captureLogger.warn('抓包登录账号已添加，但延迟启动失败', {
                owner: flow.owner,
                accountId: account.id,
                error: startError,
            });
        }
    }, delayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return timer;
}

async function stopCaptureBeforeAccountStart(flow: any, start: () => void): Promise<void> {
    await stopRemoteFlow(flow);
    if (captureFlows.get(flow.id) === flow) captureFlows.delete(flow.id);
    start();
}

async function removeExistingOwnerFlows(owner: string): Promise<void> {
    const existing = [...captureFlows.values()].filter(
        (flow) => flow.owner === owner && !flow.completed,
    );
    for (const flow of existing) {
        await stopRemoteFlow(flow);
        captureFlows.delete(flow.id);
    }
}

async function cleanupExpiredFlows(): Promise<void> {
    const cutoff = Date.now() - CAPTURE_FLOW_TTL_MS;
    const expired = [...captureFlows.values()].filter((flow) => flow.updatedAt < cutoff);
    for (const flow of expired) {
        if (!flow.completed) await stopRemoteFlow(flow);
        captureFlows.delete(flow.id);
    }
}

function findOwnedFlow(flowId: string): any {
    const flow = captureFlows.get(String(flowId || ''));
    if (!flow || flow.owner !== FLOW_OWNER) return null;
    return flow;
}

function mountCaptureRoutes(app: Application, ctx: AdminContext): void {
    const authRequired = createAuthRequired(ctx);
    const cleanupTimer = setInterval(() => {
        void cleanupExpiredFlows().catch((error: any) => {
            captureLogger.warn('过期抓包任务清理失败', { error: error.message });
        });
    }, 60_000);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

    // 抓包开关（管理端）
    app.get('/api/admin/capture-config', authRequired, (_req: Request, res: Response) => {
        try {
            const config = readAdminConfig();
            res.json({
                ok: true,
                data: {
                    enabled: config.enabled === true,
                    embedded: true,
                    autoImportQqGids: config.autoImportQqGids !== false,
                },
            });
        }
        catch (error: any) {
            res.status(500).json({ ok: false, error: error.message });
        }
    });

    app.post('/api/admin/capture-config', authRequired, (req: Request, res: Response) => {
        try {
            const input = req.body || {};
            const current = readAdminConfig();
            const data = writeAdminConfig({
                enabled: input.enabled === undefined ? current.enabled : input.enabled === true,
                autoImportQqGids: input.autoImportQqGids === undefined
                    ? current.autoImportQqGids
                    : input.autoImportQqGids !== false,
            });
            captureLogger.warn('更新抓包登录配置', { enabled: data.enabled, autoImportQqGids: data.autoImportQqGids });
            res.json({
                ok: true,
                data: {
                    enabled: data.enabled,
                    embedded: true,
                    autoImportQqGids: data.autoImportQqGids,
                },
            });
        }
        catch (error: any) {
            res.status(400).json({ ok: false, error: error.message });
        }
    });

    // 抓包是否启用（面板用，不鉴权，只返回开关状态）
    app.get('/api/capture/config', (_req: Request, res: Response) => {
        const config = readAdminConfig();
        res.json({
            ok: true,
            data: { enabled: config.enabled === true },
        });
    });

    // 创建抓取会话并启动代理
    app.post('/api/capture/sessions', authRequired, async (req: Request, res: Response) => {
        const platform = req.body?.platform === 'wx' ? 'wx' : 'qq';
        try {
            const accountRef = String(req.body?.accountId || '').trim();
            const accountId = accountRef ? resolveAccId(ctx, accountRef) : '';
            if (accountId) {
                const existing = getAccountList(ctx).find(
                    (account: any) => String(account.id) === accountId,
                );
                if (!existing) {
                    return res.status(404).json({ ok: false, error: '目标账号不存在' });
                }
            }
            const config = readAdminConfig();
            if (!config.enabled) {
                return res.status(403).json({ ok: false, error: '抓包登录添加账号未启用' });
            }
            await removeExistingOwnerFlows(FLOW_OWNER);

            const flowId = crypto.randomBytes(18).toString('base64url');
            const remoteSessionId = crypto.randomBytes(18).toString('base64url');
            const session = await captureRequest('/api/sessions', {
                method: 'POST',
                sessionId: remoteSessionId,
                body: { sessionId: remoteSessionId },
            });
            const flow: any = {
                id: flowId,
                remoteSessionId,
                certificateToken: crypto.randomBytes(24).toString('base64url'),
                owner: FLOW_OWNER,
                accountId,
                platform,
                code: '',
                accountGid: '',
                openId: '',
                friendGids: new Set(),
                friendSource: '',
                friendListComplete: false,
                publicInfo: {},
                proxy: {},
                captureStatus: 'idle',
                completed: false,
                result: null,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            };
            addCapturedValues(flow, session);
            captureFlows.set(flowId, flow);
            try {
                const started = await captureRequest('/api/capture/start', {
                    method: 'POST',
                    sessionId: remoteSessionId,
                    body: {
                        mode: platform,
                        bypassHosts: getCaptureBypassHosts(req),
                        advertiseHost: getCaptureAdvertiseHost(req),
                    },
                    timeout: 30_000,
                });
                addCapturedValues(flow, started);
            }
            catch (error) {
                captureFlows.delete(flowId);
                await stopRemoteFlow(flow);
                throw error;
            }
            res.json({ ok: true, data: serializeFlow(flow) });
        }
        catch (error: any) {
            captureLogger.warn('启动抓包登录失败', { owner: FLOW_OWNER, platform, error: error.message });
            res.status(502).json({ ok: false, error: error.message });
        }
    });

    // 轮询抓取状态
    app.get('/api/capture/sessions/:flowId', authRequired, async (req: Request, res: Response) => {
        const flow = findOwnedFlow(String(req.params.flowId));
        if (!flow) return res.status(404).json({ ok: false, error: '抓取任务不存在或已过期' });
        try {
            if (!flow.completed) await refreshFlow(flow);
            res.json({ ok: true, data: serializeFlow(flow) });
        }
        catch (error: any) {
            res.status(502).json({ ok: false, error: error.message, data: serializeFlow(flow) });
        }
    });

    // CA 证书下载（flowId + token 鉴权，不用 admin token）
    app.get('/api/public/capture-certificate/:flowId/:token', async (req: Request, res: Response) => {
        const flow = captureFlows.get(String(req.params.flowId || ''));
        if (!flow || !isCertificateTokenValid(flow, String(req.params.token))) {
            return res.status(404).json({ ok: false, error: '证书链接不存在或已过期' });
        }
        try {
            const core = getEmbeddedCaptureCore();
            if (typeof core.getCaCertDer !== 'function') throw new Error('抓包服务未就绪');
            const der = core.getCaCertDer();
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Type', 'application/x-x509-ca-cert');
            res.setHeader('Content-Disposition', 'inline; filename="mitmproxy-ca-cert.cer"');
            res.send(der);
        }
        catch (error: any) {
            res.status(502).json({ ok: false, error: error.message });
        }
    });

    // 完成添加：查重 → 保存账号 → 后台同步好友 GID → 启动账号
    app.post('/api/capture/sessions/:flowId/complete', authRequired, async (req: Request, res: Response) => {
        const flow = findOwnedFlow(String(req.params.flowId));
        if (!flow) return res.status(404).json({ ok: false, error: '抓取任务不存在或已过期' });
        if (flow.completed) return res.json({ ok: true, data: flow.result });
        if (flow.completing) return res.status(409).json({ ok: false, error: '账号正在添加中' });
        flow.completing = true;
        try {
            if (!flow.code) await refreshFlow(flow);
            if (!flow.code) return res.status(400).json({ ok: false, error: '尚未获取到 Code' });

            const isUpdate = !!flow.accountId;
            const allAccounts = store.getAccounts().accounts;
            const duplicate = findDuplicateCapturedAccount(allAccounts, flow, flow.accountId);
            if (duplicate) {
                flow.cancelled = true;
                captureFlows.delete(flow.id);
                captureLogger.warn('抓包登录检测到重复账号，已停止本次添加', {
                    owner: flow.owner,
                    platform: flow.platform,
                    duplicateAccountId: duplicate.id,
                });
                res.status(409).json({
                    ok: false,
                    code: 'DUPLICATE_CAPTURE_ACCOUNT',
                    error: '检测到当前仍是已添加的账号，请先切换到目标 QQ，再重新开始抓取',
                });
                scheduleRemoteStop(flow, 0);
                return;
            }
            const name = String(req.body?.name || '').trim();
            const existing = isUpdate
                ? allAccounts.find(
                    (account: any) => String(account.id) === flow.accountId,
                )
                : null;
            if (isUpdate && !existing) throw new Error('目标账号不存在');
            const wasRunning = isUpdate && ctx.provider.isAccountRunning
                ? ctx.provider.isAccountRunning(flow.accountId)
                : false;
            const accountPayload: any = {
                ...(isUpdate ? { id: flow.accountId } : {}),
                name: name || existing?.name || '',
                code: flow.code,
                platform: flow.platform,
                // 新版 store 的 gid 存为 uin / qq（白名单没有 gid 字段）
                ...(flow.accountGid ? { uin: flow.accountGid, qq: flow.accountGid } : {}),
                ...(flow.openId ? { openid: flow.openId } : {}),
            };
            const accounts = addOrUpdateAccount(accountPayload);
            const created = isUpdate
                ? accounts.accounts.find((account: any) => String(account.id) === flow.accountId)
                : accounts.accounts.at(-1);
            if (!created) throw new Error('账号保存失败');

            flow.completed = true;
            flow.result = {
                accountId: created.id,
                name: created.name,
                platform: flow.platform,
                importedFriendCount: 0,
                startError: '',
                updated: isUpdate,
            };

            try {
                if (ctx.provider.addAccountLog) {
                    ctx.provider.addAccountLog(
                        isUpdate ? 'update' : 'add',
                        `抓包登录${isUpdate ? '更新' : '添加'}账号: ${created.name || created.id}`,
                        created.id,
                        created.name || '',
                        { platform: flow.platform, importedFriendCount: 0 },
                    );
                }
            }
            catch { /* 日志失败不影响添加结果 */ }

            flow.updatedAt = Date.now();
            res.json({ ok: true, data: flow.result });
            const startAccount = () => scheduleCapturedAccountStart({
                ctx,
                flow,
                account: created,
                isUpdate,
                wasRunning,
            });
            const config = readAdminConfig();
            if (flow.platform === 'qq' && config.autoImportQqGids !== false) {
                scheduleQqFriendCollection({
                    ctx,
                    flow,
                    accountId: created.id,
                    accountCreatedAt: created.createdAt,
                    afterStop: startAccount,
                });
            }
            else {
                void stopCaptureBeforeAccountStart(flow, startAccount).catch((error: any) => {
                    captureLogger.warn('抓包服务代理释放失败，账号未启动', {
                        owner: flow.owner,
                        accountId: created.id,
                        remoteSessionId: flow.remoteSessionId,
                        error: error.message,
                    });
                });
            }
        }
        catch (error: any) {
            captureLogger.warn('抓包登录添加账号失败', {
                owner: flow.owner,
                platform: flow.platform,
                error: error.message,
            });
            res.status(500).json({ ok: false, error: error.message });
        }
        finally {
            flow.completing = false;
        }
    });

    // 取消抓取会话
    app.delete('/api/capture/sessions/:flowId', authRequired, async (req: Request, res: Response) => {
        const flow = findOwnedFlow(String(req.params.flowId));
        if (!flow) return res.json({ ok: true });
        flow.cancelled = true;
        captureFlows.delete(flow.id);
        res.json({ ok: true });
        scheduleRemoteStop(flow, 0);
    });
}

module.exports = { mountCaptureRoutes };
