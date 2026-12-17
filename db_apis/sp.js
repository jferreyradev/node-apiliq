const database = require('../services/database');
const oracledb = require('oracledb');

function getEffectiveInParams(sp) {
    if (!sp || !Array.isArray(sp.in_param)) return [];
    const outParams = Array.isArray(sp.out_param) ? sp.out_param : [];
    if (outParams.length === 0) return sp.in_param;

    const outNorms = new Set(outParams.map(o => {
        const u = String(o).toUpperCase();
        if (u === 'VALORSALIDA') return 'SALIDA';
        if (u === 'VALORERROR') return 'ERROR';
        return normalizeParamName(o).toUpperCase();
    }));

    return sp.in_param.filter(inP => {
        const normIn = normalizeParamName(inP).toUpperCase();
        return !outNorms.has(normIn);
    });
}

function getSQLcall(sp) {
    const spName = (sp && sp.sp_name ? sp.sp_name : '').trim();
    const params = [];

    const inParams = getEffectiveInParams(sp);
    inParams.forEach(element => {
        params.push(':' + element);
    });

    if (sp && sp.out_param && Array.isArray(sp.out_param)) {
        sp.out_param.forEach(element => {
            params.push(':' + element);
        });
    }

    return `BEGIN ${spName}(${params.join(', ')}); END;`;
}

function normalizeParamName(str) {
    if (!str) return '';
    let s = String(str).trim();

    // Quitar prefijos explícitos de parámetro PL/SQL sin dañar palabras reales que inician con 'v' (ej: Valor, Vto)
    if (/^[vp]_/i.test(s)) {
        s = s.replace(/^[vp]_/i, '');
    } else if (/^[vp][A-Z]/.test(s)) {
        s = s.slice(1);
    } else if (/^[vp]id/i.test(s)) {
        s = s.slice(1);
    } else if (/^v[a-z]/i.test(s)) {
        if (!/^(valor|vto|venc|vig|verif|version|varchar|var|vincul|vacac|visible)/i.test(s)) {
            s = s.slice(1);
        }
    }

    s = s.toLowerCase().replace(/[^a-z0-9]/g, '');

    // Quitar prefijo o sufijo 'id' solo si queda una raíz no vacía (preserva 'Id' / 'vID' como 'id')
    if (s.length > 2 && s.startsWith('id')) {
        s = s.slice(2);
    }
    if (s.length > 2 && s.endsWith('id')) {
        s = s.slice(0, -2);
    }

    return s;
}

function coerceValueForBind(val, paramName) {
    if (val === undefined || val === null || val === '') {
        return null;
    }

    const lower = String(paramName || '').toLowerCase();
    const isPeriodoField = lower.includes('periodo') || lower === 'vper' || lower === 'per';
    const isDateField = isPeriodoField || lower.includes('fecha') || lower.includes('fec') || lower.includes('vto');
    const isNumericParam = !isDateField && (
        lower.includes('id') || lower.includes('tipo') || lower.includes('grupo') ||
        lower.includes('ley') || lower.includes('cuota') || lower.includes('nro') ||
        lower.includes('valor') || lower.includes('cant') || lower.includes('lote') ||
        lower.includes('rep') || lower.includes('ord') || lower.includes('cod') ||
        lower.includes('cat') || lower.includes('imp')
    );

    if (val instanceof Date) {
        let year = val.getFullYear();
        let month = val.getMonth();
        let day = val.getDate();
        if (
            val.getUTCHours() === 0 &&
            val.getUTCMinutes() === 0 &&
            val.getUTCSeconds() === 0 &&
            val.getHours() !== 0
        ) {
            year = val.getUTCFullYear();
            month = val.getUTCMonth();
            day = val.getUTCDate();
        }
        if (isPeriodoField) {
            return new Date(year, month, 1, 0, 0, 0);
        }
        return new Date(year, month, day, 0, 0, 0);
    }

    if (typeof val === 'boolean') {
        return val ? 1 : 0;
    }

    if (typeof val === 'string') {
        const trimmed = val.trim();

        if (trimmed === '' && (isDateField || isNumericParam)) {
            return null;
        }

        // 1. Fecha ISO YYYY-MM-DD (sin hora -> medianoche local; si es periodo, día siempre 01)
        const isoDateOnly = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
        if (isoDateOnly) {
            const year = parseInt(isoDateOnly[1], 10);
            const month = parseInt(isoDateOnly[2], 10) - 1;
            const day = isPeriodoField ? 1 : parseInt(isoDateOnly[3], 10);
            const d = new Date(year, month, day, 0, 0, 0);
            if (!isNaN(d.getTime())) return d;
        }

        // 1b. Fecha ISO con hora YYYY-MM-DDTHH:mm...
        if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
            const d = new Date(trimmed);
            if (!isNaN(d.getTime())) {
                let year = d.getFullYear();
                let month = d.getMonth();
                let day = d.getDate();
                if (
                    d.getUTCHours() === 0 &&
                    d.getUTCMinutes() === 0 &&
                    d.getUTCSeconds() === 0 &&
                    d.getHours() !== 0
                ) {
                    year = d.getUTCFullYear();
                    month = d.getUTCMonth();
                    day = d.getUTCDate();
                }
                if (isPeriodoField) {
                    return new Date(year, month, 1, 0, 0, 0);
                }
                return new Date(year, month, day, 0, 0, 0);
            }
        }

        // 2. Fecha DD/MM/YYYY o D/M/YYYY (si es periodo, día siempre 01)
        const dmyMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
        if (dmyMatch) {
            const day = isPeriodoField ? 1 : parseInt(dmyMatch[1], 10);
            const month = parseInt(dmyMatch[2], 10) - 1;
            const year = parseInt(dmyMatch[3], 10);
            const d = new Date(year, month, day, 0, 0, 0);
            if (!isNaN(d.getTime())) return d;
        }

        // 3. Periodo YYYY-MM -> Día 01 fijo
        const ymMatch = trimmed.match(/^(\d{4})-(\d{1,2})$/);
        if (isDateField && ymMatch) {
            const year = parseInt(ymMatch[1], 10);
            const month = parseInt(ymMatch[2], 10) - 1;
            const d = new Date(year, month, 1, 0, 0, 0);
            if (!isNaN(d.getTime())) return d;
        }

        // 4. Periodo MM/YYYY o M/YYYY -> Día 01 fijo
        const myMatch = trimmed.match(/^(\d{1,2})\/(\d{4})$/);
        if (isDateField && myMatch) {
            const month = parseInt(myMatch[1], 10) - 1;
            const year = parseInt(myMatch[2], 10);
            const d = new Date(year, month, 1, 0, 0, 0);
            if (!isNaN(d.getTime())) return d;
        }

        // 4b. Periodo compacto YYYYMM (ej: 202609) o MMYYYY (ej: 092026) -> Día 01 fijo
        if (isPeriodoField && /^\d{6}$/.test(trimmed)) {
            const firstFour = parseInt(trimmed.slice(0, 4), 10);
            const lastTwo = parseInt(trimmed.slice(4, 6), 10);
            if (firstFour >= 1990 && firstFour <= 2100 && lastTwo >= 1 && lastTwo <= 12) {
                return new Date(firstFour, lastTwo - 1, 1, 0, 0, 0);
            }
            const firstTwo = parseInt(trimmed.slice(0, 2), 10);
            const lastFour = parseInt(trimmed.slice(2, 6), 10);
            if (lastFour >= 1990 && lastFour <= 2100 && firstTwo >= 1 && firstTwo <= 12) {
                return new Date(lastFour, firstTwo - 1, 1, 0, 0, 0);
            }
        }

        // 5. Numéricos para parámetros que indican ID, tipo, grupo, ley, cuota, nro, valor, cant, lote, rep, ord, cod
        if (isNumericParam && /^-?\d+(\.\d+)?$/.test(trimmed)) {
            return Number(trimmed);
        }
    }

    return val;
}

function getParamAliases(sp, paramName) {
    if (!sp || !sp.param_aliases || typeof sp.param_aliases !== 'object') return [];
    const direct = sp.param_aliases[paramName];
    if (Array.isArray(direct)) return direct;
    if (typeof direct === 'string') return [direct];

    const lower = String(paramName || '').toLowerCase();
    for (const [k, v] of Object.entries(sp.param_aliases)) {
        if (k.toLowerCase() === lower) {
            return Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
        }
    }
    return [];
}

function findDefaultValue(paramName, sp) {
    const defaults = sp && sp.defaults;
    if (!defaults || typeof defaults !== 'object') return undefined;

    if (Object.prototype.hasOwnProperty.call(defaults, paramName) && defaults[paramName] !== undefined) {
        return defaults[paramName];
    }

    const lowerName = String(paramName || '').toLowerCase();
    for (const [k, v] of Object.entries(defaults)) {
        if (k.toLowerCase() === lowerName && v !== undefined) {
            return v;
        }
    }

    const normParam = normalizeParamName(paramName);
    if (normParam) {
        for (const [k, v] of Object.entries(defaults)) {
            if (normalizeParamName(k) === normParam && v !== undefined) {
                return v;
            }
        }
    }

    const aliases = getParamAliases(sp, paramName);
    for (const alias of aliases) {
        const lowerAlias = String(alias || '').toLowerCase();
        const normAlias = normalizeParamName(alias);
        for (const [k, v] of Object.entries(defaults)) {
            if (v !== undefined && (k.toLowerCase() === lowerAlias || (normAlias && normalizeParamName(k) === normAlias))) {
                return v;
            }
        }
    }

    return undefined;
}

function getSQLbinds(context, sp) {
    const binds = {};
    const ctx = context || {};
    const inParams = getEffectiveInParams(sp);
    const ctxEntries = Object.keys(ctx).map(k => ({
        key: k,
        lower: k.toLowerCase(),
        norm: normalizeParamName(k)
    }));

    // Identificar claves del payload ya reclamadas por coincidencia exacta/normalizada por algún parámetro
    // para evitar que una coincidencia por prefijo robe el valor de otro parámetro.
    const strongClaimByKey = new Map();
    for (const p of inParams) {
        const lowerP = String(p).toLowerCase();
        const normP = normalizeParamName(p);
        let claimedKey = null;
        if (Object.prototype.hasOwnProperty.call(ctx, p) && ctx[p] !== undefined) {
            claimedKey = p;
        } else {
            const ci = ctxEntries.find(e => e.lower === lowerP && ctx[e.key] !== undefined);
            if (ci) {
                claimedKey = ci.key;
            } else if (normP) {
                const ne = ctxEntries.find(e => e.norm === normP && ctx[e.key] !== undefined);
                if (ne) claimedKey = ne.key;
            }
        }
        if (claimedKey) {
            if (!strongClaimByKey.has(claimedKey)) strongClaimByKey.set(claimedKey, new Set());
            strongClaimByKey.get(claimedKey).add(p);
        }
    }

    function findContextValue(paramName) {
        // 1. Coincidencia exacta
        if (Object.prototype.hasOwnProperty.call(ctx, paramName) && ctx[paramName] !== undefined) {
            return ctx[paramName];
        }

        // 2. Coincidencia insensible a mayúsculas/minúsculas
        const lowerName = String(paramName).toLowerCase();
        for (const entry of ctxEntries) {
            if (entry.lower === lowerName && ctx[entry.key] !== undefined) {
                return ctx[entry.key];
            }
        }

        // 3. Coincidencia normalizada exacta (ej: IdLiq / idLiq / Idliq <-> vIDLIQ)
        const normParam = normalizeParamName(paramName);
        if (normParam) {
            for (const entry of ctxEntries) {
                if (entry.norm === normParam && ctx[entry.key] !== undefined) {
                    return ctx[entry.key];
                }
            }
        }

        // 4. Aliases explícitos del catálogo (ej: IdPersona <-> vIDPERS_LIQ, IdUsuario <-> vIDUS)
        const aliases = getParamAliases(sp, paramName);
        for (const alias of aliases) {
            const lowerAlias = String(alias || '').toLowerCase();
            const normAlias = normalizeParamName(alias);
            for (const entry of ctxEntries) {
                if (ctx[entry.key] === undefined) continue;
                if (entry.lower === lowerAlias || (normAlias && entry.norm === normAlias)) {
                    return ctx[entry.key];
                }
            }
        }

        // 5. Coincidencia por prefijo normalizado (priorizando el prefijo común más largo y sin robar claves reclamadas)
        if (normParam && normParam.length >= 3) {
            let bestKey = null;
            let bestScore = -1;
            for (const entry of ctxEntries) {
                if (ctx[entry.key] === undefined) continue;
                const claims = strongClaimByKey.get(entry.key);
                if (claims && !claims.has(paramName)) continue;

                if (entry.norm.length >= 3 && (normParam.startsWith(entry.norm) || entry.norm.startsWith(normParam))) {
                    const score = Math.min(normParam.length, entry.norm.length);
                    if (score > bestScore) {
                        bestScore = score;
                        bestKey = entry.key;
                    }
                }
            }
            if (bestKey !== null) {
                return ctx[bestKey];
            }
        }

        return undefined;
    }

    inParams.forEach(element => {
        const rawVal = findContextValue(element);
        let val = coerceValueForBind(rawVal, element);
        if (val === undefined || val === null || val === '') {
            const defVal = findDefaultValue(element, sp);
            if (defVal !== undefined) {
                val = coerceValueForBind(defVal, element);
            }
        }
        binds[element] = (val !== undefined && val !== null && val !== '') ? val : null;
    });

    if (sp && sp.out_param && Array.isArray(sp.out_param)) {
        sp.out_param.forEach(element => {
            if (element !== 'Cursor') {
                binds[element] = { dir: oracledb.BIND_OUT };
            } else {
                binds[element] = { type: oracledb.CURSOR, dir: oracledb.BIND_OUT };
            }
        });
    }

    return binds;
}

function parseNumericOutValue(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
        const trimmed = v.trim();
        if (trimmed !== '' && /^-?\d+(\.\d+)?$/.test(trimmed)) {
            return Number(trimmed);
        }
    }
    return null;
}

function isSuccessMessage(text) {
    if (text === undefined || text === null) return true;
    const raw = String(text).trim();
    if (!raw) return true;

    const norm = raw
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();

    if (/\b(error|ora-\d+|fall[oa]|no se pudo|no existe|invalid[oa]|rechazad[oa]|denegad[oa]|excepcion|imposible|duplicad[oa]|incorrect[oa])\b/.test(norm)) {
        return false;
    }

    const strippedPunct = norm.replace(/[.!?;:]+$/g, '').trim();
    if ([
        'ok',
        'exito',
        'exitoso',
        'exitosa',
        'success',
        'correcto',
        'correcta',
        'aceptado',
        'aprobado',
        'procesado',
        'completado',
        'finalizado'
    ].includes(strippedPunct)) {
        return true;
    }

    return /\b(con exito|exitosamente|exitos[oa]|correctamente|sin errores|operacion realizada|proceso finalizado|realizada? con exito|satisfactoriamente)\b/.test(norm);
}

function detectSpError(outBinds) {
    if (!outBinds || typeof outBinds !== 'object') return null;

    let hasSalidaField = false;
    let salidaVal;
    let hasErrorField = false;
    let errorFieldVal;
    let msgText = null;

    for (const [k, v] of Object.entries(outBinds)) {
        const lower = k.toLowerCase().replace(/[^a-z0-9]/g, '');

        if (
            lower === 'valorsalida' ||
            lower === 'vsalida' ||
            lower === 'pvalorsalida' ||
            lower === 'psalida' ||
            lower === 'salida'
        ) {
            hasSalidaField = true;
            salidaVal = v;
            continue;
        }

        if (
            lower === 'valorerror' ||
            lower === 'verror' ||
            lower === 'pvalorerror' ||
            lower === 'perror' ||
            lower === 'error' ||
            lower === 'errorcode' ||
            lower === 'coderror' ||
            (lower.includes('error') && !lower.includes('msg') && !lower.includes('mensaje'))
        ) {
            hasErrorField = true;
            errorFieldVal = v;
            continue;
        }

        if (
            lower.includes('msg') ||
            lower.includes('mensaje') ||
            lower.includes('desc')
        ) {
            if (typeof v === 'string' && v.trim() !== '') {
                msgText = v.trim();
            }
        }
    }

    const salidaNum = hasSalidaField ? parseNumericOutValue(salidaVal) : null;
    const errorFieldNum = hasErrorField ? parseNumericOutValue(errorFieldVal) : null;
    const errorFieldText = (hasErrorField && errorFieldNum === null && typeof errorFieldVal === 'string' && errorFieldVal.trim() !== '')
        ? errorFieldVal.trim()
        : null;

    // Caso 1: SPs clásicos donde ValorError / vError es un código numérico (0 = éxito, != 0 = error)
    // y ValorSalida / vSalida es un ID insertado/afectado (opcionalmente con vErrorMsg).
    if (errorFieldNum !== null) {
        if (errorFieldNum !== 0) {
            return {
                code: errorFieldNum,
                message: msgText || 'Error en la ejecución del procedimiento',
                status: errorFieldNum < 0 ? 500 : 400
            };
        }
        if (msgText && !isSuccessMessage(msgText)) {
            return {
                code: null,
                message: msgText,
                status: 400
            };
        }
        return null;
    }

    // Caso 2: SPs donde ValorSalida es el código numérico (0 = éxito, != 0 = error)
    // y ValorError (o VmsgError / VmensajeError sin ValorError) contiene el mensaje descriptivo en texto.
    if (salidaNum !== null) {
        const textMsg = errorFieldText || msgText;
        if (textMsg !== null) {
            if (salidaNum === 0) {
                if (isSuccessMessage(textMsg)) {
                    return null;
                }
                return {
                    code: 0,
                    message: textMsg,
                    status: 400
                };
            }
            return {
                code: salidaNum,
                message: textMsg,
                status: 400
            };
        }
        // Sin mensaje de error ni código numérico de error -> éxito (cubre ValorSalida=ID o ValorSalida=0 con ValorError vacío)
        return null;
    }

    // Caso 3: Sin ValorSalida numérico, pero con texto de error en ValorError o msgError
    if (errorFieldText !== null) {
        if (isSuccessMessage(errorFieldText)) {
            return null;
        }
        return {
            code: errorFieldText,
            message: errorFieldText,
            status: 400
        };
    }

    if (msgText !== null) {
        if (isSuccessMessage(msgText)) {
            return null;
        }
        return {
            code: null,
            message: msgText,
            status: 400
        };
    }

    return null;
}

async function execStoreProcedure(context, sp) {
    const query = getSQLcall(sp);
    const binds = getSQLbinds(context, sp);

    let result = {};
    const start = Date.now();

    try {
        result = await database.simpleExecute(query, binds);
    } catch (err) {
        err.call = query;
        err.statement = query;
        err.params = binds;
        err.sp = sp && sp.sp_name ? sp.sp_name.trim() : undefined;
        throw err;
    }

    const millis = Date.now() - start;
    const spError = detectSpError(result.outBinds);
    let httpStatus = 200;
    if (spError) {
        httpStatus = spError.status || ((typeof spError.code === 'number' && spError.code < 0) ? 500 : 400);
    }

    const response = {
        status: httpStatus,
        call: query,
        params: binds,
        out: result.outBinds,
        elapsed: Math.floor(millis / 1000)
    };

    if (spError) {
        response.error = spError.message;
        response.errorCode = spError.code;
    }

    return response;
}

module.exports.getSQLcall = getSQLcall;
module.exports.getSQLbinds = getSQLbinds;
module.exports.execStoreProcedure = execStoreProcedure;
module.exports.detectSpError = detectSpError;
module.exports.normalizeParamName = normalizeParamName;
module.exports.coerceValueForBind = coerceValueForBind;
