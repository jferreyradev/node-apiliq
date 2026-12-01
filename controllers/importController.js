const { randomUUID } = require('crypto');
const path = require('path');
const tableImporter = require('../services/tableImporter');
const writeTempFile = require('../db_apis/writeTempFile');
const mapper = require('../config/mapper');

/**
 * Extrae el buffer binario del cuerpo de la petición HTTP.
 * Admite:
 * 1. Stream binario directo (application/octet-stream, multipart, etc.)
 * 2. Buffer ya parseado en req.body
 * 3. JSON con campo fileBase64
 */
async function getBufferFromRequest(req, maxBytes = 50 * 1024 * 1024) {
    if (Buffer.isBuffer(req.body)) {
        return req.body;
    }

    if (req.body && typeof req.body === 'object' && req.body.fileBase64) {
        return Buffer.from(req.body.fileBase64, 'base64');
    }

    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;

        req.on('data', chunk => {
            chunks.push(chunk);
            total += chunk.length;

            if (total > maxBytes) {
                req.pause();
                const err = new Error(`El archivo supera el tamaño máximo permitido (${Math.round(maxBytes / 1024 / 1024)}MB)`);
                err.statusCode = 413;
                reject(err);
            }
        });

        req.on('end', () => {
            resolve(Buffer.concat(chunks, total));
        });

        req.on('error', err => reject(err));
    });
}

/**
 * POST /api/import/preview
 * Recibe un archivo Excel o CSV, lo procesa y devuelve la previsualización y lista de hojas/columnas.
 */
async function preview(req, res, next) {
    try {
        const rawFileName = req.headers['x-file-name'] || req.query.fileName || 'archivo.xlsx';
        const fileName = decodeURIComponent(rawFileName);
        const requestedSheet = req.query.sheet || null;

        const buffer = await getBufferFromRequest(req);
        if (!buffer || buffer.length === 0) {
            return res.status(400).json({ error: 'No se recibieron datos de archivo' });
        }

        const parsed = tableImporter.parseSpreadsheet(buffer, {
            sheetName: requestedSheet,
            maxPreviewRows: 10
        });

        const uploadId = randomUUID();
        const tempPayload = JSON.stringify({
            uploadId,
            fileName,
            sheets: parsed.sheets,
            selectedSheet: parsed.selectedSheet,
            columns: parsed.columns,
            totalRows: parsed.totalRows,
            rows: parsed.rows
        });

        await writeTempFile.writeFile(tempPayload, `${uploadId}.json`);

        res.status(200).json({
            uploadId,
            fileName,
            sheets: parsed.sheets,
            selectedSheet: parsed.selectedSheet,
            columns: parsed.columns,
            totalRows: parsed.totalRows,
            preview: parsed.preview
        });

    } catch (err) {
        next(err);
    }
}

/**
 * POST /api/import/execute
 * Toma los datos parseados previamente y los inserta en la tabla destino de Oracle.
 */
async function execute(req, res, next) {
    let tempFilename = null;
    try {
        const {
            uploadId,
            tableName,
            mapping,
            defaults = {},
            truncate = false,
            atomic = true,
            batchSize = 2000
        } = req.body || {};

        if (!uploadId || !/^[a-f0-9-]{36}$/i.test(uploadId)) {
            return res.status(400).json({ error: 'Identificador uploadId inválido o no provisto' });
        }

        if (!tableName) {
            return res.status(400).json({ error: 'Debe especificar el nombre de la tabla destino' });
        }

        tempFilename = `${uploadId}.json`;
        let storedData;
        try {
            storedData = await writeTempFile.readJson(tempFilename);
        } catch (readErr) {
            return res.status(404).json({ error: 'La sesión de importación expiró o el archivo no existe. Vuelve a subir el archivo.' });
        }

        if (!storedData || !Array.isArray(storedData.rows) || storedData.rows.length === 0) {
            return res.status(400).json({ error: 'El archivo subido no contiene registros para importar' });
        }

        const result = await tableImporter.executeImport({
            tableName,
            rows: storedData.rows,
            mapping: mapping || {},
            defaults,
            truncate: Boolean(truncate),
            atomic: atomic !== false,
            batchSize: Number(batchSize) || 2000
        });

        res.status(200).json(result);

    } catch (err) {
        next(err);
    } finally {
        if (tempFilename) {
            await writeTempFile.removeFile(tempFilename);
        }
    }
}

/**
 * POST /api/import/direct
 * Carga e importa directamente en una sola petición (ideal para curl o integraciones automáticas).
 */
async function directImport(req, res, next) {
    try {
        const tableName = req.headers['x-table-name'] || req.query.tableName;
        if (!tableName) {
            return res.status(400).json({ error: 'La cabecera X-Table-Name o parámetro tableName es requerido' });
        }

        const truncate = req.headers['x-truncate'] === 'true' || req.query.truncate === 'true';
        const atomic = req.headers['x-atomic'] !== 'false' && req.query.atomic !== 'false';
        const sheetName = req.headers['x-sheet-name'] || req.query.sheet || null;

        const buffer = await getBufferFromRequest(req);
        if (!buffer || buffer.length === 0) {
            return res.status(400).json({ error: 'No se recibieron datos de archivo' });
        }

        const parsed = tableImporter.parseSpreadsheet(buffer, { sheetName });
        if (parsed.rows.length === 0) {
            return res.status(400).json({ error: 'El archivo no contiene filas con datos' });
        }

        // Consultar columnas de la tabla para auto-mapear
        let tableCols = [];
        try {
            tableCols = await tableImporter.getTableColumns(tableName);
        } catch (e) {
            console.warn('No se pudieron obtener columnas de la tabla para auto-mapping:', e.message);
        }

        const tableColNames = new Set(tableCols.map(c => c.name.toUpperCase()));

        // Auto-mapeo: mapea columnas del archivo cuyos nombres coincidan con las de la tabla
        const mapping = {};
        parsed.columns.forEach(col => {
            const normalized = col.trim().toUpperCase();
            if (tableColNames.size === 0 || tableColNames.has(normalized)) {
                mapping[col] = normalized;
            }
        });

        if (Object.keys(mapping).length === 0) {
            return res.status(400).json({
                error: 'Ninguna columna del archivo coincide con las columnas de la tabla destino',
                fileColumns: parsed.columns,
                tableColumns: Array.from(tableColNames)
            });
        }

        const result = await tableImporter.executeImport({
            tableName,
            rows: parsed.rows,
            mapping,
            truncate,
            atomic
        });

        res.status(200).json({
            ...result,
            mappedColumns: mapping
        });

    } catch (err) {
        next(err);
    }
}

/**
 * GET /api/import/tables
 * Retorna las tablas disponibles en la base de datos o en los catálogos.
 */
async function getTables(req, res, next) {
    try {
        let tables = await tableImporter.getAllTables();
        if (tables.length === 0 && mapper && mapper.jsonEntityMap) {
            tables = Object.keys(mapper.jsonEntityMap).sort();
        }
        res.status(200).json({ tables });
    } catch (err) {
        next(err);
    }
}

/**
 * GET /api/import/table-columns/:table
 * Retorna la metadata de columnas de una tabla dada en Oracle.
 */
async function getTableColumns(req, res, next) {
    try {
        const tableName = req.params.table;
        if (!tableName) {
            return res.status(400).json({ error: 'El nombre de tabla es requerido' });
        }

        const columns = await tableImporter.getTableColumns(tableName);
        res.status(200).json({
            tableName: tableName.toUpperCase(),
            columns
        });
    } catch (err) {
        next(err);
    }
}

function parseOracleDateValue(raw) {
    if (raw instanceof Date && !isNaN(raw.getTime())) return raw;
    if (raw === null || raw === undefined) return null;
    const str = String(raw).trim();
    if (!str || str === '000000') return null;

    // DD/MM/YYYY
    const dmy = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) {
        return new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]), 0, 0, 0);
    }

    // YYYY-MM-DD o YYYY-MM
    const iso = str.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/);
    if (iso) {
        return new Date(Number(iso[1]), Number(iso[2]) - 1, iso[3] ? Number(iso[3]) : 1, 0, 0, 0);
    }

    // YYYYMM (6 dígitos)
    if (/^\d{6}$/.test(str)) {
        const y = Number(str.slice(0, 4));
        const m = Number(str.slice(4, 6));
        if (y >= 1900 && y <= 2100 && m >= 1 && m <= 12) {
            return new Date(y, m - 1, 1, 0, 0, 0);
        }
    }

    return null;
}

function coerceValueForOracleType(val, colType) {
    if (val === undefined || val === null || val === '') return null;
    const dt = String(colType || '').toUpperCase();
    if (dt.includes('NUMBER') || dt.includes('FLOAT') || dt.includes('DECIMAL') || dt.includes('INTEGER')) {
        const num = Number(val);
        return Number.isFinite(num) ? num : null;
    }
    if (dt.includes('DATE') || dt.includes('TIMESTAMP')) {
        return parseOracleDateValue(val);
    }
    return String(val);
}

/**
 * POST /api/import/cadena
 * Importa registros a tablas temporales permitidas (TMP_*), soportando dos modos:
 *  1) Modo estructurado (descompuesto): body.rows = [{ id, cela, cuil, apellido, nombre, cod, subcod, vto, per, importe, codigo_extra, estado, periodo }, ...]
 *     Auto-mapea alias a las columnas reales de la tabla destino (ej. TMP_IPSST_CARGA) con coerción estricta de tipos Oracle.
 *  2) Modo cadena cruda: body.lines = ["...", "..."] hacia una columna única (ej. TMP_CADENA.CADENA).
 * Protegido con clientAuthMiddleware (X-API-Key / Bearer JWT / X-Admin-Key) para uso seguro desde liq-panel.
 */
async function importCadena(req, res, next) {
    try {
        const isStructured = Array.isArray(req.body?.rows) && req.body.rows.length > 0;
        const defaultTable = isStructured ? 'TMP_IPSST_CARGA' : 'TMP_CADENA';
        const rawTable = String(req.body?.tableName || defaultTable).trim().toUpperCase();
        const truncate = req.body?.truncate !== false;
        const atomic = req.body?.atomic !== false;
        const batchSize = Number(req.body?.batchSize) || 2000;

        if (!/^[A-Z][A-Z0-9_]*$/.test(rawTable)) {
            return res.status(400).json({ error: `Nombre de tabla inválido: "${rawTable}"` });
        }

        // Seguridad: clientes no-admin solo pueden importar en tablas temporales autorizadas (TMP_*)
        const extraAllowed = (process.env.ALLOWED_CADENA_TABLES || '')
            .split(',')
            .map(t => t.trim().toUpperCase())
            .filter(Boolean);
        const isAllowedTempTable = rawTable.startsWith('TMP_') || extraAllowed.includes(rawTable);

        if (!req.isAdmin && !isAllowedTempTable) {
            return res.status(403).json({
                error: `La tabla "${rawTable}" no está habilitada para carga directa desde el panel. Solo se permiten tablas temporales (TMP_*).`
            });
        }

        // --- MODO 1: Filas descompuestas (ej. TMP_IPSST_CARGA) ---
        if (isStructured) {
            const inputRows = req.body.rows;
            const tableColumns = await tableImporter.getTableColumns(rawTable);

            if (!tableColumns || tableColumns.length === 0) {
                return res.status(404).json({
                    error: `No se encontró la tabla "${rawTable}" o no tiene columnas visibles en Oracle.`
                });
            }

            const colMetaByUpper = new Map();
            tableColumns.forEach(c => colMetaByUpper.set(c.name.toUpperCase(), c));

            // Alias posibles entre los campos enviados desde el frontend y las columnas reales de Oracle
            const fieldAliases = {
                ID: ['ID'],
                CELA: ['CELA', 'CODIGO'],
                CUIL: ['CUIL'],
                APELLIDO: ['APELLIDO'],
                NOMBRE: ['NOMBRE'],
                COD: ['COD', 'COD_CONCEPTO'],
                SUBCOD: ['SUBCOD', 'SUB_CONCEPTO'],
                VTO: ['VTO', 'PERIODO_DESDE'],
                PER: ['PER', 'PERIODO_HASTA'],
                IMPORTE: ['IMPORTE', 'IMP'],
                IMP: ['IMPORTE', 'IMP'],
                CODIGO_EXTRA: ['CODIGO_EXTRA', 'CUOTA'],
                CUOTA: ['CODIGO_EXTRA', 'CUOTA'],
                ESTADO: ['ESTADO'],
                PERIODO: ['PERIODO']
            };

            // Construir mapping de clave-normalizada -> columna-real-oracle
            const firstRowKeys = Object.keys(inputRows[0] || {});
            const mapping = {};
            const usedTargetCols = new Set();

            for (const rawKey of firstRowKeys) {
                const upperKey = rawKey.trim().toUpperCase();
                const candidates = fieldAliases[upperKey] || [upperKey];
                const matchedTarget = candidates.find(c => colMetaByUpper.has(c) && !usedTargetCols.has(c));
                if (matchedTarget) {
                    mapping[rawKey] = matchedTarget;
                    usedTargetCols.add(matchedTarget);
                }
            }

            if (Object.keys(mapping).length === 0) {
                return res.status(400).json({
                    error: `Ninguno de los campos enviados coincide con las columnas de "${rawTable}".`,
                    tableColumns: Array.from(colMetaByUpper.keys())
                });
            }

            // Coercionar valores al tipo real de cada columna en Oracle (evita NJS-011 en executeMany)
            const coercedRows = inputRows.map(row => {
                const out = {};
                for (const [srcKey, targetCol] of Object.entries(mapping)) {
                    const meta = colMetaByUpper.get(targetCol);
                    out[srcKey] = coerceValueForOracleType(row[srcKey], meta ? meta.type : 'VARCHAR2');
                }
                return out;
            });

            const result = await tableImporter.executeImport({
                tableName: rawTable,
                rows: coercedRows,
                mapping,
                truncate: Boolean(truncate),
                atomic,
                batchSize
            });

            return res.status(200).json({
                ...result,
                mode: 'structured',
                mappedColumns: mapping
            });
        }

        // --- MODO 2: Cadena cruda (ej. TMP_CADENA.CADENA) ---
        const rawColumn = String(req.body?.columnName || 'CADENA').trim().toUpperCase();
        if (!/^[A-Z][A-Z0-9_]*$/.test(rawColumn)) {
            return res.status(400).json({ error: `Nombre de columna inválido: "${rawColumn}"` });
        }

        let lines = [];
        if (Array.isArray(req.body?.lines)) {
            lines = req.body.lines.map(l => String(l ?? '')).filter(l => l.trim().length > 0);
        } else if (typeof req.body?.content === 'string') {
            lines = req.body.content.split(/\r?\n/).filter(l => l.trim().length > 0);
        }

        if (lines.length === 0) {
            return res.status(400).json({ error: 'No se recibieron filas ni líneas con datos para importar' });
        }

        const rows = lines.map(line => ({ [rawColumn]: line }));
        const result = await tableImporter.executeImport({
            tableName: rawTable,
            rows,
            mapping: { [rawColumn]: rawColumn },
            truncate: Boolean(truncate),
            atomic,
            batchSize
        });

        res.status(200).json({
            ...result,
            mode: 'raw'
        });
    } catch (err) {
        next(err);
    }
}

module.exports = {
    preview,
    execute,
    directImport,
    importCadena,
    getTables,
    getTableColumns
};
