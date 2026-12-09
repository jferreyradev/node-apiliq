const test = require('node:test');
const assert = require('node:assert/strict');
const processLogger = require('../services/processLogger');
const procedureCatalog = require('../services/procedureCatalog');

test('processLogger - clasificación de SPs batch y formato de PARAMETROS', async (t) => {
    await t.test('identifica correctamente los SPs batch a loguear y excluye liq y transform para no duplicar', async () => {
        procedureCatalog.clearCache();

        const shouldLogNames = [
            'generaResumenLiq',
            'repo_cargaResumenliq',
            'generaArchivoAcred',
            'archivoIPSST',
            'archivoIPSSTddjj',
            'cambioPeriodo',
            'generaAcredBco',
            'djPrevCargaResumen',
            'djPrevCargaDDJJ'
        ];
        for (const name of shouldLogNames) {
            const cfg = await procedureCatalog.getSpConfig(name);
            assert.ok(cfg, `Debe resolver configuración de ${name}`);
            assert.strictEqual(
                processLogger.shouldLogProceso(cfg, name),
                true,
                `${name} debe registrarse automáticamente en LOGPROC`
            );
        }

        // SPs que ya graban solos en Oracle -> NO deben envolverse
        for (const selfLogName of ['liq', 'transform']) {
            const cfg = await procedureCatalog.getSpConfig(selfLogName);
            assert.ok(cfg);
            assert.strictEqual(
                processLogger.shouldLogProceso(cfg, selfLogName),
                false,
                `${selfLogName} ya escribe en LOGPROC desde Oracle y no debe duplicarse`
            );
        }

        // SP CRUD común -> NO debe envolverse
        const hojaIns = await procedureCatalog.getSpConfig('HojaIns');
        assert.strictEqual(processLogger.shouldLogProceso(hojaIns, 'HojaIns'), false);
    });

    await t.test('formatea Periodo siempre como Periodo: MM/YYYY junto a tipo, adicional y usuario', () => {
        assert.strictEqual(processLogger.formatPeriodoMMYYYY('01/11/2026'), '11/2026');
        assert.strictEqual(processLogger.formatPeriodoMMYYYY('2026-11-01T03:00:00.000Z'), '11/2026');
        assert.strictEqual(processLogger.formatPeriodoMMYYYY('2026-11-01'), '11/2026');
        assert.strictEqual(processLogger.formatPeriodoMMYYYY('202611'), '11/2026');
        assert.strictEqual(processLogger.formatPeriodoMMYYYY(new Date(2026, 10, 1, 0, 0, 0)), '11/2026');

        const summary = processLogger.formatProcessParams(
            {
                vIDLIQ: 0,
                vPERIODO: new Date(2026, 10, 1, 0, 0, 0),
                vIDTIPOLIQ: 1,
                vIDGRUPOADIC: 0,
                vIDGRUPOREP: 0,
                vIDREP: 0
            },
            {},
            { usuario: 'admin_liq' }
        );

        assert.ok(summary.startsWith('Periodo: 11/2026'), `Debe comenzar con 'Periodo: 11/2026', obtuvo: ${summary}`);
        assert.ok(summary.includes('TipoLiq: 1'));
        assert.ok(summary.includes('Adic: 0'));
        assert.ok(summary.includes('Usuario: admin_liq'));
    });
});

test('processLogger - transiciones LOGPROC (EN EJECUCION -> FINALIZADO y EN EJECUCION -> ERROR)', async (t) => {
    await t.test('transición EN EJECUCION -> FINALIZADO inserta con FIN=NULL y actualiza FIN=SYSDATE', async () => {
        processLogger._resetIdStrategy();
        const sqlLog = [];
        const mockDb = {
            simpleExecute: async (sql, binds, opts) => {
                sqlLog.push({ sql: sql.trim(), binds, opts });
                if (sql.includes('INSERT INTO LOGPROC')) {
                    return { outBinds: { outId: [777] } }; // oracledb RETURNING INTO retorna array
                }
                return { rowsAffected: 1 };
            }
        };

        const spConfig = {
            sp_name: 'MOD_REPORTES.CARGA_RESUMENLIQ',
            in_param: ['vIDLIQ', 'vPERIODO', 'vIDTIPOLIQ', 'vIDGRUPOADIC', 'vIDGRUPOREP', 'vIDREP'],
            defaults: { vIDLIQ: 0 },
            logProceso: true
        };

        const spResult = await processLogger.ejecutarSPConLogProceso({
            spName: 'generaResumenLiq',
            spConfig,
            context: {
                IdLiq: '0',
                Periodo: '01/11/2026',
                TipoLiquidacionId: '1',
                GrupoAdicionalId: '0',
                GrupoRep: '0',
                Rep: '0'
            },
            usuario: 'jferreyra',
            db: mockDb,
            executor: async () => ({ status: 200, elapsed: 2 })
        });

        assert.strictEqual(spResult.status, 200);
        assert.strictEqual(sqlLog.length, 2, 'Debe ejecutar INSERT inicial y UPDATE final');

        // 1. INSERT inicial (EN EJECUCION => FIN = NULL)
        assert.ok(sqlLog[0].sql.includes('INSERT INTO LOGPROC'));
        assert.ok(sqlLog[0].sql.includes('SYSDATE, NULL'));
        assert.strictEqual(sqlLog[0].binds.sp, 'MOD_REPORTES.CARGA_RESUMENLIQ');
        assert.ok(sqlLog[0].binds.binds.startsWith('Periodo: 11/2026'));
        assert.ok(sqlLog[0].binds.binds.includes('Usuario: jferreyra'));
        assert.strictEqual(sqlLog[0].binds.tipo, 1);
        assert.strictEqual(sqlLog[0].opts.autoCommit, true);

        // 2. UPDATE final (FINALIZADO => FIN = SYSDATE)
        assert.ok(sqlLog[1].sql.includes('UPDATE LOGPROC SET FIN = SYSDATE WHERE ID = :id'));
        assert.strictEqual(sqlLog[1].binds.id, 777);
        assert.strictEqual(sqlLog[1].opts.autoCommit, true);
    });

    await t.test('transición EN EJECUCION -> ERROR cuando el SP lanza excepción Oracle', async () => {
        processLogger._resetIdStrategy();
        const sqlLog = [];
        const mockDb = {
            simpleExecute: async (sql, binds, opts) => {
                sqlLog.push({ sql: sql.trim(), binds, opts });
                if (sql.includes('INSERT INTO LOGPROC')) {
                    return { outBinds: { outId: [888] } };
                }
                return { rowsAffected: 1 };
            }
        };

        const spConfig = {
            sp_name: 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED',
            in_param: ['vPERIODO', 'vIDTIPOLIQ', 'vIDGRUPOADI', 'vLEY'],
            logProceso: true
        };

        await assert.rejects(
            () => processLogger.ejecutarSPConLogProceso({
                spName: 'generaArchivoAcred',
                spConfig,
                context: { vPERIODO: '01/11/2026', vIDTIPOLIQ: 1, vIDGRUPOADI: 0, vLEY: 0 },
                usuario: 'operador',
                db: mockDb,
                executor: async () => {
                    const e = new Error('ORA-20005: Sin registros para acreditar');
                    e.errorNum = 20005;
                    throw e;
                }
            }),
            /ORA-20005/
        );

        assert.strictEqual(sqlLog.length, 2);
        assert.ok(sqlLog[0].sql.includes('INSERT INTO LOGPROC'));
        assert.ok(sqlLog[1].sql.includes('UPDATE LOGPROC SET FIN = SYSDATE, BINDS = :binds WHERE ID = :id'));
        assert.strictEqual(sqlLog[1].binds.id, 888);
        assert.ok(sqlLog[1].binds.binds.includes('Periodo: 11/2026'));
        assert.ok(sqlLog[1].binds.binds.includes('[ERROR]'));
        assert.ok(sqlLog[1].binds.binds.includes('ORA-20005'));
    });

    await t.test('transición EN EJECUCION -> ERROR cuando el SP retorna status >= 400 (error de negocio)', async () => {
        processLogger._resetIdStrategy();
        const sqlLog = [];
        const mockDb = {
            simpleExecute: async (sql, binds, opts) => {
                sqlLog.push({ sql: sql.trim(), binds, opts });
                if (sql.includes('INSERT INTO LOGPROC')) {
                    return { outBinds: { outId: [889] } };
                }
                return { rowsAffected: 1 };
            }
        };

        const spConfig = {
            sp_name: 'MOD_CAMBIO_PERIODO.P_CAMBIO_PERIODO',
            out_param: ['ValorSalida'],
            logProceso: true
        };

        const res = await processLogger.ejecutarSPConLogProceso({
            spName: 'cambioPeriodo',
            spConfig,
            context: { Periodo: '01/11/2026' },
            usuario: 'admin',
            db: mockDb,
            executor: async () => ({ status: 400, error: 'Periodo ya cerrado', errorCode: 1 })
        });

        assert.strictEqual(res.status, 400);
        assert.strictEqual(sqlLog.length, 2);
        assert.ok(sqlLog[1].binds.binds.includes('[ERROR] Periodo ya cerrado'));
    });

    await t.test('cambia automáticamente a NVL(MAX(ID), 0) + 1 si LOGPROC.ID no tiene trigger (ORA-01400)', async () => {
        processLogger._resetIdStrategy();
        const sqlLog = [];
        const mockDb = {
            simpleExecute: async (sql, binds) => {
                sqlLog.push(sql.trim());
                if (sql.includes('INSERT INTO LOGPROC (SP,')) {
                    const err = new Error('ORA-01400: cannot insert NULL into ("US_SUELDO"."LOGPROC"."ID")');
                    err.errorNum = 1400;
                    throw err;
                }
                if (sql.includes('NVL(MAX(ID), 0) + 1')) {
                    return { outBinds: { outId: [42] } };
                }
                return { rowsAffected: 1 };
            }
        };

        const spConfig = { sp_name: 'MOD_REPORTES.CARGA_RESUMENLIQ', in_param: ['vPERIODO'] };
        await processLogger.ejecutarSPConLogProceso({
            spName: 'generaResumenLiq',
            spConfig,
            context: { Periodo: '01/11/2026' },
            db: mockDb,
            executor: async () => ({ status: 200 })
        });

        assert.strictEqual(sqlLog.length, 3, 'Primer intento falló ORA-01400, reintentó con MAX(ID)+1 y luego hizo UPDATE');
        assert.ok(sqlLog[1].includes('NVL(MAX(ID), 0) + 1'));
        assert.ok(sqlLog[2].includes('UPDATE LOGPROC SET FIN = SYSDATE'));

        // Segunda llamada ya usa directamente la estrategia cacheada sin fallar primero
        sqlLog.length = 0;
        await processLogger.ejecutarSPConLogProceso({
            spName: 'generaResumenLiq',
            spConfig,
            context: { Periodo: '01/11/2026' },
            db: mockDb,
            executor: async () => ({ status: 200 })
        });
        assert.strictEqual(sqlLog.length, 2);
        assert.ok(sqlLog[0].includes('NVL(MAX(ID), 0) + 1'));
        processLogger._resetIdStrategy();
    });

    await t.test('tolerancia a fallos: un error al escribir en LOGPROC nunca bloquea la ejecución del SP', async () => {
        processLogger._resetIdStrategy();
        let spExecuted = false;
        const failingDb = {
            simpleExecute: async () => {
                throw new Error('ORA-00942: table or view does not exist');
            }
        };

        const spConfig = { sp_name: 'MOD_REPORTES.CARGA_RESUMENLIQ', in_param: ['vPERIODO'] };
        const result = await processLogger.ejecutarSPConLogProceso({
            spName: 'generaResumenLiq',
            spConfig,
            context: { Periodo: '01/11/2026' },
            db: failingDb,
            executor: async () => {
                spExecuted = true;
                return { status: 200, ok: true };
            }
        });

        assert.strictEqual(spExecuted, true, 'El SP debe ejecutarse igualmente');
        assert.strictEqual(result.status, 200);
        assert.strictEqual(result.ok, true);
    });
});
