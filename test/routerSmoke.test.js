const assert = require('node:assert/strict');
const test = require('node:test');
const express = require('express');
const http = require('node:http');
const router = require('../services/router');
const controlUser = require('../controllers/controlUsers');

const app = express();
app.use('/api', router);

function executeRequest({ method = 'GET', url, headers = {}, body = null }) {
    return new Promise(resolve => {
        const req = new http.IncomingMessage();
        req.method = method;
        req.url = url;
        req.headers = { host: 'localhost', ...headers };
        req.connection = { remoteAddress: '127.0.0.1' };
        req.socket = req.connection;

        const res = new http.ServerResponse(req);
        let data = '';
        res.write = chunk => {
            data += chunk;
            return true;
        };
        res.end = chunk => {
            if (chunk) data += chunk;
            resolve({
                statusCode: res.statusCode,
                body: data
            });
        };

        if (body) {
            req.body = body;
        }

        app.handle(req, res);
    });
}

test('Router responde catálogos de mappers y rutas de error sin base de datos', async t => {
    await t.test('GET /api/en/list retorna entidades mapeadas', async () => {
        const res = await executeRequest({ url: '/api/en/list' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.ok(data.hoja);
        assert.ok(data.reparticion);
    });

    await t.test('GET /api/view/list retorna vistas mapeadas', async () => {
        const res = await executeRequest({ url: '/api/view/list' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.ok(data.configServer);
    });

    await t.test('GET /api/sp/list retorna procedures mapeados', async () => {
        const res = await executeRequest({ url: '/api/sp/list' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.ok(data.liq);
    });

    await t.test('GET /api/fn/list retorna funciones mapeadas', async () => {
        const res = await executeRequest({ url: '/api/fn/list' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.ok(data.verifConcepto);
    });

    await t.test('GET /api/repo/list retorna reportes mapeados', async () => {
        const res = await executeRequest({ url: '/api/repo/list' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.ok(data.resumenLiq);
    });

    await t.test('GET /api/view/noExiste responde 404', async () => {
        const res = await executeRequest({ url: '/api/view/noExiste' });
        assert.equal(res.statusCode, 404);
    });

    await t.test('GET /api/generaNovIPSST sin uploadId responde 400', async () => {
        const res = await executeRequest({ url: '/api/generaNovIPSST' });
        assert.equal(res.statusCode, 400);
    });

    await t.test('GET /api/view/configServer con campo no permitido en fields responde 400', async () => {
        const res = await executeRequest({ url: '/api/view/configServer?fields=CampoInexistente' });
        assert.equal(res.statusCode, 400);
        const data = JSON.parse(res.body);
        assert.match(data.error, /Campo no permitido en selección/);
    });

    const adminHeaders = { 'x-admin-key': process.env.ADMIN_ACCESS_KEY || 'admin_liq_2026' };

    await t.test('POST /api/admin/verify valida clave de administración', async () => {
        const resBad = await executeRequest({
            method: 'POST',
            url: '/api/admin/verify',
            headers: { 'x-admin-key': 'clave_invalida' }
        });
        assert.equal(resBad.statusCode, 401);

        const resOk = await executeRequest({
            method: 'POST',
            url: '/api/admin/verify',
            headers: adminHeaders
        });
        assert.equal(resOk.statusCode, 200);
        const data = JSON.parse(resOk.body);
        assert.equal(data.authenticated, true);
    });

    await t.test('POST /api/view/refresh rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({ method: 'POST', url: '/api/view/refresh' });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/view/refresh reinicia la caché con clave y responde 200', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/refresh',
            headers: adminHeaders
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.ok(data.totalViews > 0);
    });

    await t.test('POST /api/admin/init-view-mapper rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({ method: 'POST', url: '/api/admin/init-view-mapper' });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/admin/init-view-mapper inicializa infraestructura con clave y responde 200', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/init-view-mapper',
            headers: adminHeaders
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.ok(Array.isArray(data.steps));
    });

    await t.test('POST /api/view/seed-from-file rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({ method: 'POST', url: '/api/view/seed-from-file' });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/view/seed-from-file sincroniza vistas con clave y responde 200', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/seed-from-file',
            headers: adminHeaders
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.ok(data.total > 0);
        assert.equal(data.successful, data.total);
    });

    await t.test('POST /api/view/import-json rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({ method: 'POST', url: '/api/view/import-json' });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/view/import-json rechaza payload no válido (400)', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/import-json',
            headers: adminHeaders,
            body: 'invalido'
        });
        assert.equal(res.statusCode, 400);
    });

    await t.test('POST /api/view/import-json importa objeto de vistas con clave y responde 200', async () => {
        const payload = {
            vistaImportadaTest: {
                fields: { Id: '1' },
                sql: { fromClause: ['FROM DUAL'] }
            }
        };
        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/import-json',
            headers: adminHeaders,
            body: payload
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.equal(data.successful, 1);
    });

    await t.test('POST /api/view/save rechaza solicitud sin nombre con clave', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/save',
            headers: adminHeaders,
            body: {}
        });
        assert.equal(res.statusCode, 400);
    });

    await t.test('POST /api/view/save registra vista con clave y la deja disponible en memoria', async () => {
        const newView = {
            viewName: 'testViewCreadaPorApi',
            description: 'Vista de prueba creada dinámicamente',
            fields: {
                Id: 'p.idpers',
                Dni: 'p.dni'
            },
            fromClause: ['FROM personas p'],
            whereFields: { Dni: 'p.dni' }
        };

        const res = await executeRequest({
            method: 'POST',
            url: '/api/view/save',
            headers: adminHeaders,
            body: newView
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.equal(data.viewName, 'testViewCreadaPorApi');

        // Verificar que ahora está disponible en el catálogo
        const listRes = await executeRequest({ url: '/api/view/list' });
        const listData = JSON.parse(listRes.body);
        assert.ok(listData.testViewCreadaPorApi, 'La nueva vista debe figurar en el catálogo');
    });

    await t.test('DELETE /api/view/testViewCreadaPorApi desactiva la vista con clave', async () => {
        const res = await executeRequest({
            method: 'DELETE',
            url: '/api/view/testViewCreadaPorApi',
            headers: adminHeaders
        });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
    });

    await t.test('POST /api/adduser rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/adduser',
            body: { usr: 'test', pws: '123', email: 'test@example.com' }
        });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/adduser con clave de admin pero sin campos requeridos responde 400', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/adduser',
            headers: adminHeaders,
            body: {}
        });
        assert.equal(res.statusCode, 400);
    });

    await t.test('createJwtHS256 genera token JWT RFC 7519 válido', () => {
        const token = controlUser.createJwtHS256({ sub: 'admin', role: 1 }, 'test-secret', 3600);
        assert.ok(token);
        const parts = token.split('.');
        assert.equal(parts.length, 3);
        const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
        assert.equal(header.alg, 'HS256');
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        assert.equal(payload.sub, 'admin');
        assert.equal(payload.role, 1);
        assert.ok(payload.exp > payload.iat);
    });

    await t.test('POST /api/sql/execute rechaza solicitud sin clave de admin (401)', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/sql/execute',
            body: { sql: 'SELECT 1 FROM DUAL' }
        });
        assert.equal(res.statusCode, 401);
    });

    await t.test('POST /api/sql/execute rechaza consulta no SELECT o con punto y coma (400)', async () => {
        const res1 = await executeRequest({
            method: 'POST',
            url: '/api/sql/execute',
            headers: adminHeaders,
            body: { sql: 'DROP TABLE EMPLEADOS' }
        });
        assert.equal(res1.statusCode, 400);

        const res2 = await executeRequest({
            method: 'POST',
            url: '/api/sql/execute',
            headers: adminHeaders,
            body: { sql: 'SELECT 1 FROM DUAL;' }
        });
        assert.equal(res2.statusCode, 400);
    });

    await t.test('GET /api/openapi.json retorna la especificación OpenAPI 3.0', async () => {
        const res = await executeRequest({ url: '/api/openapi.json' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.openapi, '3.0.3');
        assert.ok(data.paths['/auth/login']);
        assert.ok(data.paths['/view/{name}']);
    });

    await t.test('GET /api/docs retorna interfaz Swagger UI HTML', async () => {
        const res = await executeRequest({ url: '/api/docs' });
        assert.equal(res.statusCode, 200);
        assert.ok(res.body.includes('SwaggerUIBundle'));
    });

    await t.test('GET /api/status responde 200 con telemetria publica', async () => {
        const res = await executeRequest({ url: '/api/status' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
        assert.equal(data.service, 'node-apiliq');
        assert.ok(data.uptime);
        assert.ok(data.database);
    });

    await t.test('GET /api/health responde 200 con telemetria publica', async () => {
        const res = await executeRequest({ url: '/api/health' });
        assert.equal(res.statusCode, 200);
        const data = JSON.parse(res.body);
        assert.equal(data.status, 'ok');
    });

    await t.test('clientAuth en router: protege endpoints de datos cuando REQUIRE_AUTH=true', async () => {
        const origRequire = process.env.REQUIRE_AUTH;
        const origClient = process.env.API_CLIENT_KEY;
        const origAdmin = process.env.ADMIN_ACCESS_KEY;
        const origSecret = process.env.JWT_SECRET;

        try {
            process.env.REQUIRE_AUTH = 'true';
            process.env.API_CLIENT_KEY = 'clave_cliente_test';
            process.env.ADMIN_ACCESS_KEY = 'clave_admin_test';
            process.env.JWT_SECRET = 'secret_test';

            // 1. Sin credenciales -> 401
            const resAnon = await executeRequest({ url: '/api/view/list' });
            assert.equal(resAnon.statusCode, 401);

            // 2. Con X-API-Key -> 200
            const resClient = await executeRequest({ 
                url: '/api/view/list',
                headers: { 'x-api-key': 'clave_cliente_test' }
            });
            assert.equal(resClient.statusCode, 200);

            // 3. Con X-Admin-Key -> 200
            const resAdmin = await executeRequest({ 
                url: '/api/view/list',
                headers: { 'x-admin-key': 'clave_admin_test' }
            });
            assert.equal(resAdmin.statusCode, 200);

            // 4. Con Bearer JWT -> 200
            const validToken = controlUser.createJwtHS256({ sub: 'user1' }, 'secret_test', 3600);
            const resJwt = await executeRequest({ 
                url: '/api/view/list',
                headers: { 'authorization': `Bearer ${validToken}` }
            });
            assert.equal(resJwt.statusCode, 200);

            // 5. Telemetria publica /status sigue respondiendo 200 sin clave
            const resStatus = await executeRequest({ url: '/api/status' });
            assert.equal(resStatus.statusCode, 200);

            // 6. POST /api/auth/login sin X-API-Key rechaza con 401
            const resLoginNoKey = await executeRequest({
                method: 'POST',
                url: '/api/auth/login',
                body: { usr: 'admin', pws: '123' }
            });
            assert.equal(resLoginNoKey.statusCode, 401);
            const loginNoKeyJson = JSON.parse(resLoginNoKey.body);
            assert.equal(loginNoKeyJson.code, 'UNAUTHORIZED_CLIENT');

            // 8. GET /api/openapi.json y /api/docs protegidos cuando REQUIRE_AUTH=true
            const resOpenApiNoKey = await executeRequest({ url: '/api/openapi.json' });
            assert.equal(resOpenApiNoKey.statusCode, 401);

            const resOpenApiWithKey = await executeRequest({
                url: '/api/openapi.json',
                headers: { 'x-api-key': 'clave_cliente_test' }
            });
            assert.equal(resOpenApiWithKey.statusCode, 200);

            const resDocsNoKey = await executeRequest({ url: '/api/docs' });
            assert.equal(resDocsNoKey.statusCode, 401);

            const resDocsWithKey = await executeRequest({
                url: '/api/docs?api_key=clave_cliente_test'
            });
            assert.equal(resDocsWithKey.statusCode, 200);
            assert.ok(resDocsWithKey.body.includes('SwaggerUIBundle'));
        } finally {
            if (origRequire !== undefined) process.env.REQUIRE_AUTH = origRequire;
            else delete process.env.REQUIRE_AUTH;

            if (origClient !== undefined) process.env.API_CLIENT_KEY = origClient;
            else delete process.env.API_CLIENT_KEY;

            if (origAdmin !== undefined) process.env.ADMIN_ACCESS_KEY = origAdmin;
            else delete process.env.ADMIN_ACCESS_KEY;

            if (origSecret !== undefined) process.env.JWT_SECRET = origSecret;
            else delete process.env.JWT_SECRET;
        }
    });

    await t.test('POST /api/sp/generaResumenLiq mantiene vIDLIQ === 0 con IdLiq="0", IdLiq=0 o ausente', async () => {
        const database = require('../services/database');
        const procedureCatalog = require('../services/procedureCatalog');
        const origSimpleExecute = database.simpleExecute;

        // Simular que spCache tiene la firma sincronizada desde Oracle (con vIDLIQ) para generaResumenLiq
        procedureCatalog.clearCache();
        const syncedCfg = await procedureCatalog.getSpConfig('repo_cargaResumenliq');
        procedureCatalog._spCache.set('generaResumenLiq', syncedCfg);

        const capturedCalls = [];
        database.simpleExecute = async (query, binds) => {
            capturedCalls.push({ query, binds });
            if (query.includes('INSERT INTO LOGPROC')) {
                return { outBinds: { outId: [101] } };
            }
            return { outBinds: undefined };
        };

        try {
            // Caso 1: payload exacto del frontend liq-panel con strings "0" y Periodo DD/MM/YYYY
            const res1 = await executeRequest({
                method: 'POST',
                url: '/api/sp/generaResumenLiq',
                body: {
                    IdLiq: '0',
                    Periodo: '01/11/2026',
                    TipoLiquidacionId: '1',
                    GrupoAdicionalId: '0',
                    GrupoRep: '0',
                    Rep: '0'
                }
            });
            assert.equal(res1.statusCode, 200);
            const data1 = JSON.parse(res1.body);
            assert.equal(data1.params.vIDLIQ, 0);
            assert.equal(data1.params.vIDTIPOLIQ, 1);
            assert.equal(data1.params.vIDGRUPOADIC, 0);
            assert.equal(data1.params.vIDGRUPOREP, 0);
            assert.equal(data1.params.vIDREP, 0);
            const spCalls1 = capturedCalls.filter(c => c.query.startsWith('BEGIN '));
            const logCalls1 = capturedCalls.filter(c => c.query.includes('LOGPROC'));
            assert.strictEqual(spCalls1[0].binds.vIDLIQ, 0);
            assert.ok(spCalls1[0].binds.vPERIODO instanceof Date);
            assert.equal(logCalls1.length, 2, 'Debe registrar INSERT y UPDATE en LOGPROC');
            assert.ok(logCalls1[0].binds.binds.includes('Periodo: 11/2026'));

            // Caso 2: Periodo en ISO y IdLiq ausente -> debe resolver vIDLIQ = 0 por defecto
            const res2 = await executeRequest({
                method: 'POST',
                url: '/api/sp/generaResumenLiq',
                body: {
                    Periodo: '2026-11-01T03:00:00.000Z',
                    TipoLiquidacionId: 1,
                    GrupoAdicionalId: 0,
                    GrupoRep: 0,
                    Rep: 0
                }
            });
            assert.equal(res2.statusCode, 200);
            const data2 = JSON.parse(res2.body);
            assert.equal(data2.params.vIDLIQ, 0);
            const spCalls2 = capturedCalls.filter(c => c.query.startsWith('BEGIN '));
            assert.strictEqual(spCalls2[1].binds.vIDLIQ, 0);
            assert.ok(spCalls2[1].binds.vPERIODO instanceof Date);
            assert.equal(spCalls2[1].binds.vPERIODO.getFullYear(), 2026);
            assert.equal(spCalls2[1].binds.vPERIODO.getMonth(), 10);
            assert.equal(spCalls2[1].binds.vPERIODO.getDate(), 1);
        } finally {
            database.simpleExecute = origSimpleExecute;
            procedureCatalog.clearCache();
        }
    });

    await t.test('GET /api/audit requiere X-Admin-Key y devuelve los registros filtrados', async () => {
        const fs = require('node:fs');
        const os = require('node:os');
        const path = require('node:path');
        const origAdmin = process.env.ADMIN_ACCESS_KEY;
        const origDir = process.env.AUDIT_LOG_DIR;
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apiliq-router-audit-'));

        try {
            process.env.ADMIN_ACCESS_KEY = 'clave_admin_audit_test';
            process.env.AUDIT_LOG_DIR = tmpDir;

            await fs.promises.writeFile(
                path.join(tmpDir, 'audit-2026-11-15.jsonl'),
                JSON.stringify({
                    timestamp: '2026-11-15T12:00:00.000Z',
                    metodo: 'POST',
                    ruta: '/api/sp/generaResumenLiq',
                    status: 200,
                    usuario: 'admin',
                    rol: 1
                }) + '\n',
                'utf8'
            );

            // Sin clave -> 401
            const resNoKey = await executeRequest({ url: '/api/audit' });
            assert.equal(resNoKey.statusCode, 401);

            // Con X-Admin-Key -> 200 y registros
            const resOk = await executeRequest({
                url: '/api/audit?usuario=admin&limit=50',
                headers: { 'x-admin-key': 'clave_admin_audit_test' }
            });
            assert.equal(resOk.statusCode, 200);
            const json = JSON.parse(resOk.body);
            assert.equal(json.status, 'ok');
            assert.equal(json.total, 1);
            assert.equal(json.items[0].ruta, '/api/sp/generaResumenLiq');
        } finally {
            if (origAdmin !== undefined) process.env.ADMIN_ACCESS_KEY = origAdmin;
            else delete process.env.ADMIN_ACCESS_KEY;
            if (origDir !== undefined) process.env.AUDIT_LOG_DIR = origDir;
            else delete process.env.AUDIT_LOG_DIR;
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('POST /api/admin/db-reconnect exige X-Admin-Key y delega en database.reconnectPool', async () => {
        const database = require('../services/database');
        const origAdmin = process.env.ADMIN_ACCESS_KEY;
        const origReconnect = database.reconnectPool;

        try {
            process.env.ADMIN_ACCESS_KEY = 'clave_admin_reconnect_test';

            // Sin clave -> 401
            const resNoKey = await executeRequest({
                method: 'POST',
                url: '/api/admin/db-reconnect',
                body: { connectionString: '10.0.0.20:1521/orcl' }
            });
            assert.equal(resNoKey.statusCode, 401);

            // Con clave y mock de reconnectPool -> 200
            let receivedOpts = null;
            database.reconnectPool = async (opts) => {
                receivedOpts = opts;
                return {
                    status: 'ok',
                    previousConnectionString: '10.0.0.10:1521/orcl',
                    connectionString: opts.connectionString,
                    persisted: true,
                    resetToEnv: false,
                    overrideFile: 'database.local.json',
                    pool: { status: 'open', open: true }
                };
            };

            const resOk = await executeRequest({
                method: 'POST',
                url: '/api/admin/db-reconnect',
                headers: { 'x-admin-key': 'clave_admin_reconnect_test' },
                body: { connectionString: '10.0.0.20:1521/orcl', persist: true }
            });
            assert.equal(resOk.statusCode, 200);
            const data = JSON.parse(resOk.body);
            assert.equal(data.status, 'ok');
            assert.equal(data.connectionString, '10.0.0.20:1521/orcl');
            assert.equal(receivedOpts.connectionString, '10.0.0.20:1521/orcl');
            assert.equal(receivedOpts.persist, true);
        } finally {
            database.reconnectPool = origReconnect;
            if (origAdmin !== undefined) process.env.ADMIN_ACCESS_KEY = origAdmin;
            else delete process.env.ADMIN_ACCESS_KEY;
        }
    });

    await t.test('POST /api/sp/fn_bloquearCtaBco responde 200 con ValorSalida="0" + texto de éxito y 400 con ValorSalida="2"', async () => {
        const database = require('../services/database');
        const procedureCatalog = require('../services/procedureCatalog');
        const origSimpleExecute = database.simpleExecute;

        procedureCatalog.clearCache();
        procedureCatalog._spCache.set('fn_bloquearCtaBco', {
            sp_name: 'MOD_FUNCIONES.BLOQUEAR_CTA_BCO',
            in_param: ['vIDREP', 'Vorden', 'Vtipoliq', 'Vnroadi', 'Vperiodo', 'Vvto', 'Vesley'],
            out_param: ['ValorSalida', 'ValorError']
        });

        try {
            // 1. Caso éxito: ValorSalida = "0", ValorError = "Operación realizada con éxito."
            database.simpleExecute = async () => ({
                outBinds: { ValorSalida: '0', ValorError: 'Operación realizada con éxito.' }
            });
            const resOk = await executeRequest({
                method: 'POST',
                url: '/api/sp/fn_bloquearCtaBco',
                body: {
                    vIDREP: '0',
                    Vorden: '100',
                    Vtipoliq: '1',
                    Vnroadi: '0',
                    Vperiodo: '01/11/2026',
                    Vvto: '01/11/2026',
                    Vesley: '0'
                }
            });
            assert.equal(resOk.statusCode, 200);
            const dataOk = JSON.parse(resOk.body);
            assert.equal(dataOk.status, 200);
            assert.equal(dataOk.error, undefined);
            assert.equal(dataOk.errorCode, undefined);
            assert.deepEqual(dataOk.out, { ValorSalida: '0', ValorError: 'Operación realizada con éxito.' });
            assert.equal(dataOk.params.vIDREP, 0);
            assert.equal(dataOk.params.Vnroadi, 0);
            assert.equal(dataOk.params.Vesley, 0);

            // 2. Caso error negocio: ValorSalida = "2", ValorError = mensaje real
            database.simpleExecute = async () => ({
                outBinds: { ValorSalida: '2', ValorError: 'No existe acreditación para el cargo indicado' }
            });
            const resErr = await executeRequest({
                method: 'POST',
                url: '/api/sp/fn_bloquearCtaBco',
                body: {
                    vIDREP: 1,
                    Vorden: 100,
                    Vtipoliq: 1,
                    Vnroadi: 0,
                    Vperiodo: '01/11/2026',
                    Vvto: '01/11/2026',
                    Vesley: 0
                }
            });
            assert.equal(resErr.statusCode, 400);
            const dataErr = JSON.parse(resErr.body);
            assert.equal(dataErr.status, 400);
            assert.equal(dataErr.errorCode, 2);
            assert.equal(dataErr.error, 'No existe acreditación para el cargo indicado');
        } finally {
            database.simpleExecute = origSimpleExecute;
            procedureCatalog.clearCache();
        }
    });
});

