const fs = require('fs');
const path = require('path');
const { getClientIp } = require('./rateLimiter');
const { verifyJwtHS256 } = require('./clientAuth');

const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_EXACT = new Set([
    'password',
    'passwd',
    'pass',
    'pwd',
    'pws',
    'clave',
    'nuevaclave',
    'claveactual',
    'clavenueva',
    'vclave',
    'hashedpassword',
    'token',
    'accesstoken',
    'refreshtoken',
    'idtoken',
    'jwt',
    'secret',
    'jwtsecret',
    'authorization',
    'xapikey',
    'apikey',
    'xadminkey',
    'adminkey',
    'clientkey',
    'cookie',
    'setcookie'
]);

const SENSITIVE_KEY_SUBSTRINGS = [
    'password',
    'passwd',
    'clave',
    'secret',
    'apikey',
    'adminkey',
    'authorization',
    'token'
];

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function normalizeKeyForSensitivity(key) {
    return String(key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSensitiveKey(key) {
    const norm = normalizeKeyForSensitivity(key);
    if (!norm) return false;
    if (SENSITIVE_KEY_EXACT.has(norm)) return true;
    return SENSITIVE_KEY_SUBSTRINGS.some(sub => norm.includes(sub));
}

/**
 * Sanitiza recursivamente objetos, arrays y cadenas enmascarando claves sensibles
 * y acotando tamaño/profundidad para evitar logs excesivos o referencias circulares.
 */
function sanitizeValue(value, options = {}, depth = 0, seen = new WeakSet()) {
    const maxDepth = options.maxDepth ?? 8;
    const maxStringLength = options.maxStringLength ?? 2000;
    const maxArrayLength = options.maxArrayLength ?? 50;

    if (value === null || value === undefined) return value;

    if (typeof value === 'string') {
        if (value.length > maxStringLength) {
            return `${value.slice(0, maxStringLength)}...[truncated ${value.length - maxStringLength} chars]`;
        }
        return value;
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }

    if (value instanceof Date) {
        return isNaN(value.getTime()) ? null : value.toISOString();
    }

    if (Buffer.isBuffer(value)) {
        return `[Buffer ${value.length} bytes]`;
    }

    if (typeof value !== 'object') {
        return String(value);
    }

    if (seen.has(value)) {
        return '[Circular]';
    }

    if (depth >= maxDepth) {
        return '[MaxDepth]';
    }

    seen.add(value);

    if (Array.isArray(value)) {
        const sliced = value.slice(0, maxArrayLength).map(item =>
            sanitizeValue(item, options, depth + 1, seen)
        );
        if (value.length > maxArrayLength) {
            sliced.push(`[...${value.length - maxArrayLength} more items]`);
        }
        return sliced;
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
        if (isSensitiveKey(k)) {
            out[k] = REDACTED;
        } else {
            out[k] = sanitizeValue(v, options, depth + 1, seen);
        }
    }
    return out;
}

function sanitizeHeaders(headers) {
    if (!headers || typeof headers !== 'object') return {};
    return sanitizeValue(headers, { maxDepth: 2, maxStringLength: 500 });
}

function resolveJwtSecret() {
    return process.env.JWT_SECRET || 'liqsys_secret_jwt_key_2026';
}

/**
 * Extrae usuario y rol del request:
 * 1. req.user (si el middleware de auth ya decodificó el JWT)
 * 2. Authorization: Bearer <jwt> verificado con HS256 (incluso cuando REQUIRE_AUTH=false)
 * 3. req.isAdmin (X-Admin-Key)
 * 4. Fallback en /auth/login o /login usando body.usr (nunca password)
 */
function extractActorFromRequest(req) {
    let payload = req && req.user ? req.user : null;

    if (!payload && req) {
        const authHeader = typeof req.get === 'function'
            ? req.get('Authorization')
            : (req.headers && (req.headers.authorization || req.headers.Authorization));
        if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
            const token = authHeader.substring(7).trim();
            payload = verifyJwtHS256(token, resolveJwtSecret());
        }
    }

    if (payload && typeof payload === 'object') {
        const usuario = payload.sub || payload.userName || payload.usr || payload.usuario || payload.email || null;
        const rol = payload.role !== undefined ? payload.role :
            (payload.rol !== undefined ? payload.rol :
            (payload.idRol !== undefined ? payload.idRol : null));
        return {
            usuario: usuario !== null && usuario !== undefined ? String(usuario) : null,
            rol: rol !== null && rol !== undefined ? rol : null
        };
    }

    if (req && req.isAdmin) {
        return { usuario: 'admin', rol: 'admin' };
    }

    const rawPath = (req && (req.originalUrl || req.path || '')).split('?')[0].toLowerCase();
    if ((rawPath.endsWith('/auth/login') || rawPath.endsWith('/login')) && req.body && req.body.usr) {
        return { usuario: String(req.body.usr).trim(), rol: null };
    }

    return { usuario: null, rol: null };
}

function formatLocalDate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getAuditLogDir(customDir) {
    if (customDir) return path.resolve(customDir);
    if (process.env.AUDIT_LOG_DIR) return path.resolve(process.env.AUDIT_LOG_DIR);
    return path.resolve(__dirname, '..', 'logs');
}

function getRetentionDays(customDays) {
    const raw = customDays !== undefined ? customDays : process.env.AUDIT_RETENTION_DAYS;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 1) {
        return Math.floor(parsed);
    }
    return 60;
}

const AUDIT_FILE_REGEX = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/;

/**
 * Elimina archivos audit-YYYY-MM-DD.jsonl más antiguos que retentionDays de forma asíncrona.
 */
async function cleanupOldAuditFiles(logDir, retentionDays, now = new Date()) {
    try {
        const entries = await fs.promises.readdir(logDir);
        const cutoffMs = new Date(
            now.getFullYear(),
            now.getMonth(),
            now.getDate() - retentionDays,
            0, 0, 0
        ).getTime();

        for (const name of entries) {
            const match = name.match(AUDIT_FILE_REGEX);
            if (!match) continue;
            const [y, m, d] = match[1].split('-').map(Number);
            const fileDateMs = new Date(y, m - 1, d, 0, 0, 0).getTime();
            if (fileDateMs < cutoffMs) {
                await fs.promises.unlink(path.join(logDir, name)).catch(() => {});
            }
        }
    } catch (_) {
        // Nunca lanzar errores de limpieza
    }
}

/**
 * Crea un escritor asíncrono no bloqueante de auditoría en JSONL con rotación diaria.
 */
function createAuditWriter(options = {}) {
    let lastCleanupDate = null;

    async function writeEntry(entry) {
        const logDir = getAuditLogDir(options.logDir);
        const retentionDays = getRetentionDays(options.retentionDays);
        const now = options.now ? options.now() : new Date();
        const dateKey = formatLocalDate(now);
        const filePath = path.join(logDir, `audit-${dateKey}.jsonl`);

        try {
            await fs.promises.mkdir(logDir, { recursive: true });
            await fs.promises.appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');

            if (lastCleanupDate !== dateKey) {
                lastCleanupDate = dateKey;
                cleanupOldAuditFiles(logDir, retentionDays, now).catch(() => {});
            }
        } catch (err) {
            // Un fallo de disco jamás debe romper ni propagar excepciones al flujo HTTP
            if (options.onError) {
                options.onError(err);
            } else if (process.env.NODE_ENV !== 'test') {
                console.warn('[AUDIT] No se pudo escribir registro de auditoría:', err.message);
            }
        }
    }

    return { writeEntry };
}

function extractErrorDetailFromBody(body) {
    if (!body) return null;
    if (typeof body === 'string') {
        try {
            const parsed = JSON.parse(body);
            return extractErrorDetailFromBody(parsed);
        } catch (_) {
            const trimmed = body.trim();
            return trimmed ? trimmed.slice(0, 500) : null;
        }
    }
    if (typeof body === 'object') {
        const msg = body.error || body.message || body.details;
        const code = body.code || body.errorCode;
        if (msg && code !== undefined && code !== null && !String(msg).includes(String(code))) {
            return `${code}: ${msg}`;
        }
        if (msg) return String(msg);
        if (code !== undefined && code !== null) return String(code);
    }
    return null;
}

/**
 * Middleware global de auditoría HTTP.
 * Intercepta todas las peticiones mutantes (POST/PUT/PATCH/DELETE), login/cambio de clave,
 * y peticiones GET que terminen en error (status >= 400).
 */
function createAuditMiddleware(options = {}) {
    const writer = options.writer || createAuditWriter(options);

    return (req, res, next) => {
        const enabled = options.enabled !== undefined
            ? Boolean(options.enabled)
            : (process.env.AUDIT_ENABLED !== 'false');

        if (!enabled) {
            return next();
        }

        const logGetErrors = options.logGetErrors !== undefined
            ? Boolean(options.logGetErrors)
            : (process.env.AUDIT_LOG_GET_ERRORS !== 'false');

        const startTime = Date.now();
        let capturedError = null;
        let capturedLoginUser = null;

        // Interceptar res.json y res.send de forma transparente para capturar detalle de error o usuario autenticado
        const origJson = res.json.bind(res);
        res.json = function auditWrappedJson(body) {
            try {
                if (res.statusCode >= 400 && !capturedError) {
                    capturedError = extractErrorDetailFromBody(body);
                } else if (body && typeof body === 'object' && body.user && typeof body.user === 'object') {
                    capturedLoginUser = {
                        usuario: body.user.userName || body.user.usr || null,
                        rol: body.user.role !== undefined ? body.user.role : null
                    };
                }
            } catch (_) {
                // No interferir con la respuesta
            }
            return origJson(body);
        };

        const origSend = res.send.bind(res);
        res.send = function auditWrappedSend(body) {
            try {
                if (res.statusCode >= 400 && !capturedError) {
                    capturedError = extractErrorDetailFromBody(body);
                }
            } catch (_) {
                // No interferir con la respuesta
            }
            return origSend(body);
        };

        res.on('finish', () => {
            try {
                const method = (req.method || 'GET').toUpperCase();
                const status = res.statusCode || 200;
                const isMutating = MUTATING_METHODS.has(method);
                const isGetError = method === 'GET' && status >= 400 && logGetErrors;

                if (!isMutating && !isGetError) {
                    return;
                }

                const rawPath = (req.originalUrl || req.url || req.path || '/').split('?')[0];
                const actor = extractActorFromRequest(req);
                const usuario = actor.usuario || (capturedLoginUser && capturedLoginUser.usuario) || null;
                const rol = actor.rol !== null ? actor.rol : (capturedLoginUser ? capturedLoginUser.rol : null);

                const projectKey = typeof req.get === 'function'
                    ? (req.get('x-project-key') || null)
                    : ((req.headers && req.headers['x-project-key']) || null);

                // Priorizar detalle real de error (incluyendo ORA-...) capturado en res.locals.auditError
                const errorDetail = status >= 400
                    ? ((res.locals && res.locals.auditError) || capturedError || `HTTP ${status}`)
                    : null;

                const entry = {
                    timestamp: new Date().toISOString(),
                    requestId: req.id || null,
                    metodo: method,
                    ruta: rawPath,
                    query: sanitizeValue(req.query || {}),
                    body: isMutating ? sanitizeValue(req.body !== undefined ? req.body : null) : null,
                    status,
                    duracionMs: Date.now() - startTime,
                    ip: getClientIp(req),
                    projectKey: projectKey ? String(projectKey).trim() : null,
                    usuario,
                    rol,
                    error: errorDetail ? sanitizeValue(String(errorDetail), { maxStringLength: 1000 }) : null
                };

                // Escritura totalmente asíncrona y no bloqueante
                Promise.resolve(writer.writeEntry(entry)).catch(() => {});
            } catch (_) {
                // Jamás afectar el ciclo de vida del servidor
            }
        });

        next();
    };
}

function parseDateBound(raw, isEndOfDay) {
    if (!raw) return null;
    const str = String(raw).trim();
    if (!str) return null;

    const dateOnly = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
        const y = parseInt(dateOnly[1], 10);
        const m = parseInt(dateOnly[2], 10) - 1;
        const d = parseInt(dateOnly[3], 10);
        return isEndOfDay
            ? new Date(y, m, d, 23, 59, 59, 999)
            : new Date(y, m, d, 0, 0, 0, 0);
    }

    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? null : parsed;
}

function matchesStatusFilter(entryStatus, statusFilter) {
    if (statusFilter === undefined || statusFilter === null || statusFilter === '') return true;
    const str = String(statusFilter).trim().toLowerCase();
    if (str === 'error' || str === 'errors') return entryStatus >= 400;
    if (/^[1-5]xx$/.test(str)) {
        const prefix = parseInt(str[0], 10) * 100;
        return entryStatus >= prefix && entryStatus < prefix + 100;
    }
    const exact = Number(str);
    if (!Number.isNaN(exact)) {
        return entryStatus === exact;
    }
    return true;
}

/**
 * Consulta registros de auditoría desde los archivos JSONL diarios, ordenados del más reciente al más antiguo.
 */
async function queryAuditLogs(filters = {}, options = {}) {
    const logDir = getAuditLogDir(options.logDir);
    const desdeDate = parseDateBound(filters.desde, false);
    const hastaDate = parseDateBound(filters.hasta, true);
    const usuarioFilter = filters.usuario ? String(filters.usuario).trim().toLowerCase() : null;
    const rutaFilter = filters.ruta ? String(filters.ruta).trim().toLowerCase() : null;
    const metodoFilter = filters.metodo ? String(filters.metodo).trim().toUpperCase() : null;
    const projectKeyFilter = filters.projectKey ? String(filters.projectKey).trim().toLowerCase() : null;
    const statusFilter = filters.status;

    const rawLimit = Number(filters.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 1000) : 100;
    const rawOffset = Number(filters.offset);
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

    let fileNames = [];
    try {
        const entries = await fs.promises.readdir(logDir);
        fileNames = entries
            .filter(name => AUDIT_FILE_REGEX.test(name))
            .sort()
            .reverse(); // Más recientes primero
    } catch (err) {
        if (err && err.code === 'ENOENT') {
            return { total: 0, limit, offset, items: [] };
        }
        throw err;
    }

    const desdeDayStr = desdeDate ? formatLocalDate(desdeDate) : null;
    const hastaDayStr = hastaDate ? formatLocalDate(hastaDate) : null;

    const matched = [];
    for (const fileName of fileNames) {
        const dayStr = fileName.match(AUDIT_FILE_REGEX)[1];
        // Permitir +/- 1 día en filtro de nombre de archivo para evitar problemas de borde UTC vs local
        if (hastaDayStr && dayStr > hastaDayStr) {
            const nextDay = new Date(hastaDate.getTime() + 86400000);
            if (dayStr > formatLocalDate(nextDay)) continue;
        }
        if (desdeDayStr && dayStr < desdeDayStr) {
            const prevDay = new Date(desdeDate.getTime() - 86400000);
            if (dayStr < formatLocalDate(prevDay)) break;
        }

        let rawContent = '';
        try {
            rawContent = await fs.promises.readFile(path.join(logDir, fileName), 'utf8');
        } catch (_) {
            continue;
        }

        const lines = rawContent.split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line) continue;
            let entry;
            try {
                entry = JSON.parse(line);
            } catch (_) {
                continue;
            }

            if (desdeDate || hastaDate) {
                const ts = new Date(entry.timestamp);
                if (isNaN(ts.getTime())) continue;
                if (desdeDate && ts < desdeDate) continue;
                if (hastaDate && ts > hastaDate) continue;
            }

            if (usuarioFilter && !String(entry.usuario || '').toLowerCase().includes(usuarioFilter)) {
                continue;
            }
            if (rutaFilter && !String(entry.ruta || '').toLowerCase().includes(rutaFilter)) {
                continue;
            }
            if (metodoFilter && String(entry.metodo || '').toUpperCase() !== metodoFilter) {
                continue;
            }
            if (projectKeyFilter && String(entry.projectKey || '').toLowerCase() !== projectKeyFilter) {
                continue;
            }
            if (!matchesStatusFilter(entry.status, statusFilter)) {
                continue;
            }

            matched.push(entry);
        }
    }

    // Ordenar estrictamente por timestamp descendente
    matched.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

    const total = matched.length;
    const items = matched.slice(offset, offset + limit);

    return { total, limit, offset, items };
}

/**
 * Handler Express para GET /api/audit (protegido por adminAuthMiddleware).
 */
async function queryAuditHandler(req, res, next) {
    try {
        const q = req.query || {};
        const result = await queryAuditLogs({
            desde: q.desde,
            hasta: q.hasta,
            usuario: q.usuario,
            ruta: q.ruta,
            metodo: q.metodo,
            status: q.status,
            projectKey: q.projectKey || q.project_key,
            limit: q.limit,
            offset: q.offset
        });

        res.status(200).json({
            status: 'ok',
            ...result
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    REDACTED,
    isSensitiveKey,
    sanitizeValue,
    sanitizeHeaders,
    extractActorFromRequest,
    formatLocalDate,
    getAuditLogDir,
    getRetentionDays,
    cleanupOldAuditFiles,
    createAuditWriter,
    createAuditMiddleware,
    auditMiddleware: createAuditMiddleware(),
    queryAuditLogs,
    queryAuditHandler
};
