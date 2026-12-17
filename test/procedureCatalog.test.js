const test = require('node:test');
const assert = require('node:assert/strict');
const procedureCatalog = require('../services/procedureCatalog');

test('procedureCatalog resuelve procedimientos y funciones', async (t) => {

    await t.test('obtiene SP existente desde el fallback legacy', async () => {
        procedureCatalog.clearCache();
        const config = await procedureCatalog.getSpConfig('cambioPeriodo');
        assert.ok(config, 'Debe retornar la configuración de cambioPeriodo');
        assert.strictEqual(config.sp_name, 'MOD_CAMBIO_PERIODO.P_Cambio_Periodo');
        assert.deepStrictEqual(config.out_param, ['ValorSalida']);
    });

    await t.test('almacena en memoria RAM el SP consultado', async () => {
        assert.ok(procedureCatalog._spCache.has('cambioPeriodo'));
    });

    await t.test('obtiene Función existente desde el fallback legacy', async () => {
        procedureCatalog.clearCache();
        const config = await procedureCatalog.getFnConfig('verifConcepto');
        assert.ok(config, 'Debe retornar la función verifConcepto');
        assert.strictEqual(config.fn_name, 'MOD_FUNCIONES.EXISTE_CONCEPTO');
    });

    await t.test('almacena en memoria RAM la función consultada', async () => {
        assert.ok(procedureCatalog._fnCache.has('verifConcepto'));
    });


    await t.test('resolveNameParts descompone alias cortos y nombres calificados', () => {
        const r1 = procedureCatalog.resolveNameParts('nov_spiHojaNov');
        assert.strictEqual(r1.pkgName, 'MOD_NOV');
        assert.strictEqual(r1.procName, 'SPI_HOJA_NOV');

        const r2 = procedureCatalog.resolveNameParts('MOD_LIQUIDACION.LIQ_PRINCIPAL');
        assert.strictEqual(r2.pkgName, 'MOD_LIQUIDACION');
        assert.strictEqual(r2.procName, 'LIQ_PRINCIPAL');

        const r3 = procedureCatalog.resolveNameParts('spCalculaNeto');
        assert.strictEqual(r3.pkgName, null);
        assert.strictEqual(r3.procName, 'SP_CALCULA_NETO');
    });

    await t.test('buildConfigFromRows construye configuración de SP a partir de ALL_ARGUMENTS', () => {
        const rows = [
            { PACKAGE_NAME: 'MOD_EMPLEADOS', OBJECT_NAME: 'SPI_LEGAJO', ARGUMENT_NAME: 'P_IDPERS', POSITION: 1, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' },
            { PACKAGE_NAME: 'MOD_EMPLEADOS', OBJECT_NAME: 'SPI_LEGAJO', ARGUMENT_NAME: 'P_PERIODO', POSITION: 2, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' },
            { PACKAGE_NAME: 'MOD_EMPLEADOS', OBJECT_NAME: 'SPI_LEGAJO', ARGUMENT_NAME: 'P_VALOR_SALIDA', POSITION: 3, DATA_TYPE: 'NUMBER', IN_OUT: 'OUT' },
            { PACKAGE_NAME: 'MOD_EMPLEADOS', OBJECT_NAME: 'SPI_LEGAJO', ARGUMENT_NAME: 'P_VALOR_ERROR', POSITION: 4, DATA_TYPE: 'NUMBER', IN_OUT: 'OUT' }
        ];

        const built = procedureCatalog.buildConfigFromRows(rows);
        assert.strictEqual(built.isFunction, false);
        assert.strictEqual(built.config.sp_name, 'MOD_EMPLEADOS.SPI_LEGAJO');
        assert.deepStrictEqual(built.config.in_param, ['Idpers', 'Periodo']);
        assert.deepStrictEqual(built.config.out_param, ['ValorSalida', 'ValorError']);
    });

    await t.test('buildConfigFromRows construye configuración de Función a partir de ALL_ARGUMENTS', () => {
        const rows = [
            { PACKAGE_NAME: 'MOD_FUNCIONES', OBJECT_NAME: 'F_CALCULAR', ARGUMENT_NAME: null, POSITION: 0, DATA_TYPE: 'NUMBER', IN_OUT: 'OUT' },
            { PACKAGE_NAME: 'MOD_FUNCIONES', OBJECT_NAME: 'F_CALCULAR', ARGUMENT_NAME: 'P_ID', POSITION: 1, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' }
        ];

        const built = procedureCatalog.buildConfigFromRows(rows);
        assert.strictEqual(built.isFunction, true);
        assert.strictEqual(built.config.fn_name, 'MOD_FUNCIONES.F_CALCULAR');
        assert.deepStrictEqual(built.config.in_param, { Id: 'P_ID' });
    });

    await t.test('getAllSp y getAllFn devuelven colecciones completas', async () => {
        const allSp = await procedureCatalog.getAllSp();
        const allFn = await procedureCatalog.getAllFn();
        assert.ok(Object.keys(allSp).length > 0);
        assert.ok(Object.keys(allFn).length > 0);
    });

    await t.test('clearCache vacía la memoria RAM', () => {
        procedureCatalog.clearCache();
        assert.strictEqual(procedureCatalog._spCache.size, 0);
        assert.strictEqual(procedureCatalog._fnCache.size, 0);
    });

    await t.test('obtiene SP desde spmapper.generated cuando no está en legacy spmapper', async () => {
        const config = await procedureCatalog.getSpConfig('exportacion_generaArchivoAcred');
        assert.ok(config, 'Debe resolver SP desde generated mapper');
        assert.strictEqual(config.sp_name, 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED');
        assert.ok(config.in_param.includes('vLEY'));
    });

    await t.test('spapi.getSQLcall genera bloque PL/SQL válido y limpio', () => {
        const spapi = require('../db_apis/sp');
        const spConfig = {
            sp_name: 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED ',
            in_param: ['Periodo', 'TipoLiquidacionId', 'GrupoAdicionalId', 'Ley']
        };
        const sql = spapi.getSQLcall(spConfig);
        assert.strictEqual(sql, 'BEGIN MOD_EXPORTACION.GENERA_ARCHIVO_ACRED(:Periodo, :TipoLiquidacionId, :GrupoAdicionalId, :Ley); END;');
    });

    await t.test('spapi.getSQLbinds resuelve campos de forma insensible a mayúsculas y prefijos', () => {
        const spapi = require('../db_apis/sp');
        const spConfig = {
            sp_name: 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED',
            in_param: ['Periodo', 'TipoLiquidacionId', 'GrupoAdicionalId', 'Ley'],
            out_param: ['ValorSalida']
        };
        const context = {
            periodo: 202401,
            tipoliquidacionid: 2,
            vIDGRUPOADI: 0
        };
        const binds = spapi.getSQLbinds(context, spConfig);
        assert.strictEqual(binds.Periodo, 202401);
        assert.strictEqual(binds.TipoLiquidacionId, 2);
        assert.strictEqual(binds.GrupoAdicionalId, 0);
        assert.strictEqual(binds.Ley, null);
        assert.ok(binds.ValorSalida && binds.ValorSalida.dir !== undefined);
    });

    await t.test('spapi.getSQLbinds convierte fechas y números a tipos compatibles con Oracle', () => {
        const spapi = require('../db_apis/sp');
        const spConfig = {
            sp_name: 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED',
            in_param: ['Periodo', 'TipoLiquidacionId', 'GrupoAdicionalId', 'Ley']
        };
        const context = {
            vPERIODO: '2026-09-01',
            vIDTIPOLIQ: '1',
            vIDGRUPOADI: '0',
            vLEY: '0'
        };
        const binds = spapi.getSQLbinds(context, spConfig);
        assert.ok(binds.Periodo instanceof Date, 'Periodo debe convertirse a Date');
        assert.strictEqual(binds.TipoLiquidacionId, 1, 'TipoLiquidacionId debe ser Number');
        assert.strictEqual(binds.GrupoAdicionalId, 0, 'GrupoAdicionalId debe ser Number');
        assert.strictEqual(binds.Ley, 0, 'Ley debe ser Number');
    });

    await t.test('buildConfigFromRows no agrega out_param si el procedimiento de Oracle no tiene argumentos OUT', () => {
        const rows = [
            { PACKAGE_NAME: 'MOD_EXPORTACION', OBJECT_NAME: 'GENERA_ARCHIVO_ACRED', ARGUMENT_NAME: 'VPERIODO', POSITION: 1, DATA_TYPE: 'DATE', IN_OUT: 'IN' },
            { PACKAGE_NAME: 'MOD_EXPORTACION', OBJECT_NAME: 'GENERA_ARCHIVO_ACRED', ARGUMENT_NAME: 'VIDTIPOLIQ', POSITION: 2, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' },
            { PACKAGE_NAME: 'MOD_EXPORTACION', OBJECT_NAME: 'GENERA_ARCHIVO_ACRED', ARGUMENT_NAME: 'VIDGRUPOADI', POSITION: 3, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' },
            { PACKAGE_NAME: 'MOD_EXPORTACION', OBJECT_NAME: 'GENERA_ARCHIVO_ACRED', ARGUMENT_NAME: 'VLEY', POSITION: 4, DATA_TYPE: 'NUMBER', IN_OUT: 'IN' }
        ];
        const built = procedureCatalog.buildConfigFromRows(rows);
        assert.strictEqual(built.isFunction, false);
        assert.deepStrictEqual(built.config.out_param, []);
    });

    await t.test('getSpConfig resuelve alias abreviados y case-insensitive (persUpd, persIns, hojaIns)', async () => {
        procedureCatalog.clearCache();
        const persUpd = await procedureCatalog.getSpConfig('persUpd');
        assert.ok(persUpd, 'Debe resolver persUpd');
        assert.strictEqual(persUpd.sp_name, 'PKG_PERSONAS.SPU_PERSONA');
        assert.ok(persUpd.in_param.includes('vIDPERS'));

        const persIns = await procedureCatalog.getSpConfig('persIns');
        assert.ok(persIns, 'Debe resolver persIns');
        assert.strictEqual(persIns.sp_name, 'MOD_PERSONAS.SPI_PERSONA');

        const hojaIns = await procedureCatalog.getSpConfig('hojains');
        assert.ok(hojaIns, 'Debe resolver hojains case-insensitive');
        assert.strictEqual(hojaIns.sp_name, 'MOD_NOV.SPI_HOJA_NOV');
    });

    await t.test('resolveNameParts detecta CRUD abreviados como persUpd -> PKG_PERSONAS.SPU_PERSONA', () => {
        const r1 = procedureCatalog.resolveNameParts('persUpd');
        assert.strictEqual(r1.pkgName, 'PKG_PERSONAS');
        assert.strictEqual(r1.procName, 'SPU_PERSONA');

        const r2 = procedureCatalog.resolveNameParts('persIns');
        assert.strictEqual(r2.pkgName, 'PKG_PERSONAS');
        assert.strictEqual(r2.procName, 'SPI_PERSONA');

        const r3 = procedureCatalog.resolveNameParts('cargafamDel');
        assert.strictEqual(r3.pkgName, 'PKG_CARGA_FAMILIAR');
        assert.strictEqual(r3.procName, 'SPD_CARGA_FAMILIAR');
    });

    await t.test('spapi.getSQLbinds fuerza siempre el día 01 en parámetros de Periodo (MM/YYYY, YYYY-MM, YYYYMM, DD/MM/YYYY, YYYY-MM-DD)', () => {
        const spapi = require('../db_apis/sp');
        const spConfig = {
            sp_name: 'MOD_EXPORTACION.GENERA_ARCHIVO_ACRED',
            in_param: ['vPERIODO']
        };

        for (const input of ['09/2026', '9/2026', '2026-09', '202609', '092026', '15/09/2026', '2026-09-25']) {
            const binds = spapi.getSQLbinds({ vPERIODO: input }, spConfig);
            assert.ok(binds.vPERIODO instanceof Date, `Para '${input}' debe ser Date`);
            assert.strictEqual(binds.vPERIODO.getFullYear(), 2026, `Año 2026 para '${input}'`);
            assert.strictEqual(binds.vPERIODO.getMonth(), 8, `Mes septiembre (8) para '${input}'`);
            assert.strictEqual(binds.vPERIODO.getDate(), 1, `Día siempre debe ser 1 para '${input}'`);
            assert.strictEqual(binds.vPERIODO.getHours(), 0, `Hora local 00:00:00 para '${input}'`);
        }
    });

    await t.test('getAllSp incluye mappers generados e importProceduresFromObject registra nuevos SPs y FNs', async () => {
        const fs = require('fs');
        const path = require('path');
        const allSp = await procedureCatalog.getAllSp({ dedup: false });
        assert.ok(allSp.exportacion_generaArchivoAcred, 'Debe incluir SPs de spmapper.generated');
        assert.ok(allSp.cambioPeriodo, 'Debe incluir SPs de spmapper legacy');

        // Verificar deduplicación por defecto
        const dedupedSp = await procedureCatalog.getAllSp();
        assert.ok(dedupedSp.HojaIns, 'Debe tener HojaIns como canónico');
        assert.ok(!dedupedSp.nov_spiHojaNov, 'nov_spiHojaNov debe ser unificado bajo HojaIns');
        assert.ok(dedupedSp.HojaIns.aliases && dedupedSp.HojaIns.aliases.includes('nov_spiHojaNov'));
        // in_param no debe incluir vSALIDA ni vERROR
        assert.ok(!dedupedSp.HojaIns.in_param.includes('vSALIDA'));
        assert.ok(!dedupedSp.HojaIns.in_param.includes('vERROR'));
        assert.strictEqual(dedupedSp.HojaIns.in_param.length, 6, 'HojaIns debe tener exactamente 6 in_params');

        const res = procedureCatalog.importProceduresFromObject({
            spTestImportado: {
                sp_name: 'MOD_TEST.SP_PRUEBA',
                in_param: ['vPERIODO']
            },
            fnTestImportada: {
                fn_name: 'MOD_TEST.FN_PRUEBA',
                in_param: { Periodo: 'VPERIODO' },
                out_param: { varName: 'value' }
            }
        });
        assert.strictEqual(res.importedSp, 1);
        assert.strictEqual(res.importedFn, 1);

        const cfgSp = await procedureCatalog.getSpConfig('spTestImportado');
        assert.strictEqual(cfgSp.sp_name, 'MOD_TEST.SP_PRUEBA');
        const cfgFn = await procedureCatalog.getFnConfig('fnTestImportada');
        assert.strictEqual(cfgFn.fn_name, 'MOD_TEST.FN_PRUEBA');

        // Limpiar archivos .local.json de prueba
        try { fs.unlinkSync(path.resolve(__dirname, '..', 'config', 'spmapper.local.json')); } catch (_) {}
        try { fs.unlinkSync(path.resolve(__dirname, '..', 'config', 'fnmapper.local.json')); } catch (_) {}
    });

    await t.test('detectSpError identifica errores de negocio y excepciones de Oracle', () => {
        const spapi = require('../db_apis/sp');

        // Éxito: ValorError = 0
        const successOut = { ValorSalida: '153', ValorError: '0', vErrorMsg: '' };
        assert.strictEqual(spapi.detectSpError(successOut), null, 'ValorError 0 no debe ser detectado como error');

        // Excepción de base de datos (ej: -1 ORA-00001)
        const sqlCodeError = { ValorSalida: '0', ValorError: '-1', vErrorMsg: 'No se pudo agregar la hoja' };
        const detected1 = spapi.detectSpError(sqlCodeError);
        assert.ok(detected1, 'Debe detectar error de SQLCODE -1');
        assert.strictEqual(detected1.code, -1);
        assert.strictEqual(detected1.message, 'No se pudo agregar la hoja');

        // Error de validación de negocio (ej: código 1 o 2 con mensaje)
        const bizError = { ValorSalida: '0', vError: '1', vErrorMsg: 'El DNI ya se encuentra registrado' };
        const detected2 = spapi.detectSpError(bizError);
        assert.ok(detected2, 'Debe detectar error de validación');
        assert.strictEqual(detected2.code, 1);
        assert.strictEqual(detected2.message, 'El DNI ya se encuentra registrado');

        // Solo mensaje de error
        const msgOnly = { Output: null, msgError: 'Fila bloqueada por otro usuario' };
        const detected3 = spapi.detectSpError(msgOnly);
        assert.ok(detected3, 'Debe detectar error por mensaje');
        assert.strictEqual(detected3.message, 'Fila bloqueada por otro usuario');
    });

    await t.test('generaResumenLiq / repo_cargaResumenliq mapea vIDLIQ como 0 (nunca null) para IdLiq, Idliq, idLiq, vIDLIQ o ausente', async () => {
        const spapi = require('../db_apis/sp');
        procedureCatalog.clearCache();

        const genCfg = await procedureCatalog.getSpConfig('repo_cargaResumenliq');
        const legCfg = await procedureCatalog.getSpConfig('generaResumenLiq');
        assert.ok(genCfg, 'Debe resolver repo_cargaResumenliq');
        assert.ok(legCfg, 'Debe resolver generaResumenLiq');

        // 1. Payload exacto reportado desde liq-panel contra firma sincronizada con Oracle (vIDLIQ)
        const basePayload = {
            Periodo: '01/11/2026',
            TipoLiquidacionId: '1',
            GrupoAdicionalId: '0',
            GrupoRep: '0',
            Rep: '0'
        };

        for (const variant of [
            { IdLiq: '0' },
            { IdLiq: 0 },
            { Idliq: '0' },
            { idLiq: 0 },
            { vIDLIQ: '0' },
            { vIDLIQ: 0 },
            { IdLiq: '' },
            { IdLiq: null },
            {} // ausente -> debe usar 0 por defecto
        ]) {
            const payload = { ...basePayload, ...variant };
            const bindsGen = spapi.getSQLbinds(payload, genCfg);
            assert.strictEqual(bindsGen.vIDLIQ, 0, `vIDLIQ debe ser 0 (no null) para ${JSON.stringify(variant)}`);
            assert.ok(bindsGen.vPERIODO instanceof Date, 'vPERIODO debe ser Date');
            assert.strictEqual(bindsGen.vPERIODO.getFullYear(), 2026);
            assert.strictEqual(bindsGen.vPERIODO.getMonth(), 10);
            assert.strictEqual(bindsGen.vPERIODO.getDate(), 1);
            assert.strictEqual(bindsGen.vIDTIPOLIQ, 1);
            assert.strictEqual(bindsGen.vIDGRUPOADIC, 0);
            assert.strictEqual(bindsGen.vIDGRUPOREP, 0);
            assert.strictEqual(bindsGen.vIDREP, 0);

            const bindsLeg = spapi.getSQLbinds(payload, legCfg);
            assert.strictEqual(bindsLeg.IdLiq, 0, `IdLiq debe ser 0 (no null) para ${JSON.stringify(variant)}`);
            assert.strictEqual(bindsLeg.TipoLiquidacionId, 1);
            assert.strictEqual(bindsLeg.GrupoAdicionalId, 0);
            assert.strictEqual(bindsLeg.GrupoRep, 0);
            assert.strictEqual(bindsLeg.Rep, 0);
        }

        // 2. Valor positivo y formato ISO de Periodo + números nativos
        const isoPayload = {
            IdLiq: '12345',
            Periodo: '2026-11-01T03:00:00.000Z',
            TipoLiquidacionId: 1,
            GrupoAdicionalId: 0,
            GrupoRep: 1,
            Rep: 0
        };
        const bindsIso = spapi.getSQLbinds(isoPayload, genCfg);
        assert.strictEqual(bindsIso.vIDLIQ, 12345);
        assert.ok(bindsIso.vPERIODO instanceof Date);
        assert.strictEqual(bindsIso.vPERIODO.getFullYear(), 2026);
        assert.strictEqual(bindsIso.vPERIODO.getMonth(), 10);
        assert.strictEqual(bindsIso.vPERIODO.getDate(), 1);
        assert.strictEqual(bindsIso.vIDTIPOLIQ, 1);
        assert.strictEqual(bindsIso.vIDGRUPOADIC, 0);
        assert.strictEqual(bindsIso.vIDGRUPOREP, 1);
        assert.strictEqual(bindsIso.vIDREP, 0);
    });

    await t.test('otros SPs preservan 0/"0" y resuelven variantes Id*/vID* y palabras que inician con V (Valor, ValorFijo)', async () => {
        const spapi = require('../db_apis/sp');
        const spmapperGenerated = require('../config/spmapper.generated').jsonStoreProcedure;
        procedureCatalog.clearCache();

        // MOD_LIQUIDACION.LIQ_PRINCIPAL (firma sincronizada de Oracle) recibiendo claves legacy con 0 y "0"
        const liqGen = procedureCatalog.sanitizeProcConfig(spmapperGenerated.liq_liqPrincipal);
        const liqBinds = spapi.getSQLbinds({
            Periodo: '01/11/2026',
            GrupoRep: '0',
            Rep: 0,
            IdPersona: '0',
            CargoId: '0',
            TipoLiq: '1',
            GrupoAdicional: '0'
        }, liqGen);
        assert.strictEqual(liqBinds.vGRUPOREP, 0);
        assert.strictEqual(liqBinds.vREP_LIQ, 0);
        assert.strictEqual(liqBinds.vIDPERS_LIQ, 0);
        assert.strictEqual(liqBinds.vIDCARGO_LIQ, 0);
        assert.strictEqual(liqBinds.vIDTIPOLIQ, 1);
        assert.strictEqual(liqBinds.vIDGRUPOADIC, 0);

        // Dirección inversa: MOD_LIQUIDACION.LIQ_PRINCIPAL (firma legacy) recibiendo claves Oracle vID*
        const liqLeg = await procedureCatalog.getSpConfig('liq');
        const liqLegBinds = spapi.getSQLbinds({
            vPERIODO: '01/11/2026',
            vGRUPOREP: '0',
            vREP_LIQ: 0,
            vIDPERS_LIQ: '0',
            vIDCARGO_LIQ: '0',
            vIDTIPOLIQ: '1',
            vIDGRUPOADIC: '0'
        }, liqLeg);
        assert.strictEqual(liqLegBinds.GrupoRep, 0);
        assert.strictEqual(liqLegBinds.Rep, 0);
        assert.strictEqual(liqLegBinds.IdPersona, 0);
        assert.strictEqual(liqLegBinds.CargoId, 0);
        assert.strictEqual(liqLegBinds.TipoLiq, 1);
        assert.strictEqual(liqLegBinds.GrupoAdicional, 0);

        // MOD_REPORTES.ESTABLECE_CONF_BOLETA (vIDLIQ, vIDESTADO) recibiendo IdLiq y IdEstado en 0
        const estadoGen = procedureCatalog.sanitizeProcConfig(spmapperGenerated.repo_estableceConfBoleta);
        const estadoBinds = spapi.getSQLbinds({ IdLiq: '0', IdEstado: '0' }, estadoGen);
        assert.strictEqual(estadoBinds.vIDLIQ, 0);
        assert.strictEqual(estadoBinds.vIDESTADO, 0);

        // MOD_ACREDITACION.P_GENERACION_ACRED_BCO (vVALORFIJO) recibiendo ValorFijo
        const acredGen = procedureCatalog.sanitizeProcConfig(spmapperGenerated.acred_generacionAcredBco);
        const acredBinds = spapi.getSQLbinds({
            Periodo: '01/11/2026',
            TipoLiq: '1',
            GrupoAdicional: '0',
            ValorFijo: '0',
            Cuotas: '1'
        }, acredGen);
        assert.strictEqual(acredBinds.vVALORFIJO, 0);
        assert.strictEqual(acredBinds.vCANTCUOTAS, 1);
        assert.strictEqual(acredBinds.vIDGRUPOADI, 0);

        // normalizeParamName no debe truncar palabras reales que inician con V ni colapsar Id
        assert.strictEqual(spapi.normalizeParamName('IdLiq'), 'liq');
        assert.strictEqual(spapi.normalizeParamName('vIDLIQ'), 'liq');
        assert.strictEqual(spapi.normalizeParamName('Id'), 'id');
        assert.strictEqual(spapi.normalizeParamName('vID'), 'id');
        assert.strictEqual(spapi.normalizeParamName('Valor'), 'valor');
        assert.strictEqual(spapi.normalizeParamName('vVALOR'), 'valor');
        assert.strictEqual(spapi.normalizeParamName('ValorFijo'), 'valorfijo');
        assert.strictEqual(spapi.normalizeParamName('vVALORFIJO'), 'valorfijo');
        assert.strictEqual(spapi.normalizeParamName('Vesley'), 'esley');
        assert.strictEqual(spapi.normalizeParamName('Vnroadi'), 'nroadi');
        assert.strictEqual(spapi.normalizeParamName('Vorden'), 'orden');
        assert.strictEqual(spapi.normalizeParamName('Vtipoliq'), 'tipoliq');
        assert.strictEqual(spapi.normalizeParamName('Vperiodo'), 'periodo');
        assert.strictEqual(spapi.normalizeParamName('Vvto'), 'vto');
    });

    await t.test('detectSpError y execStoreProcedure manejan ValorSalida (código) + ValorError/VmsgError (texto) y SPs clásicos', async () => {
        const spapi = require('../db_apis/sp');
        const database = require('../services/database');
        const origSimpleExecute = database.simpleExecute;

        // 1. ValorSalida = "0" + ValorError = texto de éxito -> null (HTTP 200)
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: '0', ValorError: 'Operación realizada con éxito.' }),
            null
        );
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: 0, ValorError: 'OK' }),
            null
        );
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: '0', ValorError: 'Éxito' }),
            null
        );
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: '0', ValorError: '' }),
            null
        );
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: '0', VmsgError: 'Operación realizada con éxito.' }),
            null
        );

        // 2. ValorSalida != 0 + ValorError/VmsgError texto -> HTTP 400 con errorCode numérico y mensaje real
        const err2 = spapi.detectSpError({
            ValorSalida: '2',
            ValorError: 'No existe acreditación para el cargo indicado'
        });
        assert.ok(err2);
        assert.strictEqual(err2.code, 2);
        assert.strictEqual(err2.message, 'No existe acreditación para el cargo indicado');
        assert.strictEqual(err2.status, 400);

        const errNeg = spapi.detectSpError({
            ValorSalida: '-1',
            ValorError: 'La cuenta ya se encuentra bloqueada'
        });
        assert.ok(errNeg);
        assert.strictEqual(errNeg.code, -1);
        assert.strictEqual(errNeg.message, 'La cuenta ya se encuentra bloqueada');
        assert.strictEqual(errNeg.status, 400);

        const errVmsg = spapi.detectSpError({
            ValorSalida: '3',
            VmsgError: 'DNI no encontrado'
        });
        assert.ok(errVmsg);
        assert.strictEqual(errVmsg.code, 3);
        assert.strictEqual(errVmsg.message, 'DNI no encontrado');
        assert.strictEqual(errVmsg.status, 400);

        // 3. SPs clásicos (vError numérico + vSalida ID + vErrorMsg) mantienen comportamiento intacto
        assert.strictEqual(
            spapi.detectSpError({ vError: 0, vSalida: 123 }),
            null
        );
        assert.strictEqual(
            spapi.detectSpError({ ValorSalida: '153', ValorError: '0', vErrorMsg: '' }),
            null
        );
        const classicErr = spapi.detectSpError({ vError: 5, vErrorMsg: 'Error de negocio' });
        assert.ok(classicErr);
        assert.strictEqual(classicErr.code, 5);
        assert.strictEqual(classicErr.message, 'Error de negocio');
        assert.strictEqual(classicErr.status, 400);

        const classicDbErr = spapi.detectSpError({ ValorSalida: '0', ValorError: '-1', vErrorMsg: 'ORA-00001' });
        assert.ok(classicDbErr);
        assert.strictEqual(classicDbErr.code, -1);
        assert.strictEqual(classicDbErr.status, 500);

        // 4. execStoreProcedure completo para fn_bloquearCtaBco (binding de 0/"0" + evaluación de out)
        const bloquearCfg = {
            sp_name: 'MOD_FUNCIONES.BLOQUEAR_CTA_BCO',
            in_param: ['vIDREP', 'Vorden', 'Vtipoliq', 'Vnroadi', 'Vperiodo', 'Vvto', 'Vesley'],
            out_param: ['ValorSalida', 'ValorError']
        };

        try {
            database.simpleExecute = async () => ({
                outBinds: { ValorSalida: '0', ValorError: 'Operación realizada con éxito.' }
            });
            const okRes = await spapi.execStoreProcedure({
                vIDREP: '0',
                Orden: '10',
                TipoLiq: '1',
                NroAdi: '0',
                Periodo: '01/11/2026',
                Vto: '01/11/2026',
                EsLey: '0'
            }, bloquearCfg);
            assert.strictEqual(okRes.status, 200);
            assert.strictEqual(okRes.error, undefined);
            assert.strictEqual(okRes.errorCode, undefined);
            assert.deepStrictEqual(okRes.out, { ValorSalida: '0', ValorError: 'Operación realizada con éxito.' });
            assert.strictEqual(okRes.params.vIDREP, 0);
            assert.strictEqual(okRes.params.Vorden, 10);
            assert.strictEqual(okRes.params.Vtipoliq, 1);
            assert.strictEqual(okRes.params.Vnroadi, 0);
            assert.strictEqual(okRes.params.Vesley, 0);

            database.simpleExecute = async () => ({
                outBinds: { ValorSalida: '2', ValorError: 'No existe acreditación para el cargo indicado' }
            });
            const failRes = await spapi.execStoreProcedure({
                vIDREP: 1,
                Vorden: 10,
                Vtipoliq: 1,
                Vnroadi: 0,
                Vperiodo: '01/11/2026',
                Vvto: '01/11/2026',
                Vesley: 0
            }, bloquearCfg);
            assert.strictEqual(failRes.status, 400);
            assert.strictEqual(failRes.errorCode, 2);
            assert.strictEqual(failRes.error, 'No existe acreditación para el cargo indicado');
        } finally {
            database.simpleExecute = origSimpleExecute;
        }
    });
});

