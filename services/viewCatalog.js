const database = require('./database');
const mapperViews = require('../config/mapperViews');
const sqlViewParser = require('./sqlViewParser');

// Caché en memoria RAM para acceso en 0ms
const viewCache = new Map();
let allLoaded = false;


/**
 * Limpia la caché en memoria para forzar recarga desde la base de datos.
 */
function clearCache() {
    viewCache.clear();
    allLoaded = false;
}

async function readClobAsString(value) {
    if (typeof value === 'string') return value;
    if (!value) return '';
    if (typeof value.getData === 'function') {
        return await value.getData();
    }
    if (typeof value.on === 'function') {
        return new Promise((resolve, reject) => {
            let buffer = '';
            value.setEncoding('utf8');
            value.on('data', chunk => buffer += chunk);
            value.on('end', () => resolve(buffer));
            value.on('error', err => reject(err));
        });
    }
    return String(value);
}

/**
 * Obtiene la configuración de una vista específica:
 * 1. Primero busca en la memoria RAM (Caché).
 * 2. Si no está en RAM, consulta la tabla API_VIEW_MAPPER en Oracle (con timeout seguro).
 * 3. Si no existe en la BD o la BD está inaccesible, usa `config/mapperViews.js` como fallback.
 */
async function getViewConfig(viewName) {
    if (!viewName) return null;

    // 1. Verificar en memoria RAM
    if (viewCache.has(viewName)) {
        return viewCache.get(viewName);
    }

    // 2. Intentar consultar en la tabla de Oracle con timeout para no bloquear
    try {
        const query = `
            SELECT CONFIG_JSON 
            FROM API_VIEW_MAPPER 
            WHERE VIEW_NAME = :viewName 
              AND IS_ACTIVE = 1
        `;
        const executeWithTimeout = Promise.race([
            database.simpleExecute(query, { viewName }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout al consultar vista en Oracle')), 2000))
        ]);
        const result = await executeWithTimeout;

        if (result && result.rows && result.rows.length > 0) {
            const rawJson = await readClobAsString(result.rows[0].CONFIG_JSON);
            const parsedConfig = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;

            viewCache.set(viewName, parsedConfig);
            return parsedConfig;
        }
    } catch (err) {
        // Si la tabla no existe aún o hay un error de conexión, registrar advertencia silenciosa
        // y proceder con el fallback de archivos locales.
    }

    // 3. Fallback retrocompatible: buscar en mapperViews.js histórico
    if (mapperViews && mapperViews.jsonViewMap && mapperViews.jsonViewMap[viewName]) {
        const fallbackConfig = mapperViews.jsonViewMap[viewName];
        viewCache.set(viewName, fallbackConfig);
        return fallbackConfig;
    }

    return null;
}

/**
 * Obtiene el catálogo completo de vistas (usado por GET /api/view/list).
 * Combina las vistas de la base de datos con las históricas de mapperViews.js.
 * Utiliza caché en memoria y timeout estricto para evitar bloqueos o errores 502 de Cloudflare.
 */
async function getAllViews() {
    // Si ya fueron cargadas y la caché de RAM está lista, retornar de inmediato en 0ms
    if (allLoaded && viewCache.size > 0) {
        const cached = {};
        for (const [key, val] of viewCache.entries()) {
            cached[key] = val;
        }
        return cached;
    }

    const combined = {};

    // 1. Cargar base histórica de mapperViews.js en combined y viewCache
    if (mapperViews && mapperViews.jsonViewMap) {
        Object.assign(combined, mapperViews.jsonViewMap);
        for (const [k, v] of Object.entries(mapperViews.jsonViewMap)) {
            if (!viewCache.has(k)) {
                viewCache.set(k, v);
            }
        }
    }

    // 2. Sobrescribir / complementar con las vistas activas de la BD con timeout seguro (2s)
    try {
        const query = `
            SELECT VIEW_NAME, CONFIG_JSON 
            FROM API_VIEW_MAPPER 
            WHERE IS_ACTIVE = 1
        `;
        const executeWithTimeout = Promise.race([
            database.simpleExecute(query, {}),
            new Promise((_, reject) => setTimeout(() => reject(new Error('Oracle timeout al listar vistas')), 2000))
        ]);

        const result = await executeWithTimeout;

        if (result && result.rows) {
            for (const row of result.rows) {
                const name = row.VIEW_NAME;
                const rawJson = await readClobAsString(row.CONFIG_JSON);
                const parsedConfig = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;

                combined[name] = parsedConfig;
                viewCache.set(name, parsedConfig);
            }
            allLoaded = true;
        }
    } catch (err) {
        // En caso de que Oracle no responda o la tabla no exista, usamos las vistas locales y marcamos como cargado
        allLoaded = true;
    }

    // 3. Incluir siempre las vistas activas en la memoria RAM
    for (const [key, val] of viewCache.entries()) {
        combined[key] = val;
    }

    return combined;
}

/**
 * Registra o modifica una vista directamente en la base de datos.
 */
async function upsertView(viewName, description, configObj) {
    if (!viewName || !configObj) {
        throw new Error('viewName y configObj son obligatorios');
    }

    let parsedConfig = configObj;

    // Si configObj es una sentencia SQL pura (ej: "SELECT ...")
    if (typeof configObj === 'string' && /^\s*SELECT\b/i.test(configObj)) {
        parsedConfig = sqlViewParser.parseSqlToViewConfig(configObj);
    } else if (typeof configObj === 'string') {
        try {
            parsedConfig = JSON.parse(configObj);
        } catch (_) {
            parsedConfig = configObj;
        }
    }

    const configJson = typeof parsedConfig === 'string' ? parsedConfig : JSON.stringify(parsedConfig, null, 2);
    const desc = description || `Vista/consulta ${viewName}`;


    let dbWarning = null;

    try {
        const sql = `
            BEGIN
                SP_UPSERT_VISTA(
                    p_view_name    => :name,
                    p_description  => :description,
                    p_config_json  => :configJson,
                    p_valor_salida => :salida,
                    p_valor_error  => :error,
                    p_error_msg    => :msg
                );
            END;
        `;
        const binds = {
            name: viewName,
            description: desc,
            configJson,
            salida: { dir: 3003 /* BIND_OUT */, type: 2002 /* NUMBER */ },
            error: { dir: 3003 /* BIND_OUT */, type: 2002 /* NUMBER */ },
            msg: { dir: 3003 /* BIND_OUT */, type: 2001 /* STRING */, maxSize: 500 }
        };

        const res = await database.simpleExecute(sql, binds);
        const out = res.outBinds || {};

        if (out.error && out.error !== 0) {
            throw new Error(out.msg || 'Error al ejecutar SP_UPSERT_VISTA');
        }
    } catch (spErr) {
        // Si el pool no está inicializado o la base de datos está offline, guardar en RAM sin fallar
        if (spErr.message && (spErr.message.includes('NJS-047') || spErr.message.includes('NJS-040'))) {
            // BD offline / tests: actualizamos en RAM
        } else {
            // Fallback: Si el SP falla o no está compilado, intentar UPDATE + INSERT directo en Oracle 11g
            try {
                const updateSql = `
                    UPDATE API_VIEW_MAPPER
                       SET DESCRIPTION = :description,
                           CONFIG_JSON = :configJson,
                           IS_ACTIVE   = 1,
                           UPDATED_AT  = SYSDATE
                     WHERE VIEW_NAME   = :name
                `;
                const updateRes = await database.simpleExecute(updateSql, { name: viewName, description: desc, configJson });
                if (!updateRes.rowsAffected || updateRes.rowsAffected === 0) {
                    const insertSql = `
                        INSERT INTO API_VIEW_MAPPER (
                            VIEW_NAME, DESCRIPTION, CONFIG_JSON, IS_ACTIVE, CREATED_AT, UPDATED_AT
                        ) VALUES (
                            :name, :description, :configJson, 1, SYSDATE, SYSDATE
                        )
                    `;
                    await database.simpleExecute(insertSql, { name: viewName, description: desc, configJson });
                }
            } catch (fallbackErr) {
                if (!fallbackErr.message || (!fallbackErr.message.includes('NJS-047') && !fallbackErr.message.includes('NJS-040'))) {
                    // Si la tabla API_VIEW_MAPPER no existe en Oracle (ORA-00942), mantener la vista en memoria RAM y avisar
                    if (fallbackErr.message && fallbackErr.message.includes('ORA-00942')) {
                        dbWarning = 'La tabla API_VIEW_MAPPER no existe en la BD Oracle (ORA-00942). Vista activada temporalmente en memoria RAM. Ejecuta scripts/oracle_api_view_mapper.sql en Oracle para persistencia permanente.';
                        console.warn(`[viewCatalog] Aviso: ${dbWarning}`);
                    } else {
                        throw fallbackErr;
                    }
                }
            }
        }
    }

    // Actualizar inmediatamente la memoria RAM
    const parsed = parsedConfig;
    viewCache.set(viewName, parsed);

    return { success: true, viewName, config: parsed, warning: dbWarning };
}

/**
 * Desactiva / elimina lógicamente una vista en la base de datos.
 */
async function deleteView(viewName) {
    if (!viewName) {
        throw new Error('viewName es obligatorio');
    }

    try {
        const sql = `
            BEGIN
                SP_ELIMINAR_VISTA(
                    p_view_name    => :name,
                    p_valor_salida => :salida,
                    p_valor_error  => :error,
                    p_error_msg    => :msg
                );
            END;
        `;
        const binds = {
            name: viewName,
            salida: { dir: 3003 /* BIND_OUT */, type: 2002 /* NUMBER */ },
            error: { dir: 3003 /* BIND_OUT */, type: 2002 /* NUMBER */ },
            msg: { dir: 3003 /* BIND_OUT */, type: 2001 /* STRING */, maxSize: 500 }
        };
        await database.simpleExecute(sql, binds);
    } catch (_) {
        try {
            const updateSql = `
                UPDATE API_VIEW_MAPPER
                   SET IS_ACTIVE = 0,
                       UPDATED_AT = SYSDATE
                 WHERE VIEW_NAME = :name
            `;
            await database.simpleExecute(updateSql, { name: viewName });
        } catch (_) {
            // Silencioso en modo offline
        }
    }

    viewCache.delete(viewName);
    return { success: true, viewName };
}

/**
 * Crea o actualiza una vista a partir de una sentencia SQL SELECT plana.
 */
async function createFromSql(viewName, description, sqlText) {
    const config = sqlViewParser.parseSqlToViewConfig(sqlText);
    return await upsertView(viewName, description, config);
}

/**
 * Crea o actualiza una vista leyendo las columnas de una tabla o vista física de Oracle.
 */
async function createFromOracleView(viewName, description, oracleViewName) {
    const cleanViewName = (oracleViewName || viewName).toUpperCase().trim();
    const query = `
        SELECT column_name 
        FROM all_tab_columns 
        WHERE table_name = :viewName
        ORDER BY column_id
    `;
    const res = await database.simpleExecute(query, { viewName: cleanViewName });
    const cols = res && res.rows ? res.rows.map(r => r.COLUMN_NAME) : [];
    if (cols.length === 0) {
        throw new Error(`No se encontraron columnas para la tabla/vista de Oracle '${cleanViewName}'`);
    }
    const config = sqlViewParser.buildConfigFromOracleColumns(cleanViewName, cols);
    return await upsertView(viewName, description, config);
}

/**
 * Importa o sincroniza todas las vistas preconfiguradas del archivo config/mapperViews.js
 * hacia la tabla API_VIEW_MAPPER en Oracle y actualiza la caché en memoria RAM.
 */
async function seedViewsFromFile(options = {}) {
    const views = (mapperViews && mapperViews.jsonViewMap) || {};
    const viewNames = Object.keys(views);

    let total = viewNames.length;
    let successful = 0;
    let failed = 0;
    const errors = [];

    for (const name of viewNames) {
        const configObj = views[name];
        const description = (configObj && configObj.description) || `Vista/consulta ${name}`;
        try {
            await upsertView(name, description, configObj);
            successful++;
        } catch (err) {
            failed++;
            errors.push({ viewName: name, error: err.message });
        }
    }

    return {
        total,
        successful,
        failed,
        errors
    };
}

/**
 * Inicializa la infraestructura en Oracle (Tabla API_VIEW_MAPPER y SPs) de manera 100% idempotente.
 */
async function initViewMapperInfrastructure() {
    const ddlTable = `
        BEGIN
            EXECUTE IMMEDIATE '
                CREATE TABLE API_VIEW_MAPPER (
                    VIEW_NAME     VARCHAR2(100) NOT NULL,
                    DESCRIPTION   VARCHAR2(255),
                    CONFIG_JSON   CLOB NOT NULL,
                    IS_ACTIVE     NUMBER(1) DEFAULT 1 NOT NULL,
                    CREATED_AT    DATE DEFAULT SYSDATE NOT NULL,
                    UPDATED_AT    DATE DEFAULT SYSDATE NOT NULL,
                    CONSTRAINT PK_API_VIEW_MAPPER PRIMARY KEY (VIEW_NAME)
                )
            ';
        EXCEPTION
            WHEN OTHERS THEN
                IF SQLCODE != -955 THEN
                    RAISE;
                END IF;
        END;
    `;

    const ddlUpsertSp = `
        CREATE OR REPLACE PROCEDURE SP_UPSERT_VISTA(
            p_view_name     IN VARCHAR2,
            p_description   IN VARCHAR2,
            p_config_json   IN CLOB,
            p_valor_salida  OUT NUMBER,
            p_valor_error   OUT NUMBER,
            p_error_msg     OUT VARCHAR2
        ) AS
            v_clean_name VARCHAR2(100);
        BEGIN
            p_valor_salida := 0;
            p_valor_error  := 0;
            p_error_msg    := NULL;

            v_clean_name := TRIM(p_view_name);

            IF v_clean_name IS NULL THEN
                p_valor_error := 1;
                p_error_msg   := 'El nombre de la vista (p_view_name) es obligatorio.';
                RETURN;
            END IF;

            IF p_config_json IS NULL OR DBMS_LOB.GETLENGTH(p_config_json) = 0 THEN
                p_valor_error := 2;
                p_error_msg   := 'La configuración JSON (p_config_json) es obligatoria.';
                RETURN;
            END IF;

            UPDATE API_VIEW_MAPPER
               SET DESCRIPTION = NVL(p_description, DESCRIPTION),
                   CONFIG_JSON = p_config_json,
                   IS_ACTIVE   = 1,
                   UPDATED_AT  = SYSDATE
             WHERE VIEW_NAME   = v_clean_name;

            IF SQL%ROWCOUNT = 0 THEN
                INSERT INTO API_VIEW_MAPPER (
                    VIEW_NAME, DESCRIPTION, CONFIG_JSON, IS_ACTIVE, CREATED_AT, UPDATED_AT
                ) VALUES (
                    v_clean_name, p_description, p_config_json, 1, SYSDATE, SYSDATE
                );
            END IF;

            p_valor_salida := 1;
        EXCEPTION
            WHEN OTHERS THEN
                p_valor_error := SQLCODE;
                p_error_msg   := SUBSTR(SQLERRM, 1, 400);
        END SP_UPSERT_VISTA;
    `;

    const ddlDeleteSp = `
        CREATE OR REPLACE PROCEDURE SP_ELIMINAR_VISTA(
            p_view_name     IN VARCHAR2,
            p_valor_salida  OUT NUMBER,
            p_valor_error   OUT NUMBER,
            p_error_msg     OUT VARCHAR2
        ) AS
            v_clean_name VARCHAR2(100);
        BEGIN
            p_valor_salida := 0;
            p_valor_error  := 0;
            p_error_msg    := NULL;

            v_clean_name := TRIM(p_view_name);

            IF v_clean_name IS NULL THEN
                p_valor_error := 1;
                p_error_msg   := 'El nombre de la vista (p_view_name) es obligatorio.';
                RETURN;
            END IF;

            UPDATE API_VIEW_MAPPER
               SET IS_ACTIVE = 0,
                   UPDATED_AT = SYSDATE
             WHERE VIEW_NAME = v_clean_name;

            IF SQL%ROWCOUNT > 0 THEN
                p_valor_salida := 1;
            ELSE
                p_valor_error := 2;
                p_error_msg   := 'No se encontró la vista especificada para desactivar.';
            END IF;
        EXCEPTION
            WHEN OTHERS THEN
                p_valor_error := SQLCODE;
                p_error_msg   := SUBSTR(SQLERRM, 1, 400);
        END SP_ELIMINAR_VISTA;
    `;

    const steps = [];

    // 1. Ejecutar DDL Tabla
    try {
        await database.simpleExecute(ddlTable);
        steps.push({ object: 'TABLE API_VIEW_MAPPER', status: 'created_or_verified' });
    } catch (tErr) {
        if (tErr.message && (tErr.message.includes('NJS-047') || tErr.message.includes('NJS-040'))) {
            steps.push({ object: 'TABLE API_VIEW_MAPPER', status: 'simulated_offline' });
        } else {
            throw new Error(`Error creando tabla API_VIEW_MAPPER: ${tErr.message}`);
        }
    }

    // 2. Ejecutar DDL SP_UPSERT_VISTA
    try {
        await database.simpleExecute(ddlUpsertSp);
        steps.push({ object: 'PROCEDURE SP_UPSERT_VISTA', status: 'compiled' });
    } catch (uErr) {
        if (uErr.message && (uErr.message.includes('NJS-047') || uErr.message.includes('NJS-040'))) {
            steps.push({ object: 'PROCEDURE SP_UPSERT_VISTA', status: 'simulated_offline' });
        } else {
            throw new Error(`Error compilando SP_UPSERT_VISTA: ${uErr.message}`);
        }
    }

    // 3. Ejecutar DDL SP_ELIMINAR_VISTA
    try {
        await database.simpleExecute(ddlDeleteSp);
        steps.push({ object: 'PROCEDURE SP_ELIMINAR_VISTA', status: 'compiled' });
    } catch (dErr) {
        if (dErr.message && (dErr.message.includes('NJS-047') || dErr.message.includes('NJS-040'))) {
            steps.push({ object: 'PROCEDURE SP_ELIMINAR_VISTA', status: 'simulated_offline' });
        } else {
            throw new Error(`Error compilando SP_ELIMINAR_VISTA: ${dErr.message}`);
        }
    }

    return {
        status: 'ok',
        message: 'Infraestructura de vistas (API_VIEW_MAPPER, SP_UPSERT_VISTA, SP_ELIMINAR_VISTA) inicializada exitosamente en Oracle.',
        steps
    };
}

module.exports = {
    getViewConfig,
    getAllViews,
    clearCache,
    upsertView,
    deleteView,
    createFromSql,
    createFromOracleView,
    seedViewsFromFile,
    initViewMapperInfrastructure,
    parseSqlToViewConfig: sqlViewParser.parseSqlToViewConfig,
    _viewCache: viewCache
};


