"use strict";

const { randomUUID } = require("node:crypto");
const { createSnapshotProtocol } = require("./snapshot.cjs");
const ReadMethods = new Set(["thread/read", "fs/getMetadata", "fs/readFile"]);

function validRemoteHost(hostId) {
    return typeof hostId === "string" && hostId.length > 0 && hostId.length <= 512
        && hostId.toLowerCase() !== "local" && !/[\u0000-\u001f\u007f-\u009f]/.test(hostId);
}

function missingFile(error) {
    const code = typeof error?.code === "string" ? error.code : error?.data?.code;
    if (typeof code === "string") return code === "ENOENT";
    return /^(?:ENOENT(?:$|:)|No such file or directory(?: \(os error 2\))?$|The system cannot find the (?:file specified\. \(os error 2\)|path specified\. \(os error 3\))$)/i
        .test(String(error?.message ?? ""));
}

// 旧版桥代码整体序列化到主页面，只使用现有连接和消息处理器，无需 Node。
function requestInPage(options, missingFile) {
    return new Promise((resolve, reject) => {
        const { hostId, id, method, params, expiresAtMs, maxChars, cancelEvent } = options;
        const transfers = new Map();
        let retainedChars = 0;
        let timer;
        let settled = false;

        function finish(error, value) {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            window.removeEventListener("message", receive);
            window.removeEventListener("pagehide", cancel);
            window.removeEventListener(cancelEvent, cancel);
            transfers.clear();
            retainedChars = 0;
            if (error) reject(error);
            else resolve(value);
        }
        function cancel(event) {
            if (!event?.detail || event.detail === id) finish(new Error("Session stats request cancelled"));
        }

        function removeTransfer(transfer) {
            if (transfers.get(transfer.id) !== transfer) return;
            transfers.delete(transfer.id);
            retainedChars -= transfer.size;
        }
        function route(transfer) {
            if (!transfer.hasRoot) return "unknown";
            const root = transfer.root;
            if (!root || typeof root !== "object" || Array.isArray(root)) return "foreign";
            if ((Object.hasOwn(root, "type") && root.type !== "mcp-response")
                || (Object.hasOwn(root, "hostId") && root.hostId !== hostId)) return "foreign";
            if (Object.hasOwn(root, "message")) {
                if (!root.message || typeof root.message !== "object" || Array.isArray(root.message)
                    || (Object.hasOwn(root.message, "id") && root.message.id !== id)) return "foreign";
            }
            return root.type === "mcp-response" && root.hostId === hostId && root.message?.id === id
                ? "own" : "unknown";
        }
        function save(transfer, value) {
            const parent = transfer.stack.at(-1);
            if (!parent) {
                if (transfer.hasRoot) throw new Error("Duplicate root");
                transfer.root = value;
                transfer.hasRoot = true;
            } else if (Array.isArray(parent.value)) parent.value.push(value);
            else {
                if (parent.key === null) throw new Error("Missing key");
                parent.value[parent.key] = value;
                parent.key = null;
            }
        }
        function key(transfer, value) {
            const parent = transfer.stack.at(-1);
            if (!parent || Array.isArray(parent.value) || parent.key !== null || typeof value !== "string") {
                throw new Error("Invalid key");
            }
            parent.key = value;
        }
        function consume(transfer, tokens) {
            if (!Array.isArray(tokens)) throw new Error("Invalid tokens");
            for (const token of tokens) {
                if (!token || typeof token !== "object") throw new Error("Invalid token");
                const cost = 16 + (typeof token.value === "string" ? token.value.length : 0);
                if (transfer.size + cost > maxChars) throw new Error("Response too large");
                if (transfer.strings && !["string-chunk", "string-end"].includes(token.type)) {
                    throw new Error("Unfinished string");
                }
                switch (token.type) {
                    case "array-start":
                    case "object-start": {
                        if (transfer.stack.length >= 64) throw new Error("Response too deep");
                        const value = token.type === "array-start" ? [] : Object.create(null);
                        save(transfer, value);
                        transfer.stack.push({ value, key: null });
                        break;
                    }
                    case "container-end": {
                        const parent = transfer.stack.pop();
                        if (!parent || parent.key !== null) throw new Error("Invalid container end");
                        break;
                    }
                    case "key": key(transfer, token.value); break;
                    case "value":
                        if (token.value != null && !["string", "number", "boolean"].includes(typeof token.value)) {
                            throw new Error("Invalid value");
                        }
                        save(transfer, token.value);
                        break;
                    case "string-start":
                        if (!["key", "value"].includes(token.target)) throw new Error("Invalid string target");
                        transfer.strings = [];
                        transfer.target = token.target;
                        break;
                    case "string-chunk":
                        if (!transfer.strings || typeof token.value !== "string") throw new Error("Invalid string");
                        transfer.strings.push(token.value);
                        break;
                    case "string-end": {
                        if (!transfer.strings) throw new Error("Invalid string end");
                        const value = transfer.strings.join("");
                        transfer.strings = null;
                        if (transfer.target === "key") key(transfer, value);
                        else save(transfer, value);
                        break;
                    }
                    default: throw new Error("Unknown token");
                }
                const routing = route(transfer);
                if (routing === "foreign") {
                    removeTransfer(transfer);
                    return;
                }
                if (retainedChars + cost > maxChars && routing === "own") {
                    // 已匹配的响应优先保留；未识别的旁路消息不能占满它的预算。
                    for (const candidate of transfers.values()) {
                        if (candidate !== transfer && route(candidate) !== "own") removeTransfer(candidate);
                        if (retainedChars + cost <= maxChars) break;
                    }
                }
                if (retainedChars + cost > maxChars) throw new Error("Response decoding budget exceeded");
                transfer.size += cost;
                retainedChars += cost;
            }
        }
        function decode(message) {
            if (message?.marker !== "codex-host-chunked-message-v1") return message;
            if (typeof message.transferId !== "string" || !Number.isSafeInteger(message.sequence)
                || message.sequence < 0) return null;
            const transfer = transfers.get(message.transferId);
            if (message.kind === "start") {
                if (transfer) removeTransfer(transfer);
                // 未识别的额外 start 不驱逐已有流，且标识符本身也计入保留预算。
                else if (transfers.size < 16 && retainedChars + message.transferId.length <= maxChars) {
                    transfers.set(message.transferId, { id: message.transferId, next: message.sequence + 1,
                        stack: [], hasRoot: false, strings: null, size: message.transferId.length });
                    retainedChars += message.transferId.length;
                }
                return null;
            }
            if (!transfer) return null;
            if (transfer.next++ !== message.sequence) { removeTransfer(transfer); return null; }
            try {
                if (message.kind === "chunk") { consume(transfer, message.tokens); return null; }
                if (message.kind !== "end" || !transfer.hasRoot || transfer.stack.length || transfer.strings) {
                    throw new Error("Incomplete response");
                }
                const result = transfer.root;
                removeTransfer(transfer);
                return result;
            } catch (error) {
                const partial = transfer.root;
                if (error.message === "Response too large" && method === "fs/readFile"
                    && partial?.type === "mcp-response" && partial.hostId === hostId && partial.message?.id === id) {
                    finish(new Error("Remote session log exceeds size limit"));
                }
                removeTransfer(transfer);
                return null;
            }
        }
        function receive(event) {
            // 原生 preload 派发的 MessageEvent 没有 source；不接收 iframe 的消息。
            if (event.source != null && (event.source !== window
                || (window.location.origin !== "null" && event.origin !== window.location.origin))) return;
            const message = decode(event.data);
            if (message?.type !== "mcp-response" || message.hostId !== hostId || message.message?.id !== id) return;
            const response = message.message;
            if (response.error || !Object.hasOwn(response, "result")) {
                const missing = method.startsWith("fs/") && missingFile(response.error);
                finish(new Error(missing ? "Remote session stats source not found" : "Remote session stats request failed"));
            } else if (typeof response.result?.dataBase64 === "string"
                && response.result.dataBase64.length > maxChars) {
                finish(new Error("Remote session log exceeds size limit"));
            } else finish(null, response.result);
        }

        const remainingMs = expiresAtMs - Date.now();
        if (remainingMs <= 0) {
            finish(new Error("Remote session stats request timed out"));
            return;
        }
        if (typeof window.electronBridge?.sendMessageFromView !== "function") {
            finish(new Error("Codex host bridge unavailable"));
            return;
        }
        window.addEventListener("message", receive);
        window.addEventListener("pagehide", cancel);
        window.addEventListener(cancelEvent, cancel);
        timer = window.setTimeout(() => finish(new Error("Remote session stats request timed out")), remainingMs);
        // ACK 由 Codex 自己的接收器负责；这里只旁听，避免重复确认影响应用消息流。
        try {
            Promise.resolve(window.electronBridge.sendMessageFromView({ type: "mcp-request", hostId,
                request: { id, method, params }, timeoutMs: remainingMs }))
                .catch(() => finish(new Error("Codex host bridge unavailable")));
        } catch { finish(new Error("Codex host bridge unavailable")); }
    });
}

function createRemoteTransport({ timeoutMs, maxChars, getWindowServices } = {}) {
    const pending = new Set();
    const leases = new Map();
    const connectionScopes = new WeakMap();
    let nextConnectionId = 0;
    let nextLeaseRevision = 0;
    const cancelEvent = `session-stats-cancel-${randomUUID()}`;
    let disposed = false;

    function cancelPage(frame, id) {
        try {
            const source = `window.dispatchEvent(new CustomEvent(${JSON.stringify(cancelEvent)}, `
                + `{detail:${JSON.stringify(id ?? null)}}))`;
            Promise.resolve(frame.executeJavaScript(source)).catch(() => {});
        } catch { /* 页面已销毁时无需清理页面监听器。 */ }
    }

    async function sendNative(route, options, requestTimeoutMs, check) {
        const { method, params, expiresAtMs, maxChars } = options;
        const beforeSend = () => {
            if (disposed) throw new Error("Session stats disabled");
            if (Date.now() >= expiresAtMs) throw new Error("Remote session stats request timed out");
            check?.();
            route.check();
        };
        beforeSend();
        let result;
        try {
            result = await route.connection.sendAppServerRequest(method, params, beforeSend, { timeoutMs: requestTimeoutMs });
        } catch (error) {
            beforeSend();
            if ((method === "fs/getMetadata" || method === "fs/readFile") && missingFile(error)) {
                throw Object.assign(new Error("Remote session stats source not found"), { code: "ENOENT" });
            }
            throw new Error("Remote session stats request failed");
        }
        beforeSend();
        if (method === "fs/readFile" && typeof result?.dataBase64 === "string" && result.dataBase64.length > maxChars) {
            throw Object.assign(new Error("Remote session log exceeds size limit"), { code: "SESSION_STATS_LOG_TOO_LARGE" });
        }
        return result;
    }

    async function send(frame, hostId, method, params, limits = {}, route, check) {
        if (disposed) throw new Error("Remote stats request unavailable");
        if (!limits || typeof limits !== "object" || Array.isArray(limits)
            || ["timeoutMs", "maxChars"].some(key => limits[key] !== undefined
                && (!Number.isSafeInteger(limits[key]) || limits[key] <= 0))) {
            throw new Error("Invalid remote request limits");
        }
        const fileRequest = method === "fs/readFile";
        const requestTimeoutMs = Math.min(timeoutMs ?? (fileRequest ? 120000 : 30000), limits.timeoutMs ?? Infinity);
        const responseLimit = Math.min(maxChars ?? (fileRequest ? 192 : 48) * 1024 * 1024, limits.maxChars ?? Infinity);
        const options = { hostId, id: `session-stats:${randomUUID()}`, method, params,
            expiresAtMs: Date.now() + requestTimeoutMs, maxChars: responseLimit, cancelEvent };
        const native = route?.connection;
        let timer;
        const entry = { frame: native ? null : frame };
        pending.add(entry);
        try {
            return await new Promise((resolve, reject) => {
                entry.reject = reject;
                timer = setTimeout(() => {
                    if (!native) cancelPage(frame, options.id);
                    reject(new Error("Remote session stats request timed out"));
                }, requestTimeoutMs + (native ? 0 : 1000));
                if (native) {
                    sendNative(route, options, requestTimeoutMs, check).then(resolve, reject);
                } else {
                    route?.check();
                    const script = `(${requestInPage.toString()})(${JSON.stringify(options)},${missingFile.toString()})`;
                    Promise.resolve(frame.executeJavaScript(script)).then(resolve, reject);
                }
            });
        } catch (error) {
            if (native) throw error;
            const message = String(error?.message ?? error);
            if (message.includes("Remote session stats source not found")) {
                throw Object.assign(new Error("Remote session stats source not found"), { code: "ENOENT" });
            }
            if (message.includes("Remote session log exceeds size limit")) {
                const limitError = new Error("Remote session log exceeds size limit");
                limitError.code = "SESSION_STATS_LOG_TOO_LARGE";
                throw limitError;
            }
            throw error;
        } finally {
            clearTimeout(timer);
            pending.delete(entry);
        }
    }

    async function request(frame, hostId, method, params, limits, route) {
        if (!ReadMethods.has(method)) throw new Error("Remote stats request unavailable");
        return send(frame, hostId, method, params, limits, route);
    }

    async function writeSnapshotRequest(frame, hostId, rolloutPath, threadId, options = {}, route) {
        const protocol = createSnapshotProtocol();
        const context = protocol.remoteContext(rolloutPath, threadId);
        if (!context || !validRemoteHost(hostId)
            || !options || typeof options !== "object" || Array.isArray(options)
            || options.consumerId !== undefined && (!protocol.normalizeThreadId(options.consumerId)
                || typeof options.active !== "boolean")
            || options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0)) {
            throw new Error("Invalid snapshot publication request");
        }
        const deadline = Date.now() + Math.min(5000, options.timeoutMs ?? 5000);
        const check = () => {
            if (disposed || options.signal?.aborted) throw new Error("Snapshot publication request cancelled");
            if (Date.now() >= deadline) throw new Error("Snapshot publication request timed out");
        };
        const rpc = async (method, params, maxChars = 65536) => {
            check();
            const result = await send(frame, hostId, method, params,
                { timeoutMs: Math.max(1, deadline - Date.now()), maxChars }, route, check);
            check();
            return result;
        };
        // Every marker is immutable; an expired-marker cleanup cannot unlink a newer renewal.
        const consumerId = options.consumerId && protocol.normalizeThreadId(options.consumerId);
        const file = protocol.requestPath(context.codexHome, threadId, randomUUID(), context.pathApi);
        const directories = [context.codexHome, context.directory, context.pathApi.dirname(file)];
        const metadataKey = (info, directory) => {
            if (info?.isDirectory !== directory || info.isFile !== !directory || info.isSymlink !== false
                || !Number.isFinite(info.createdAtMs) || info.createdAtMs < 0
                || !Number.isFinite(info.modifiedAtMs) || info.modifiedAtMs < 0) {
                throw new Error("Unsafe snapshot request destination");
            }
            return directory ? String(info.createdAtMs) : `${info.createdAtMs}:${info.modifiedAtMs}`;
        };
        const inspectDirectories = () => Promise.all(directories.map(async directory =>
            metadataKey(await rpc("fs/getMetadata", { path: directory }), true)));
        const directoryKeys = await inspectDirectories();
        const inspectFile = async () => {
            try { return metadataKey(await rpc("fs/getMetadata", { path: file }), false); }
            catch (error) { if (error.code === "ENOENT") return null; throw error; }
        };
        const before = await inspectFile();
        if (before !== null) throw new Error("Snapshot request destination already exists");
        const confirmedDirectories = await inspectDirectories();
        if (confirmedDirectories.some((key, index) => key !== directoryKeys[index])) {
            throw new Error("Snapshot request directory changed");
        }
        if (await inspectFile() !== before) throw new Error("Snapshot request destination changed");
        const marker = protocol.makeRequest(threadId, { now: Date.now(),
            ...(consumerId ? { consumerId, active: options.active, sequence: ++nextLeaseRevision } : {}) });
        if (!marker) throw new Error("Invalid snapshot publication request");
        check();
        await rpc("fs/writeFile", { path: file, dataBase64: Buffer.from(JSON.stringify(marker) + "\n").toString("base64") });
        return { requested: true };
    }

    function requestSnapshot(frame, hostId, rolloutPath, threadId, options = {}, route) {
        if (!options?.consumerId) return writeSnapshotRequest(frame, hostId, rolloutPath, threadId, options, route);
        const key = JSON.stringify([hostId, threadId, options.consumerId]);
        const previous = leases.get(key) ?? Promise.resolve();
        const task = previous.catch(() => {}).then(() =>
            writeSnapshotRequest(frame, hostId, rolloutPath, threadId, options, route));
        leases.set(key, task);
        task.finally(() => { if (leases.get(key) === task) leases.delete(key); }).catch(() => {});
        return task;
    }

    function connectionScope(connection) {
        const previous = connectionScopes.get(connection);
        if (previous) {
            try {
                previous.check?.();
                return previous;
            } catch { /* 宿主已切换认证状态，重新验证会话和路径。 */ }
        }
        const check = connection.captureRequestLifetime?.();
        if (connection.captureRequestLifetime !== undefined && typeof check !== "function") {
            throw new Error("Remote stats connection unavailable");
        }
        const scope = { id: ++nextConnectionId, check };
        connectionScopes.set(connection, scope);
        return scope;
    }

    function bind(frame, sender, hostId) {
        const unavailable = () => new Error("Remote stats connection unavailable");
        if (!validRemoteHost(hostId)) throw unavailable();
        const resolveConnection = () => {
            try {
                if (disposed || !frame || !sender || sender.isDestroyed?.() || frame !== sender.mainFrame) throw unavailable();
                const services = getWindowServices?.();
                if (typeof services?.getContextForWebContents !== "function") return null;
                if (services.isTrustedIpcSender?.(sender, frame) !== true) throw unavailable();
                const context = services.getContextForWebContents(sender);
                if (!context) throw unavailable();
                const registry = context.appServerConnectionRegistry;
                if (typeof registry?.getMaybeConnection !== "function") return null;
                const connection = registry.getMaybeConnection(hostId);
                if (typeof connection?.sendAppServerRequest !== "function") throw unavailable();
                return connection;
            } catch { throw unavailable(); }
        };
        // 固定同一窗口和连接，避免重连期间把已验证的路径交给另一个连接。
        const connection = resolveConnection();
        let scope;
        try { if (connection) scope = connectionScope(connection); }
        catch { throw unavailable(); }
        const check = () => {
            if (resolveConnection() !== connection) throw unavailable();
            try { scope?.check?.(); }
            catch { throw unavailable(); }
        };
        const route = { connection, check };
        return {
            connectionId: scope?.id,
            check,
            request: (method, params, limits) => request(frame, hostId, method, params, limits, route),
            requestSnapshot: (rolloutPath, threadId, options) =>
                requestSnapshot(frame, hostId, rolloutPath, threadId, options, route),
        };
    }

    function dispose() {
        if (disposed) return;
        disposed = true;
        for (const frame of new Set([...pending].map((entry) => entry.frame))) {
            if (frame) cancelPage(frame);
        }
        for (const entry of pending) entry.reject(new Error("Session stats disabled"));
        pending.clear();
    }
    return { request, requestSnapshot, bind, dispose };
}

module.exports = { createRemoteTransport };
