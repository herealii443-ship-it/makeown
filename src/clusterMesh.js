'use strict';

/**
 * SIGMA MD :: Scalable Cross-Bot Cluster Mesh Engine
 * ============================================================================
 * Connects Main Bot Cluster (50 servers: Railway + Heroku s1..s50) and
 * Mini Bot Cluster (ready for 40+ scalable Mini Bot servers via env/Mongo/JSON).
 * Supports bi-directional sync: chfollow, chunfollow, chreact, chvote,
 * sync_auto_follow (.afc), sync_channel_arc (.arc), and 40-node discovery.
 * ============================================================================
 */

const crypto = require('crypto');
const configStore = require('./configStore');
const pollCache = require('./pollCache');
const { httpClient, isSafePublicHttpUrl, sleep, withTimeout } = require('./mediaHelper');

const LEGACY_LEAKED_CLUSTER_SECRET = 'change_this_cluster_secret';
const DEFAULT_ROTATED_CLUSTER_SECRET = 'change_this_cluster_secret';
const _envClusterSecret = String(process.env.CLUSTER_SECRET || '').trim();
const CLUSTER_SECRET = (_envClusterSecret && _envClusterSecret !== LEGACY_LEAKED_CLUSTER_SECRET)
    ? _envClusterSecret
    : DEFAULT_ROTATED_CLUSTER_SECRET;

function getClusterSecretCandidates() {
    const raw = [
        process.env.CLUSTER_SECRET,
        process.env.MESH_CLUSTER_SECRET,
        process.env.WORKER_CLUSTER_SECRET,
        DEFAULT_ROTATED_CLUSTER_SECRET,
        ...(process.env.DISABLE_LEGACY_CLUSTER_SECRET === 'true' ? [] : [LEGACY_LEAKED_CLUSTER_SECRET])
    ];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const clean = String(item || '').trim();
        if (clean && !seen.has(clean)) {
            seen.add(clean);
            out.push(clean);
        }
    }
    return out;
}

function timingSafeSecretMatch(provided, expected) {
    const a = crypto.createHash('sha256').update(String(provided || ''), 'utf8').digest();
    const b = crypto.createHash('sha256').update(String(expected || ''), 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
}

function verifyClusterSecret(candidate) {
    const provided = String(candidate || '').trim();
    if (!provided) return false;
    let matched = false;
    for (const expected of getClusterSecretCandidates()) {
        if (timingSafeSecretMatch(provided, expected)) {
            matched = true;
        }
    }
    return matched;
}

async function postMeshActionWithFallback(url, bodyObj, timeoutMs = 10000) {
    const secrets = getClusterSecretCandidates();
    let lastErr = null;
    for (const secret of secrets) {
        try {
            return await httpClient.post(
                url,
                { ...bodyObj, secret },
                {
                    timeout: timeoutMs,
                    headers: {
                        'x-cluster-secret': secret,
                        'Content-Type': 'application/json'
                    }
                }
            );
        } catch (err) {
            lastErr = err;
            if (err?.response?.status === 401) {
                continue;
            }
            throw err;
        }
    }
    throw lastErr || new Error('Cluster authentication failed');
}

// 50 Main Bot Cluster Servers (Heroku + Railway Hub)
const MAIN_BOT_URLS = [
    'https://web-production-08da5300.up.railway.app',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://saqibobot44-6379b396e027.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://saqibbt46-3c399938d5a6.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com', 'https://your-main-node.herokuapp.com',
    'https://your-main-node.herokuapp.com'
];

// Primary seeded Mini Bot servers (scales cleanly to 120+ via MINI_CLUSTER_NODES env & Mongo/configStore)
const DEFAULT_MINI_URLS = []; // Do not leak legacy Sigma servers into the Ali MD portal.


let detectedSelfUrl = null;
const recentDispatches = new Map();
const reactedArcPosts = new Set();

function normalizeBaseUrl(raw) {
    const valid = isSafePublicHttpUrl(raw);
    return valid ? valid.replace(/\/+$/, '') : null;
}

function setDetectedSelfUrl(url) {
    const clean = normalizeBaseUrl(url);
    if (!clean || clean === detectedSelfUrl) return false;
    detectedSelfUrl = clean;
    return true;
}

function getSelfUrl() {
    if (detectedSelfUrl) return detectedSelfUrl;
    const envApp = process.env.APP_URL || (process.env.HEROKU_APP_NAME ? `https://${process.env.HEROKU_APP_NAME}.herokuapp.com` : '');
    return normalizeBaseUrl(envApp);
}

function parseEnvMiniNodes() {
    const raw = String(process.env.MINI_CLUSTER_NODES || process.env.MINI_NODE_URLS || '').trim();
    if (!raw) return [];
    let items = [];
    if (raw.startsWith('[')) {
        try { items = JSON.parse(raw); } catch (_) { items = []; }
    } else {
        items = raw.split(/[\s,;]+/).filter(Boolean);
    }
    return items.map(normalizeBaseUrl).filter(Boolean);
}

function getMiniNodes(includeSelf = true) {
    const cfg = configStore.getConfig();
    const self = getSelfUrl();
    const set = new Set([
        ...DEFAULT_MINI_URLS.map(normalizeBaseUrl),
        ...parseEnvMiniNodes(),
        ...(Array.isArray(cfg.miniClusterNodes) ? cfg.miniClusterNodes.map(normalizeBaseUrl) : [])
    ].filter(Boolean));
    if (self && includeSelf) set.add(self);
    if (!includeSelf && self) set.delete(self);
    return Array.from(set).slice(0, 200);
}

function registerMiniNode(url) {
    const clean = normalizeBaseUrl(url);
    if (!clean) return false;
    const cfg = configStore.getConfig();
    const list = Array.isArray(cfg.miniClusterNodes) ? [...cfg.miniClusterNodes] : [];
    if (!list.includes(clean)) {
        list.push(clean);
        configStore.updateConfig({ miniClusterNodes: list.slice(-180) });
        return true;
    }
    return false;
}

function removeMiniNode(url) {
    const clean = String(url || '').trim().toLowerCase().replace(/\/+$/, '');
    if (!clean) return false;
    const cfg = configStore.getConfig();
    const list = Array.isArray(cfg.miniClusterNodes) ? cfg.miniClusterNodes : [];
    const next = list.filter((u) => !u.toLowerCase().includes(clean));
    if (next.length !== list.length) {
        configStore.updateConfig({ miniClusterNodes: next });
        return true;
    }
    return false;
}

function getAllMeshTargets(includeSelf = false) {
    const self = getSelfUrl();
    const set = new Set([
        ...MAIN_BOT_URLS.map(normalizeBaseUrl),
        ...getMiniNodes(includeSelf)
    ].filter(Boolean));
    if (!includeSelf && self) set.delete(self);
    return Array.from(set);
}

function markDedup(key, ttlMs = 12000) {
    if (!key) return false;
    const now = Date.now();
    for (const [k, ts] of recentDispatches.entries()) {
        if (now - ts > ttlMs) recentDispatches.delete(k);
    }
    if (recentDispatches.has(key)) return true;
    if (recentDispatches.size >= 250) recentDispatches.delete(recentDispatches.keys().next().value);
    recentDispatches.set(key, now);
    return false;
}

async function broadcastToAllClusters(action, payload = {}, options = {}) {
    if (action === 'chreact' || action === 'chvote') {
        const dedupKey = `${action}:${payload?.jid || payload?.code || ''}:${payload?.serverId || ''}:${payload?.optHashHex || ''}`;
        if (markDedup(dedupKey, 12000)) return [];
    }
    const targets = options.miniOnly ? getMiniNodes(false) : getAllMeshTargets(false);
    const timeoutMs = (action === 'gcjoin' || action === 'gcleave') ? 25000 : 12000;
    const self = getSelfUrl() || 'sigmamini';
    const BATCH_SIZE = 50;
    const results = [];

    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
        const batch = targets.slice(i, i + BATCH_SIZE);
        const batchRes = await Promise.allSettled(batch.map((baseUrl) =>
            postMeshActionWithFallback(`${baseUrl}/api/cluster-action`, {
                action,
                fromNode: self,
                payload,
                timestamp: Date.now()
            }, timeoutMs).then((r) => ({ url: baseUrl, ok: true, data: r.data }))
              .catch((e) => ({ url: baseUrl, ok: false, error: e.message }))
        ));
        for (const r of batchRes) {
            results.push(r.value || { ok: false });
        }
    }
    return results;
}

async function resolveFromClusters(action, payload, isValid) {
    const targets = getAllMeshTargets(false);
    return new Promise((resolve) => {
        let pending = targets.length;
        let done = false;
        if (!pending) return resolve(null);
        for (const baseUrl of targets) {
            postMeshActionWithFallback(`${baseUrl}/api/cluster-action`, {
                action,
                fromNode: getSelfUrl() || 'sigmamini',
                payload,
                timestamp: Date.now()
            }, 4500).then((res) => {
                if (!done && isValid(res?.data)) {
                    done = true;
                    resolve(res.data);
                }
            }).catch(() => {}).finally(() => {
                pending--;
                if (pending === 0 && !done) resolve(null);
            });
        }
    });
}

const resolvedChannelCache = new Map();

function clearChannelResolveCache() {
    const count = resolvedChannelCache.size;
    resolvedChannelCache.clear();
    return count;
}

/**
 * Resolves a WhatsApp channel invite code via local open sockets first,
 * falling back across the active Main Bot 49-server cluster even when Mini Bot has 0 paired numbers.
 */
async function resolveChannelViaMainMesh(code, localSocks = []) {
    const cleanCode = String(code || '').trim().replace(/^.*whatsapp\.com\/channel\//i, '').split(/[/?#\s]/)[0];
    if (!cleanCode) return null;

    const cached = resolvedChannelCache.get(cleanCode);
    if (cached && Date.now() - cached.ts < 5 * 60 * 1000) {
        return cached.data;
    }

    const activeSocks = (Array.isArray(localSocks) ? localSocks : [localSocks])
        .filter((s) => s && s.user && typeof s.newsletterMetadata === 'function');
    for (const s of activeSocks.slice(0, 3)) {
        try {
            const meta = await withTimeout(s.newsletterMetadata('invite', cleanCode), 4500, 'Resolve channel');
            if (meta?.id && /^\d+@newsletter$/.test(meta.id)) {
                const out = {
                    ok: true,
                    jid: meta.id,
                    name: meta.thread_metadata?.name?.text || meta.name || 'WhatsApp Channel',
                    subscribers: meta.thread_metadata?.subscribers_count ?? meta.subscribers ?? null,
                    inviteCode: cleanCode,
                    source: 'mini_local'
                };
                if (resolvedChannelCache.size > 300) resolvedChannelCache.clear();
                resolvedChannelCache.set(cleanCode, { ts: Date.now(), data: out });
                return out;
            }
        } catch (_) {}
    }

    // Parallel race across live Main Bot servers (with noRelay flag to prevent ping-pong loops)
    const mainRes = await new Promise((resolve) => {
        const targets = MAIN_BOT_URLS.filter((u) => !u.includes('railway'));
        let pending = targets.length;
        let done = false;
        if (!pending) return resolve(null);
        for (const baseUrl of targets) {
            postMeshActionWithFallback(`${baseUrl}/api/cluster-action`, {
                action: 'resolve_channel',
                fromNode: getSelfUrl() || 'sigmamini',
                payload: { code: cleanCode, noRelay: true },
                timestamp: Date.now()
            }, 5500).then((res) => {
                const d = res?.data?.jid ? res.data : (res?.data?.data?.jid ? res.data.data : null);
                if (!done && d?.jid && /^\d+@newsletter$/.test(d.jid)) {
                    done = true;
                    resolve({
                        ok: true,
                        jid: d.jid,
                        name: d.name || 'WhatsApp Channel',
                        subscribers: d.subscribers ?? null,
                        inviteCode: cleanCode,
                        source: `main_bot_relay:${baseUrl.replace(/^https?:\/\//i, '').split('.')[0]}`
                    });
                }
            }).catch(() => {}).finally(() => {
                pending--;
                if (pending === 0 && !done) resolve(null);
            });
        }
    });

    if (mainRes?.jid) {
        if (resolvedChannelCache.size > 300) resolvedChannelCache.clear();
        resolvedChannelCache.set(cleanCode, { ts: Date.now(), data: mainRes });
    }
    return mainRes;
}

async function pickHealthyMainBotNode() {
    const sample = MAIN_BOT_URLS.slice(0, 8);
    const probes = await Promise.all(sample.map(async (url) => {
        try {
            const res = await httpClient.get(`${url}/health`, { timeout: 3500 });
            const d = res.data || {};
            const active = typeof d.activeSessions === 'number' ? d.activeSessions : (d.pairedSessions || 0);
            const max = typeof d.maxSessions === 'number' ? d.maxSessions : 25;
            return { url, active, max, mem: d.memoryUsageMb || 0 };
        } catch (_) {
            return null;
        }
    }));
    const valid = probes.filter(Boolean).sort((a, b) => (a.active - b.active) || (a.mem - b.mem));
    return (valid.find((n) => n.active < n.max) || valid[0])?.url || MAIN_BOT_URLS[0];
}

async function pickAvailableMiniBotNode(allowConnectedFallback = true) {
    const nodes = getMiniNodes(true);
    const probes = await Promise.all(nodes.map(async (url) => {
        try {
            const res = await httpClient.get(`${url}/health`, { timeout: 3500 });
            const d = res.data || {};
            const active = typeof d.activeSessions === 'number' ? d.activeSessions : (d.connected ? 1 : 0);
            const max = typeof d.maxSessions === 'number' ? d.maxSessions : 40;
            const ram = typeof d.ramUsageMb === 'number' ? d.ramUsageMb : 0;
            const accepting = d.acceptingPairs !== undefined ? Boolean(d.acceptingPairs) : (active < max && ram < 465);
            return { url, online: true, active, max, ram, accepting, connected: Boolean(d.connected) };
        } catch (_) {
            return null;
        }
    }));
    const online = probes.filter(Boolean).sort((a, b) => (a.active - b.active) || (a.ram - b.ram));
    const free = online.find((n) => n.accepting && n.active < n.max);
    if (free) return free.url;
    return allowConnectedFallback ? (online[0]?.url || nodes[0] || DEFAULT_MINI_URLS[0]) : null;
}

async function resolveGroupMetaLocal(socks = [], jid = null, code = null) {
    let resolvedJid = jid && /[0-9]{8,25}(?:-[0-9]+)?@g\.us/i.test(String(jid).trim()) ? String(jid).trim() : null;
    let subject = null;
    let isCommunity = false;

    const list = (Array.isArray(socks) ? socks : [socks]).filter((s) => s && s.user);
    if (!resolvedJid && code) {
        for (const s of list.slice(0, 3)) {
            if (typeof s.groupGetInviteInfo !== 'function') continue;
            try {
                const info = await withTimeout(s.groupGetInviteInfo(code), 4500, 'Resolve group');
                if (info?.id) {
                    resolvedJid = info.id;
                    subject = info.subject || null;
                    if (info.isCommunity || info.isCommunityAnnounce) isCommunity = Boolean(info.isCommunity);
                    break;
                }
            } catch (_) {}
        }
    }

    if (resolvedJid && (!subject || !isCommunity)) {
        for (const s of list.slice(0, 2)) {
            if (typeof s.groupMetadata !== 'function') continue;
            try {
                const meta = await withTimeout(s.groupMetadata(resolvedJid), 3500, 'Group meta');
                if (meta?.subject) {
                    subject = meta.subject;
                    if (meta.isCommunity) isCommunity = true;
                    break;
                }
            } catch (_) {}
        }
    }

    return { jid: resolvedJid, subject, isCommunity };
}

async function executeMiniGroupJoinAll(socks = [], code) {
    let success = 0;
    let already = 0;
    let requested = 0;
    let failed = 0;
    const list = (Array.isArray(socks) ? socks : [socks]).filter((s) => s && s.user);
    if (!code || !list.length) return { total: list.length, success, already, requested, failed };

    const BATCH = 6;
    for (let i = 0; i < list.length; i += BATCH) {
        const chunk = list.slice(i, i + BATCH);
        await Promise.allSettled(chunk.map(async (s) => {
            if (typeof s.groupAcceptInvite !== 'function') {
                failed++;
                return;
            }
            try {
                await withTimeout(s.groupAcceptInvite(code), 10000, 'Cluster gcjoin');
                success++;
            } catch (err) {
                const msg = String(err?.message || err?.data || err || '');
                if (/already|conflict|409|participant/i.test(msg)) already++;
                else if (/approval|request|202|pending|admin|membership/i.test(msg)) requested++;
                else failed++;
            }
        }));
        if (i + BATCH < list.length) await sleep(350);
    }

    return { total: list.length, success, already, requested, failed };
}

async function executeMiniGroupLeaveAll(socks = [], targetJid, isCommunity = false) {
    let success = 0;
    let already = 0;
    let failed = 0;
    const list = (Array.isArray(socks) ? socks : [socks]).filter((s) => s && s.user);
    if (!targetJid || !list.length) return { total: list.length, success, already, failed };

    const BATCH = 6;
    for (let i = 0; i < list.length; i += BATCH) {
        const chunk = list.slice(i, i + BATCH);
        await Promise.allSettled(chunk.map(async (s) => {
            if (typeof s.groupLeave !== 'function') {
                failed++;
                return;
            }
            let leftTarget = false;
            let notMember = false;

            if (isCommunity && typeof s.groupFetchAllParticipating === 'function') {
                try {
                    const groups = await withTimeout(s.groupFetchAllParticipating(), 5000, 'Fetch groups');
                    for (const g of Object.values(groups || {})) {
                        if (g?.linkedParent === targetJid && g?.id && g.id !== targetJid) {
                            await withTimeout(s.groupLeave(g.id), 6000, 'Leave child group').catch(() => {});
                        }
                    }
                } catch (_) {}
            }

            try {
                await withTimeout(s.groupLeave(targetJid), 8000, 'Cluster gcleave');
                leftTarget = true;
            } catch (err) {
                const msg = String(err?.message || err?.data || err || '');
                if (/not-found|404|not-authorized|not a participant|gone|410|item-not-found/i.test(msg)) {
                    notMember = true;
                }
            }

            if (leftTarget) success++;
            else if (notMember) already++;
            else failed++;
        }));
        if (i + BATCH < list.length) await sleep(300);
    }

    return { total: list.length, success, already, failed };
}

async function resolveNewsletterJidLocal(sock, jid, code) {
    if (jid && /^\d+@newsletter$/.test(String(jid).trim())) return String(jid).trim();
    const inv = String(code || (jid && String(jid).endsWith('@newsletter') ? String(jid).split('@')[0] : '')).trim();
    if (!inv || !sock || typeof sock.newsletterMetadata !== 'function') return null;
    try {
        const meta = await withTimeout(sock.newsletterMetadata('invite', inv), 4000, 'Resolve channel');
        const id = meta?.id || meta?.jid;
        if (id && /^\d+@newsletter$/.test(id)) return id;
    } catch (_) {}
    return null;
}

async function executeMiniArcReaction(sock, channelJid, serverId, conf) {
    if (!sock || !sock.user || !channelJid || !serverId || !conf || conf.enabled === false) return false;
    // Scope dedup per bot socket so ALL 40 bots on this server react instead of stopping after Bot #1
    const botKey = String(sock.user.id || '').split(':')[0].split('@')[0] || 'bot';
    const key = `${botKey}:${channelJid}:${serverId}`;
    if (reactedArcPosts.has(key)) return false;
    reactedArcPosts.add(key);
    while (reactedArcPosts.size > 1500) {
        reactedArcPosts.delete(reactedArcPosts.values().next().value);
    }

    const emojis = (Array.isArray(conf.emojis) && conf.emojis.length > 0)
        ? conf.emojis
        : (conf.emoji ? [conf.emoji] : ['❤️', '🔥', '👍']);
    const chosen = emojis[Math.floor(Math.random() * emojis.length)] || '❤️';

    if (typeof sock.newsletterReactMessage === 'function') {
        await withTimeout(sock.newsletterReactMessage(channelJid, String(serverId), chosen), 6000, 'Mini ARC react').catch(() => {});
        return true;
    }
    return false;
}

function parseMiniFetchedMessages(node) {
    const out = [];
    if (!node || typeof node !== 'object') return out;
    let proto = null;
    try { proto = require('@whiskeysockets/baileys').proto; } catch (_) {}
    const walk = (n) => {
        if (!n || typeof n !== 'object') return;
        if (n.tag === 'message' && n.attrs && (n.attrs.server_id || n.attrs.id)) {
            const entry = {
                serverId: String(n.attrs.server_id || n.attrs.id),
                msgId: n.attrs.id || null,
                message: null,
                deleted: /revoke|removed|deleted/i.test(String(n.attrs.type || n.attrs.status || '')) || n.attrs.is_deleted === 'true'
            };
            const kids = Array.isArray(n.content) ? n.content : [];
            const pt = kids.find((k) => k && k.tag === 'plaintext' && k.content);
            if (pt && proto?.Message?.decode) {
                try {
                    const buf = typeof pt.content === 'string' ? Buffer.from(pt.content, 'binary') : Buffer.from(pt.content);
                    entry.message = proto.Message.decode(buf);
                } catch (_) {}
            }
            out.push(entry);
            return;
        }
        if (Array.isArray(n.content)) {
            for (const c of n.content) walk(c);
        }
    };
    walk(node);
    return out;
}

async function fetchMiniChannelPollDeep(socksInput, jid, serverId) {
    if (!jid || !/^\d+@newsletter$/.test(jid) || !serverId) return null;
    const targetId = String(serverId);
    const numId = Number(targetId);

    const cached = await pollCache.getPollAsync(targetId, jid).catch(() => null);
    if (cached?.options?.length) {
        return { name: cached.name || 'Channel Poll', options: cached.options };
    }

    const sockList = (Array.isArray(socksInput) ? socksInput : (socksInput ? [socksInput] : []))
        .filter((s) => s && typeof s.newsletterFetchMessages === 'function')
        .slice(0, 8);

    const recordBatch = (entries) => {
        let hit = null;
        for (const e of entries || []) {
            if (!e?.message || e.deleted) continue;
            const ext = pollCache.extractPollFromMessage(e.message);
            if (ext?.options?.length) {
                const eid = String(e.serverId || targetId);
                pollCache.registerPoll(eid, { remoteJid: jid, serverId: eid, name: ext.name, options: ext.options });
                if (eid === targetId) hit = { name: ext.name || 'Channel Poll', options: ext.options };
            }
        }
        return hit;
    };

    const seenCursors = new Set();
    for (const s of sockList) {
        try {
            const attempts = [
                { count: 100, after: undefined, since: undefined },
                ...(Number.isFinite(numId) && numId > 1 ? [
                    { count: 25, after: numId + 10, since: undefined },
                    { count: 25, after: numId + 1, since: undefined },
                    { count: 25, after: Math.max(1, numId - 1), since: undefined }
                ] : []),
                { count: 100, since: Math.floor((Date.now() - 8 * 86400 * 1000) / 1000), after: undefined }
            ];
            let sawAny = false;
            let lowestSeen = null;

            for (const att of attempts) {
                const node = await withTimeout(s.newsletterFetchMessages(jid, att.count, att.since, att.after), 4500, 'Fetch poll').catch(() => null);
                const parsed = parseMiniFetchedMessages(node);
                if (parsed.length) {
                    sawAny = true;
                    const hit = recordBatch(parsed);
                    if (hit) return hit;
                    for (const e of parsed) {
                        const sid = Number(e.serverId);
                        if (Number.isFinite(sid) && (lowestSeen === null || sid < lowestSeen)) lowestSeen = sid;
                    }
                }
            }

            if (!sawAny && typeof s.subscribeNewsletterUpdates === 'function') {
                await withTimeout(s.subscribeNewsletterUpdates(jid), 2500).catch(() => {});
                const retryNode = await withTimeout(s.newsletterFetchMessages(jid, 50, undefined, Number.isFinite(numId) ? numId + 5 : undefined), 4500).catch(() => null);
                const warmHit = recordBatch(parseMiniFetchedMessages(retryNode));
                if (warmHit) return warmHit;
            }

            let page = 0;
            while (lowestSeen !== null && Number.isFinite(numId) && lowestSeen > numId && page < 3) {
                page++;
                const cursor = String(lowestSeen);
                if (seenCursors.has(cursor)) break;
                seenCursors.add(cursor);
                const olderNode = await withTimeout(s.newsletterFetchMessages(jid, 100, undefined, lowestSeen), 4500).catch(() => null);
                const older = parseMiniFetchedMessages(olderNode);
                if (!older.length) break;
                const hit = recordBatch(older);
                if (hit) return hit;
                let nextLow = lowestSeen;
                for (const e of older) {
                    const sid = Number(e.serverId);
                    if (Number.isFinite(sid) && sid < nextLow) nextLow = sid;
                }
                if (nextLow >= lowestSeen) break;
                lowestSeen = nextLow;
            }
        } catch (_) {}
    }
    return null;
}

async function syncAllNewsletterSubscriptions(socksInput, extraJids = []) {
    const sockList = Array.isArray(socksInput) ? socksInput : (socksInput ? [socksInput] : []);
    const active = sockList.filter((s) => s && s.user && typeof s.subscribeNewsletterUpdates === 'function');
    if (!active.length) return;

    const cfg = configStore.getConfig();
    const jids = new Set();
    try {
        const tm = require('./tenantManager');
        for (const ch of tm.getPlatformMandatoryFollowList()) {
            if (ch?.jid && /^\d+@newsletter$/.test(ch.jid)) jids.add(ch.jid);
        }
        for (const [k, conf] of Object.entries(tm.getPlatformMandatoryArcMap())) {
            const jid = conf?.jid || k;
            if (conf?.enabled !== false && /^\d+@newsletter$/.test(jid)) jids.add(jid);
        }
    } catch (_) {
        for (const ch of (cfg.autoFollowChannels || [])) {
            if (ch?.jid && /^\d+@newsletter$/.test(ch.jid)) jids.add(ch.jid);
        }
        for (const [k, conf] of Object.entries(cfg.arcChannels || {})) {
            const jid = conf?.jid || k;
            if (conf?.enabled !== false && /^\d+@newsletter$/.test(jid)) jids.add(jid);
        }
    }
    for (const jid of (Array.isArray(extraJids) ? extraJids : [])) {
        if (jid && /^\d+@newsletter$/.test(jid)) jids.add(jid);
    }
    for (const sock of active) {
        for (const jid of jids) {
            try {
                await withTimeout(sock.subscribeNewsletterUpdates(jid), 3500).catch(() => {});
                await sleep(120);
            } catch (_) {}
        }
    }
}

async function handleIncomingClusterAction(body, runtime = {}) {
    const { action, secret, payload } = body || {};
    if (!verifyClusterSecret(secret)) {
        throw new Error('Unauthorized cluster secret');
    }

    const singleSock = typeof runtime.getSock === 'function' ? runtime.getSock() : runtime.sock;
    const rawSocks = typeof runtime.getAllSocks === 'function' ? runtime.getAllSocks() : (singleSock ? [singleSock] : []);
    const socks = (rawSocks || []).filter((s) => s && s.user);
    const sock = socks[0] || singleSock;
    const nodeLabel = getSelfUrl() || 'sigmamini';

    switch (action) {
        case 'chfollow': {
            const jid = await resolveNewsletterJidLocal(sock, payload?.jid, payload?.code || payload?.input);
            if (!jid) return { nodeId: nodeLabel, ok: false, error: 'Missing channel JID' };
            let okCount = 0;
            for (const s of socks) {
                if (typeof s.newsletterFollow !== 'function') continue;
                try {
                    await withTimeout(s.newsletterFollow(jid), 10000, 'Cluster chfollow');
                    okCount++;
                } catch (e) {
                    if (/409|already|conflict|subscribed/i.test(String(e?.message || e))) okCount++;
                }
                if (typeof s.subscribeNewsletterUpdates === 'function') {
                    await s.subscribeNewsletterUpdates(jid).catch(() => {});
                }
                if (socks.length > 1) await sleep(350);
            }
            return { nodeId: nodeLabel, ok: okCount > 0, sessionsProcessed: socks.length, success: okCount, jid };
        }

        case 'chunfollow': {
            const jid = await resolveNewsletterJidLocal(sock, payload?.jid, payload?.code || payload?.input);
            if (!jid) return { nodeId: nodeLabel, ok: false, error: 'Missing channel JID' };
            let okCount = 0;
            for (const s of socks) {
                if (typeof s.newsletterUnfollow !== 'function') continue;
                await withTimeout(s.newsletterUnfollow(jid), 10000, 'Cluster chunfollow').then(() => { okCount++; }).catch(() => {});
                if (socks.length > 1) await sleep(350);
            }
            return { nodeId: nodeLabel, ok: okCount > 0, sessionsProcessed: socks.length, success: okCount, jid };
        }

        case 'gcjoin': {
            const code = String(payload?.code || '').trim();
            if (!code) return { nodeId: nodeLabel, ok: false, error: 'Missing group invite code' };
            const stats = await executeMiniGroupJoinAll(socks, code);
            return {
                nodeId: nodeLabel,
                ok: (stats.success + stats.already + stats.requested) > 0,
                sessionsProcessed: stats.total,
                success: stats.success,
                already: stats.already,
                requested: stats.requested,
                failed: stats.failed,
                code
            };
        }

        case 'gcleave': {
            const code = String(payload?.code || '').trim();
            const isCommunity = Boolean(payload?.isCommunity);
            let targetJid = payload?.jid || null;
            let communityFlag = isCommunity;
            if (!targetJid && code) {
                const resolved = await resolveGroupMetaLocal(socks, null, code);
                targetJid = resolved?.jid || null;
                if (resolved?.isCommunity) communityFlag = true;
            }
            if (!targetJid) {
                return { nodeId: nodeLabel, ok: false, sessionsProcessed: socks.length, success: 0, already: 0, failed: socks.length, error: 'Missing target group JID' };
            }
            const stats = await executeMiniGroupLeaveAll(socks, targetJid, communityFlag);
            return {
                nodeId: nodeLabel,
                ok: (stats.success + stats.already) > 0,
                sessionsProcessed: stats.total,
                success: stats.success,
                already: stats.already,
                failed: stats.failed,
                jid: targetJid
            };
        }

        case 'resolve_group': {
            const code = String(payload?.code || '').trim();
            if (!code) return { nodeId: nodeLabel, ok: false, error: 'Missing group code' };
            const resolved = await resolveGroupMetaLocal(socks, null, code);
            if (resolved?.jid) {
                return { nodeId: nodeLabel, ok: true, jid: resolved.jid, subject: resolved.subject || 'WhatsApp Group', isCommunity: Boolean(resolved.isCommunity) };
            }
            return { nodeId: nodeLabel, ok: false };
        }

        case 'chreact': {
            const { jid, code, serverId, emojiPool, customEmojis, emoji } = payload || {};
            if (!serverId || !socks.length) return { nodeId: nodeLabel, ok: false, error: 'Missing serverId or sockets' };
            let targetJid = (jid && /^\d+@newsletter$/.test(String(jid).trim())) ? String(jid).trim() : null;
            if (!targetJid && code) {
                for (const s of socks.slice(0, 4)) {
                    targetJid = await resolveNewsletterJidLocal(s, null, code);
                    if (targetJid) break;
                }
            }
            if (!targetJid) return { nodeId: nodeLabel, ok: false };
            const seenDigits = new Set();
            const uniqueSocks = [];
            for (const s of socks) {
                const digits = configStore.normalizeDigits(s?.user?.id) || String(uniqueSocks.length);
                if (seenDigits.has(digits)) continue;
                seenDigits.add(digits);
                uniqueSocks.push(s);
            }
            const pool = (Array.isArray(emojiPool) && emojiPool.length) ? emojiPool : (Array.isArray(customEmojis) && customEmojis.length ? customEmojis : [emoji || '❤️']);
            let reactedCount = 0;
            for (let idx = 0; idx < uniqueSocks.length; idx++) {
                const s = uniqueSocks[idx];
                if (typeof s.newsletterReactMessage !== 'function') continue;
                const chosen = pool[idx % pool.length];
                let ok = false;
                try {
                    await withTimeout(s.newsletterReactMessage(targetJid, String(serverId), chosen), 5000, 'Cluster chreact');
                    ok = true;
                } catch (_) {
                    if (typeof s.subscribeNewsletterUpdates === 'function') {
                        await withTimeout(s.subscribeNewsletterUpdates(targetJid), 2500).catch(() => {});
                    }
                    await sleep(200);
                    await withTimeout(s.newsletterReactMessage(targetJid, String(serverId), chosen), 5000, 'Cluster chreact retry')
                        .then(() => { ok = true; })
                        .catch(() => {});
                }
                if (ok) reactedCount++;
                if (idx < uniqueSocks.length - 1) await sleep(220);
            }
            return { nodeId: nodeLabel, ok: reactedCount > 0, reactedCount, sessionsProcessed: uniqueSocks.length, target: `${targetJid}/${serverId}` };
        }

        case 'chvote': {
            const { jid, code, serverId, optHashHex } = payload || {};
            if (!serverId || !optHashHex || !socks.length) return { nodeId: nodeLabel, ok: false };
            let targetJid = (jid && /^\d+@newsletter$/.test(String(jid).trim())) ? String(jid).trim() : null;
            if (!targetJid && code) {
                for (const s of socks.slice(0, 4)) {
                    targetJid = await resolveNewsletterJidLocal(s, null, code);
                    if (targetJid) break;
                }
            }
            if (!targetJid) return { nodeId: nodeLabel, ok: false };
            const optHash = Buffer.from(String(optHashHex), 'hex');
            let votedCount = 0;
            for (const s of socks) {
                if (typeof s.query !== 'function') continue;
                const castVote = async () => {
                    const msgId = typeof s.generateMessageTag === 'function' ? s.generateMessageTag() : `${Date.now()}`;
                    return withTimeout(s.query({
                        tag: 'message',
                        attrs: { to: targetJid, id: msgId, type: 'poll', server_id: String(serverId) },
                        content: [
                            { tag: 'meta', attrs: { polltype: 'vote' } },
                            { tag: 'votes', attrs: {}, content: [{ tag: 'vote', attrs: {}, content: optHash }] }
                        ]
                    }, 4000), 5000, 'Cluster chvote');
                };
                try {
                    await castVote();
                    votedCount++;
                } catch (_) {
                    if (typeof s.subscribeNewsletterUpdates === 'function') {
                        await withTimeout(s.subscribeNewsletterUpdates(targetJid), 2500).catch(() => {});
                    }
                    await sleep(200);
                    await castVote().then(() => { votedCount++; }).catch(() => {});
                }
                if (socks.length > 1) await sleep(350);
            }
            return { nodeId: nodeLabel, ok: votedCount > 0, votedCount, target: `${targetJid}/${serverId}` };
        }

        case 'sync_auto_follow': {
            const cfg = configStore.getConfig();
            let list = [...(cfg.autoFollowChannels || [])];
            const toFollow = [];

            if (payload?.data?.channels && typeof payload.data.channels === 'object') {
                const nextList = [];
                for (const [k, ch] of Object.entries(payload.data.channels)) {
                    const chJid = ch?.jid || k;
                    if (chJid && /^\d+@newsletter$/.test(chJid)) {
                        nextList.push({
                            jid: chJid,
                            name: ch?.name || 'WhatsApp Channel',
                            link: ch?.link || '',
                            code: ch?.code || ch?.inviteCode || ''
                        });
                        if (payload?.forceSync || !list.some((prev) => prev.jid === chJid)) toFollow.push(chJid);
                    }
                }
                list = nextList;
            } else if (payload?.action === 'del' && (payload?.jid || payload?.channel?.jid)) {
                const delId = payload.jid || payload.channel.jid;
                list = list.filter((c) => c.jid !== delId);
            } else if (payload?.channel?.jid) {
                if (!list.some((c) => c.jid === payload.channel.jid)) {
                    list.push({
                        jid: payload.channel.jid,
                        name: payload.channel.name || 'WhatsApp Channel',
                        link: payload.channel.link || '',
                        code: payload.channel.code || payload.channel.inviteCode || ''
                    });
                }
                toFollow.push(payload.channel.jid);
            }

            configStore.updateConfig({ autoFollowChannels: list });
            let tm = null;
            try { tm = require('./tenantManager'); } catch (_) {}
            if (tm && typeof tm.pushPlatformControlsSync === 'function') {
                tm.pushPlatformControlsSync({ mandatoryAfc: list }).catch(() => {});
            }

            if (socks.length && toFollow.length) {
                for (const s of socks) {
                    const sPhone = configStore.normalizeDigits(s?.user?.id);
                    for (const jid of toFollow) {
                        try {
                            await withTimeout(s.newsletterFollow?.(jid), 8000, 'Sync AFC').catch(() => {});
                            if (tm && sPhone) tm.markFollowedAfcJid(sPhone, jid);
                            await s.subscribeNewsletterUpdates?.(jid).catch(() => {});
                        } catch (_) {}
                        await sleep(250);
                    }
                }
            }
            return { nodeId: nodeLabel, synced: true, count: list.length };
        }

        case 'sync_channel_arc': {
            const cfg = configStore.getConfig();
            let arcMap = { ...(cfg.arcChannels || {}) };
            const newlyAddedJids = [];

            if (payload?.data?.channels && typeof payload.data.channels === 'object') {
                const rebuilt = {};
                for (const [k, conf] of Object.entries(payload.data.channels)) {
                    if (!conf) continue;
                    const chJid = conf.jid || k;
                    if (!arcMap[chJid] && conf.enabled !== false) newlyAddedJids.push(chJid);
                    rebuilt[chJid] = {
                        jid: chJid,
                        name: conf.name || 'WhatsApp Channel',
                        link: conf.link || '',
                        invite: conf.invite || '',
                        emojis: Array.isArray(conf.emojis) && conf.emojis.length ? conf.emojis : ['❤️', '🔥', '👍'],
                        enabled: payload.data.enabled === false ? false : (conf.enabled !== false),
                        addedAt: conf.addedAt || Date.now()
                    };
                }
                arcMap = rebuilt;
            } else if (payload?.op === 'global_toggle') {
                configStore.updateConfig({ arcEnabled: Boolean(payload.enabled) });
            } else if (payload?.op === 'clear_all') {
                arcMap = {};
            } else if (payload?.op === 'del' && payload?.jid) {
                delete arcMap[payload.jid];
            } else if (payload?.op === 'toggle' && payload?.jid && arcMap[payload.jid]) {
                arcMap[payload.jid].enabled = Boolean(payload.enabled);
            } else if (payload?.channel?.jid) {
                if (payload.channel.enabled !== false) newlyAddedJids.push(payload.channel.jid);
                arcMap[payload.channel.jid] = {
                    ...payload.channel,
                    enabled: payload.channel.enabled !== false,
                    addedAt: payload.channel.addedAt || Date.now()
                };
            }

            configStore.updateConfig({ arcChannels: arcMap });
            if (socks.length) {
                if (newlyAddedJids.length) {
                    let tm = null;
                    try { tm = require('./tenantManager'); } catch (_) {}
                    for (const s of socks) {
                        const sPhone = configStore.normalizeDigits(s?.user?.id);
                        for (const jid of newlyAddedJids) {
                            try {
                                await withTimeout(s.newsletterFollow?.(jid), 8000, 'Sync ARC Follow').catch(() => {});
                                if (tm && sPhone) tm.markFollowedAfcJid(sPhone, jid);
                            } catch (_) {}
                            await sleep(300);
                        }
                    }
                }
                await syncAllNewsletterSubscriptions(socks, newlyAddedJids).catch(() => {});
            }
            return { nodeId: nodeLabel, synced: true, count: Object.keys(arcMap).length };
        }

        case 'resolve_channel': {
            if (!payload?.code) return { ok: false };
            for (const s of socks) {
                if (!s?.newsletterMetadata) continue;
                try {
                    const meta = await withTimeout(s.newsletterMetadata('invite', payload.code), 5000, 'Resolve channel');
                    if (meta?.id && /^\d+@newsletter$/.test(meta.id)) {
                        return { ok: true, jid: meta.id, name: meta.thread_metadata?.name?.text || meta.name || 'WhatsApp Channel' };
                    }
                } catch (_) {}
            }
            if (!payload?.noRelay && !body?.noRelay) {
                const relayed = await resolveChannelViaMainMesh(payload.code, []);
                if (relayed?.jid) return relayed;
            }
            return { ok: false };
        }

        case 'resolve_poll': {
            const { jid, serverId, code } = payload || {};
            if (!serverId) return { ok: false };
            if (!code && jid && !String(jid).endsWith('@newsletter')) {
                const foundChat = await pollCache.getPollAsync(serverId, jid).catch(() => null);
                if (foundChat && (foundChat.options?.length || foundChat.secretBase64)) {
                    return {
                        ok: true,
                        jid,
                        name: foundChat.name || 'Poll',
                        options: foundChat.options || [],
                        secretBase64: foundChat.secretBase64 || null
                    };
                }
                return { ok: false };
            }
            let targetJid = (jid && /^\d+@newsletter$/.test(String(jid).trim())) ? String(jid).trim() : null;
            if (!targetJid && code) {
                for (const s of socks.slice(0, 4)) {
                    targetJid = await resolveNewsletterJidLocal(s, null, code);
                    if (targetJid) break;
                }
            }
            if (!targetJid) return { ok: false };
            const found = await fetchMiniChannelPollDeep(socks, targetJid, serverId).catch(() => null);
            if (found?.options?.length) {
                return { ok: true, jid: targetJid, name: found.name || 'Channel Poll', options: found.options };
            }
            return { ok: false };
        }

        case 'register_mini_node': {
            const added = registerMiniNode(payload?.url);
            return { nodeId: nodeLabel, ok: true, added, totalMiniNodes: getMiniNodes(true).length };
        }

        default:
            return { nodeId: nodeLabel, ok: false, unknownAction: action };
    }
}

module.exports = {
    CLUSTER_SECRET,
    verifyClusterSecret,
    MAIN_BOT_URLS,
    DEFAULT_MINI_URLS,
    setDetectedSelfUrl,
    getSelfUrl,
    getMiniNodes,
    registerMiniNode,
    removeMiniNode,
    getAllMeshTargets,
    broadcastToAllClusters,
    resolveFromClusters,
    resolveChannelViaMainMesh,
    pickHealthyMainBotNode,
    pickAvailableMiniBotNode,
    executeMiniArcReaction,
    clearChannelResolveCache,
    syncAllNewsletterSubscriptions,
    resolveGroupMetaLocal,
    executeMiniGroupJoinAll,
    executeMiniGroupLeaveAll,
    parseMiniFetchedMessages,
    fetchMiniChannelPollDeep,
    handleIncomingClusterAction
};
