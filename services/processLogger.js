const oracledb = require('oracledb');
const database = require('./database');
const spapi = require('../db_apis/sp');
const { isSensitiveKey } = require('./auditLogger');

/**
 * SPs que ya insertan y actualizan su propio registro en LOGPROC dentro de Oracle.
 * Se excluyen explícitamente para evitar filas duplicadas en view/logProcesos.
 */
const SELF_LOGGING_SPS = new Set([
    'MOD_LIQUIDACION.LIQ_PRINCIPAL',
    'MOD_TRANS_NOV.PRINCIPAL'
]);

/**
 * SPs batch que NO registran en LOGPROC por sí solos en Oracle y deben
 * quedar visibles en el Monitor de Procesos (view/logProcesos).
 */
const BATCH_LOG_SPS = new Set([
    'MOD_REPORTES.CARGA_RESUMENLIQ',
    'MOD_REPORTES.CARGA_JSNOLIQ',
    'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED',
    'MOD_EXPORTACION.GENERA_ARCHIVO_IPSST',
    'MOD_EXPORTACION.GENERA_ARCHIVO_IPSST_DDJJ',
    'MOD_CAMBIO_PERIODO.P_CAMBIO_PERIODO',
    'MOD_ACREDITACION.P_GENERACION_ACRED_BCO',
    'PKG_DDJJ_PREVISIONAL.CARGA_RESUMEN',
    'PKG_DDJJ_PREVISIONAL.CARGA_DDJJ'
]);

// Estrategia de inserción en LOGPROC.ID:
// 'trigger' -> omite ID (si existe trigger BEFORE INSERT / secuencia en Oracle)
// 'max_id'  -> usa (SELECT NVL(MAX(ID), 0) + 1 FROM LOGPROC) si ID es NOT NULL sin trigger (ORA-01400)
let idInsertStrategy = 'trigger';

function _resetIdStrategy() {
    idInsertStrategy = 'trigger';
}

function normalizeSpName(spConfig, spName) {
    const raw = (spConfig && spConfig.sp_name) || spName || '';
    return String(raw).trim().toUpperCase();
}

/**
 * Determina si un SP debe envolverse con registro automático en LOGPROC.
 */
function shouldLogProceso(spConfig, spName) {
    if (!spConfig || typeof spConfig !== 'object') return false;
    const normSp = normalizeSpName(spConfig, spName);

    // Nunca duplicar registros para SPs que ya escriben solos en Oracle
    if (SELF_LOGGING_SPS.has(normSp)) return false;

    if (spConfig.logProceso === false) return false;
    if (spConfig.logProceso === true) return true;

    return BATCH_LOG_SPS.has(normSp);
}

/**
 * Formatea cualquier representación de período a 'MM/YYYY' (ej: '11/2026')
 * para que el evaluador del flujo en liq-panel pueda matchear por período.
 */
function formatPeriodoMMYYYY(val) {
    if (val === undefined || val === null || val === '') return null;

    if (val instanceof Date && !isNaN(val.getTime())) {
        let month = val.getMonth() + 1;
        let year = val.getFullYear();
        if (
            val.getUTCHours() === 0 &&
            val.getUTCMinutes() === 0 &&
            val.getUTCSeconds() === 0 &&
            val.getHours() !== 0
        ) {
            month = val.getUTCMonth() + 1;
            year = val.getUTCFullYear();
        }
        return `${String(month).padStart(2, '0')}/${year}`;
    }

    const str = String(val).trim();
    if (!str) return null;

    // DD/MM/YYYY o D/M/YYYY
    const dmy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) {
        return `${String(parseInt(dmy[2], 10)).padStart(2, '0')}/${dmy[3]}`;
    }

    // MM/YYYY o M/YYYY
    const my = str.match(/^(\d{1,2})\/(\d{4})$/);
    if (my) {
        return `${String(parseInt(my[1], 10)).padStart(2, '0')}/${my[2]}`;
    }

    // YYYY-MM-DD o YYYY-MM-DDTHH:mm...
    const iso = str.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?(?:T.*)?$/);
    if (iso) {
        if (str.includes('T')) {
            const d = new Date(str);
            if (!isNaN(d.getTime())) {
                return formatPeriodoMMYYYY(d);
            }
        }
        return `${String(parseInt(iso[2], 10)).padStart(2, '0')}/${iso[1]}`;
    }

    // Compacto YYYYMM o MMYYYY
    if (/^\d{6}$/.test(str)) {
        const firstFour = parseInt(str.slice(0, 4), 10);
        const lastTwo = parseInt(str.slice(4, 6), 10);
        if (firstFour >= 1990 && firstFour <= 2100 && lastTwo >= 1 && lastTwo <= 12) {
            return `${String(lastTwo).padStart(2, '0')}/${firstFour}`;
        }
        const firstTwo = parseInt(str.slice(0, 2), 10);
        const lastFour = parseInt(str.slice(2, 6), 10);
        if (lastFour >= 1990 && lastFour <= 2100 && firstTwo >= 1 && firstTwo <= 12) {
            return `${String(firstTwo).padStart(2, '0')}/${lastFour}`;
        }
    }

    return str;
}

function findParamByMatcher(sources, predicate) {
    for (const src of sources) {
        if (!src || typeof src !== 'object') continue;
        for (const [k, v] of Object.entries(src)) {
            if (v === undefined || v === null || v === '') continue;
            if (typeof v === 'object' && !(v instanceof Date)) continue; // saltar BIND_OUT
            if (predicate(k.toLowerCase())) {
                return v;
            }
        }
    }
    return undefined;
}

function truncateText(str, maxLen = 400) {
    const s = String(str || '');
    if (s.length <= maxLen) return s;
    return `${s.slice(0, Math.max(0, maxLen - 3))}...`;
}

/**
 * Construye el resumen legible para LOGPROC.BINDS (expuesto como Parametros en view/logProcesos).
 * Garantiza el formato 'Periodo: MM/YYYY' al inicio cuando existe período.
 */
function formatProcessParams(binds, context, meta = {}) {
    const sources = [binds, context];
    const parts = [];

    const rawPeriodo = findParamByMatcher(
        sources,
        k => k.includes('periodo') || k === 'vper' || k === 'per'
    );
    const periodoFmt = formatPeriodoMMYYYY(rawPeriodo);
    if (periodoFmt) {
        parts.push(`Periodo: ${periodoFmt}`);
    }

    const rawTipoLiq = findParamByMatcher(
        sources,
        k => k.includes('tipoliq') || k.includes('tipoliquidacion')
    );
    if (rawTipoLiq !== undefined) {
        parts.push(`TipoLiq: ${rawTipoLiq}`);
    }

    const rawAdic = findParamByMatcher(
        sources,
        k => k.includes('grupoadi') || k.includes('grupoadic') || k.includes('grupoadicional')
    );
    if (rawAdic !== undefined) {
        parts.push(`Adic: ${rawAdic}`);
    }

    const rawGrupoRep = findParamByMatcher(
        sources,
        k => k.includes('gruporep')
    );
    if (rawGrupoRep !== undefined) {
        parts.push(`GrupoRep: ${rawGrupoRep}`);
    }

    const rawRep = findParamByMatcher(
        sources,
        k => (k === 'rep' || k === 'vidrep' || k === 'vrep' || k === 'idrep' || k === 'reparticionid' || k === 'vrep_liq')
    );
    if (rawRep !== undefined) {
        parts.push(`Rep: ${rawRep}`);
    }

    const rawIdLiq = findParamByMatcher(
        sources,
        k => k === 'idliq' || k === 'vidliq' || k === 'liqid'
    );
    if (rawIdLiq !== undefined) {
        parts.push(`IdLiq: ${rawIdLiq}`);
    }

    const rawLey = findParamByMatcher(
        sources,
        k => k === 'ley' || k === 'vley'
    );
    if (rawLey !== undefined) {
        parts.push(`Ley: ${rawLey}`);
    }

    const rawCuotas = findParamByMatcher(
        sources,
        k => k.includes('cuota')
    );
    if (rawCuotas !== undefined) {
        parts.push(`Cuotas: ${rawCuotas}`);
    }

    // Si el SP no tenía ninguno de los parámetros estándar anteriores, incluir un resumen sanitizado acotado
    if (parts.length === 0 && binds && typeof binds === 'object') {
        for (const [k, v] of Object.entries(binds)) {
            if (v === undefined || v === null || v === '') continue;
            if (typeof v === 'object' && !(v instanceof Date)) continue;
            if (isSensitiveKey(k)) continue;
            const formatted = v instanceof Date ? formatPeriodoMMYYYY(v) : String(v);
            parts.push(`${k}: ${formatted}`);
            if (parts.length >= 6) break;
        }
    }

    if (meta && meta.usuario) {
        parts.push(`Usuario: ${String(meta.usuario).trim()}`);
    }

    return truncateText(parts.join(' | ') || 'Sin parametros', 320);
}

function extractReturnedId(result) {
    if (!result || !result.outBinds) return null;
    const raw = result.outBinds.outId !== undefined ? result.outBinds.outId : result.outBinds.id;
    const val = Array.isArray(raw) ? raw[0] : raw;
    return (val !== undefined && val !== null) ? val : null;
}

function isNullIdConstraintError(err) {
    if (!err) return false;
    const msg = String(err.message || '');
    return err.errorNum === 1400 || msg.includes('ORA-01400');
}

/**
 * Inserta fila inicial en LOGPROC con FIN = NULL (view/logProcesos lo muestra como 'En ejecucion').
 * Tolerante a fallos: si falla la escritura en LOGPROC devuelve null y nunca interrumpe el SP.
 */
async function registrarInicioProceso({ spLabel, parametros, tipo = 1, db = database }) {
    const cleanSp = truncateText(spLabel || 'SP_BATCH', 120);
    const cleanParams = truncateText(parametros || '', 400);
    const sqlTrigger = `
        INSERT INTO LOGPROC (SP, INICIO, FIN, BINDS, TIPO)
        VALUES (:sp, SYSDATE, NULL, :binds, :tipo)
        RETURNING ID INTO :outId
    `;
    const sqlMaxId = `
        INSERT INTO LOGPROC (ID, SP, INICIO, FIN, BINDS, TIPO)
        VALUES ((SELECT NVL(MAX(ID), 0) + 1 FROM LOGPROC), :sp, SYSDATE, NULL, :binds, :tipo)
        RETURNING ID INTO :outId
    `;

    const buildBinds = () => ({
        sp: cleanSp,
        binds: cleanParams,
        tipo,
        outId: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
    });

    try {
        const sql = idInsertStrategy === 'max_id' ? sqlMaxId : sqlTrigger;
        const result = await db.simpleExecute(sql, buildBinds(), { autoCommit: true });
        return extractReturnedId(result);
    } catch (err) {
        if (idInsertStrategy === 'trigger' && isNullIdConstraintError(err)) {
            idInsertStrategy = 'max_id';
            try {
                const retryRes = await db.simpleExecute(sqlMaxId, buildBinds(), { autoCommit: true });
                return extractReturnedId(retryRes);
            } catch (retryErr) {
                console.warn('[LOGPROC] No se pudo registrar inicio de proceso (fallback max_id):', retryErr.message);
                return null;
            }
        }
        console.warn('[LOGPROC] No se pudo registrar inicio de proceso:', err.message);
        return null;
    }
}

/**
 * Marca la fila de LOGPROC como finalizada seteando FIN = SYSDATE
 * (view/logProcesos muestra Estado = 'Terminado').
 */
async function registrarFinProceso({ logId, db = database }) {
    if (logId === null || logId === undefined) return false;
    try {
        await db.simpleExecute(
            `UPDATE LOGPROC SET FIN = SYSDATE WHERE ID = :id`,
            { id: logId },
            { autoCommit: true }
        );
        return true;
    } catch (err) {
        console.warn('[LOGPROC] No se pudo registrar fin de proceso:', err.message);
        return false;
    }
}

/**
 * Marca la fila de LOGPROC con FIN = SYSDATE y registra el detalle del error en BINDS,
 * preservando 'Periodo: MM/YYYY' al principio del texto.
 */
async function registrarErrorProceso({ logId, parametros, errorDetail, db = database }) {
    if (logId === null || logId === undefined) return false;
    const cleanErr = String(errorDetail || 'Error en ejecucion').replace(/\s+/g, ' ').trim();
    const baseParams = truncateText(parametros || '', 260);
    const updatedBinds = truncateText(
        baseParams ? `${baseParams} | [ERROR] ${cleanErr}` : `[ERROR] ${cleanErr}`,
        400
    );

    try {
        await db.simpleExecute(
            `UPDATE LOGPROC SET FIN = SYSDATE, BINDS = :binds WHERE ID = :id`,
            { id: logId, binds: updatedBinds },
            { autoCommit: true }
        );
        return true;
    } catch (err) {
        console.warn('[LOGPROC] No se pudo registrar error de proceso:', err.message);
        return false;
    }
}

/**
 * Wrapper reutilizable que envuelve la ejecución de un SP batch con registro
 * automático en LOGPROC:
 *   1. INSERT inicial (FIN = NULL -> 'En ejecucion' en view/logProcesos)
 *   2. Ejecución del SP
 *   3. UPDATE final (FIN = SYSDATE -> 'Terminado', o con '[ERROR] ...' si falló)
 *
 * Nunca bloquea la ejecución del SP si el log en LOGPROC falla.
 */
async function ejecutarSPConLogProceso({
    spName,
    spConfig,
    context,
    usuario = null,
    executor = null,
    db = database
}) {
    const spLabel = (spConfig && spConfig.sp_name ? spConfig.sp_name.trim().toUpperCase() : null) || spName || 'SP_BATCH';
    const tipo = (spConfig && spConfig.logProcesoTipo !== undefined) ? spConfig.logProcesoTipo : 1;

    let previewBinds = null;
    try {
        previewBinds = spConfig ? spapi.getSQLbinds(context, spConfig) : null;
    } catch (_) {
        previewBinds = null;
    }

    const parametros = formatProcessParams(previewBinds, context, { usuario });
    const logId = await registrarInicioProceso({ spLabel, parametros, tipo, db });

    const runSp = typeof executor === 'function'
        ? executor
        : () => spapi.execStoreProcedure(context, spConfig);

    try {
        const result = await runSp();
        const isSpError = Boolean(result && ((result.status && result.status >= 400) || result.error));

        if (isSpError) {
            const errMsg = result.error || `HTTP ${result.status}`;
            await registrarErrorProceso({ logId, parametros, errorDetail: errMsg, db });
        } else {
            await registrarFinProceso({ logId, db });
        }

        return result;
    } catch (err) {
        const errCode = err && (err.code || (err.errorNum ? `ORA-${String(err.errorNum).padStart(5, '0')}` : null));
        const errMsg = (errCode && err.message && !String(err.message).includes(String(errCode)))
            ? `${errCode}: ${err.message}`
            : (err && err.message ? err.message : String(err));

        await registrarErrorProceso({ logId, parametros, errorDetail: errMsg, db });
        throw err;
    }
}

module.exports = {
    SELF_LOGGING_SPS,
    BATCH_LOG_SPS,
    shouldLogProceso,
    formatPeriodoMMYYYY,
    formatProcessParams,
    registrarInicioProceso,
    registrarFinProceso,
    registrarErrorProceso,
    ejecutarSPConLogProceso,
    _resetIdStrategy
};
