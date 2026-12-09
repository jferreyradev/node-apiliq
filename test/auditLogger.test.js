const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const auditLogger = require('../services/auditLogger');
const controlUser = require('../controllers/controlUsers');

function runExpressRequest(app, { method = 'GET', url = '/', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const req = new http.IncomingMessage();
        req.method = method;
        req.url = url;
        req.headers = { host: 'localhost', ...headers };
        req.connection = { remoteAddress: '10.0.0.5' };
        req.socket = req.connection;
        if (body !== null && body !== undefined) {
            req.body = body;
        }

        const res = new http.ServerResponse(req);
        let raw = '';
        res.write = chunk => {
            raw += chunk;
            return true;
        };
        res.end = chunk => {
            if (chunk) raw += chunk;
            res.emit('finish');
            resolve({ statusCode: res.statusCode, body: raw });
        };

        try {
            app.handle(req, res);
        } catch (err) {
            reject(err);
        }
    });
}

test('auditLogger - sanitización de datos sensibles', async (t) => {
    await t.test('enmascara claves, passwords, tokens y headers sensibles de forma recursiva', () => {
        const input = {
            usr: 'jferreyra',
            password: 'super_secret_password',
            pws: 'mi_clave_123',
            clave: 'abc',
            nuevaClave: 'xyz',
            nested: {
                token: 'eyJhbGciOiJIUzI1NiJ9.xxx.yyy',
                secret: 'top-secret',
                normalField: 'valor-ok',
                arrayItems: [
                    { authorization: 'Bearer abc', id: 1 },
                    { 'x-api-key': 'client-key', 'x-admin-key': 'admin-key', ok: true }
                ]
            },
            Periodo: '01/11/2026',
            IdLiq: 0
        };

        const clean = auditLogger.sanitizeValue(input);
        assert.strictEqual(clean.usr, 'jferreyra');
        assert.strictEqual(clean.password, '[REDACTED]');
        assert.strictEqual(clean.pws, '[REDACTED]');
        assert.strictEqual(clean.clave, '[REDACTED]');
        assert.strictEqual(clean.nuevaClave, '[REDACTED]');
        assert.strictEqual(clean.nested.token, '[REDACTED]');
        assert.strictEqual(clean.nested.secret, '[REDACTED]');
        assert.strictEqual(clean.nested.normalField, 'valor-ok');
        assert.strictEqual(clean.nested.arrayItems[0].authorization, '[REDACTED]');
        assert.strictEqual(clean.nested.arrayItems[0].id, 1);
        assert.strictEqual(clean.nested.arrayItems[1]['x-api-key'], '[REDACTED]');
        assert.strictEqual(clean.nested.arrayItems[1]['x-admin-key'], '[REDACTED]');
        assert.strictEqual(clean.nested.arrayItems[1].ok, true);
        assert.strictEqual(clean.Periodo, '01/11/2026');
        assert.strictEqual(clean.IdLiq, 0);
    });

    await t.test('maneja referencias circulares, buffers y cadenas largas sin fallar', () => {
        const obj = { nombre: 'test', bin: Buffer.from('hola'), largo: 'a'.repeat(3000) };
        obj.self = obj;

        const clean = auditLogger.sanitizeValue(obj);
        assert.strictEqual(clean.self, '[Circular]');
        assert.strictEqual(clean.bin, '[Buffer 4 bytes]');
        assert.ok(clean.largo.includes('[truncated'));
    });

    await t.test('sanitizeHeaders oculta authorization, x-api-key y x-admin-key', () => {
        const clean = auditLogger.sanitizeHeaders({
            authorization: 'Bearer secreto',
            'x-api-key': 'key1',
            'x-admin-key': 'key2',
            'x-project-key': 'mun-tucuman'
        });
        assert.strictEqual(clean.authorization, '[REDACTED]');
        assert.strictEqual(clean['x-api-key'], '[REDACTED]');
        assert.strictEqual(clean['x-admin-key'], '[REDACTED]');
        assert.strictEqual(clean['x-project-key'], 'mun-tucuman');
    });
});

test('auditLogger - middleware de auditoría (éxito, error, JWT y tolerancia a fallos)', async (t) => {
    await t.test('registra peticiones mutantes exitosas con usuario/rol JWT, IP real, projectKey y body sanitizado', async () => {
        const entries = [];
        const writer = { writeEntry: async (e) => { entries.push(e); } };
        const secret = process.env.JWT_SECRET || 'liqsys_secret_jwt_key_2026';
        const token = controlUser.createJwtHS256({ sub: 'operador1', role: 2 }, secret, 3600);

        const app = express();
        app.use(auditLogger.createAuditMiddleware({ writer, enabled: true }));
        app.post('/api/sp/setClaveUsuario', (req, res) => {
            res.status(200).json({ status: 200, ok: true });
        });
        app.get('/api/view/resumenLiq', (req, res) => {
            res.status(200).json([]);
        });

        // POST mutante -> debe registrarse
        const resPost = await runExpressRequest(app, {
            method: 'POST',
            url: '/api/sp/setClaveUsuario?api_key=secreta123&debug=1',
            headers: {
                authorization: `Bearer ${token}`,
                'x-project-key': 'liq-panel',
                'cf-connecting-ip': '200.1.2.3'
            },
            body: { IdUsuario: 10, Clave: 'miPassword123', nuevaClave: 'otraPassword456' }
        });
        assert.strictEqual(resPost.statusCode, 200);

        // GET 200 -> NO debe registrarse
        const resGetOk = await runExpressRequest(app, {
            method: 'GET',
            url: '/api/view/resumenLiq'
        });
        assert.strictEqual(resGetOk.statusCode, 200);

        await new Promise(r => setImmediate(r));

        assert.strictEqual(entries.length, 1, 'Solo debe registrar la operación mutante, no el GET 200');
        const e = entries[0];
        assert.strictEqual(e.metodo, 'POST');
        assert.strictEqual(e.ruta, '/api/sp/setClaveUsuario');
        assert.strictEqual(e.status, 200);
        assert.strictEqual(e.ip, '200.1.2.3');
        assert.strictEqual(e.projectKey, 'liq-panel');
        assert.strictEqual(e.usuario, 'operador1');
        assert.strictEqual(e.rol, 2);
        assert.strictEqual(e.error, null);
        assert.strictEqual(e.query.api_key, '[REDACTED]');
        assert.strictEqual(e.query.debug, '1');
        assert.strictEqual(e.body.IdUsuario, 10);
        assert.strictEqual(e.body.Clave, '[REDACTED]');
        assert.strictEqual(e.body.nuevaClave, '[REDACTED]');
        assert.ok(typeof e.duracionMs === 'number' && e.duracionMs >= 0);
        assert.ok(!Number.isNaN(Date.parse(e.timestamp)));
    });

    await t.test('registra errores en POST (con ORA-... desde res.locals.auditError) y en GET >= 400', async () => {
        const entries = [];
        const writer = { writeEntry: async (e) => { entries.push(e); } };

        const app = express();
        app.use(auditLogger.createAuditMiddleware({ writer, enabled: true }));
        app.post('/api/sp/generaResumenLiq', (req, res, next) => {
            const err = new Error('ORA-20001: Periodo cerrado');
            err.errorNum = 20001;
            next(err);
        });
        app.get('/api/view/inexistente', (req, res) => {
            res.status(404).json({ error: 'Vista no encontrada' });
        });
        app.use((err, req, res, _next) => {
            res.locals = res.locals || {};
            res.locals.auditError = err.message;
            res.status(500).json({ error: 'Internal server error' });
        });

        const resErr = await runExpressRequest(app, {
            method: 'POST',
            url: '/api/sp/generaResumenLiq',
            body: { IdLiq: 0, Periodo: '01/11/2026' }
        });
        assert.strictEqual(resErr.statusCode, 500);

        const resGetErr = await runExpressRequest(app, {
            method: 'GET',
            url: '/api/view/inexistente'
        });
        assert.strictEqual(resGetErr.statusCode, 404);

        await new Promise(r => setImmediate(r));

        assert.strictEqual(entries.length, 2);
        assert.strictEqual(entries[0].metodo, 'POST');
        assert.strictEqual(entries[0].status, 500);
        assert.ok(entries[0].error.includes('ORA-20001'));

        assert.strictEqual(entries[1].metodo, 'GET');
        assert.strictEqual(entries[1].status, 404);
        assert.strictEqual(entries[1].error, 'Vista no encontrada');
    });

    await t.test('un fallo de escritura del writer no rompe ni demora la respuesta al cliente', async () => {
        const brokenWriter = {
            writeEntry: async () => {
                throw new Error('ENOSPC: no space left on device');
            }
        };

        const app = express();
        app.use(auditLogger.createAuditMiddleware({ writer: brokenWriter, enabled: true }));
        app.post('/api/test', (req, res) => res.status(200).json({ ok: true }));

        const res = await runExpressRequest(app, {
            method: 'POST',
            url: '/api/test',
            body: { x: 1 }
        });
        assert.strictEqual(res.statusCode, 200);
        assert.deepStrictEqual(JSON.parse(res.body), { ok: true });
    });
});

test('auditLogger - persistencia JSONL diaria, retención y consulta filtrada', async (t) => {
    await t.test('escribe en audit-YYYY-MM-DD.jsonl, limpia archivos vencidos y filtra en queryAuditLogs', async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apiliq-audit-test-'));
        try {
            const fixedNow = new Date(2026, 10, 15, 10, 30, 0); // 2026-11-15
            const writer = auditLogger.createAuditWriter({
                logDir: tmpDir,
                retentionDays: 30,
                now: () => fixedNow
            });

            // Crear un archivo antiguo (> 30 días) que debe limpiarse
            const oldFile = path.join(tmpDir, 'audit-2026-09-01.jsonl');
            await fs.promises.writeFile(oldFile, JSON.stringify({ timestamp: '2026-09-01T10:00:00.000Z', metodo: 'POST', ruta: '/old', status: 200 }) + '\n');

            await writer.writeEntry({
                timestamp: '2026-11-15T10:00:00.000Z',
                metodo: 'POST',
                ruta: '/api/sp/generaResumenLiq',
                status: 200,
                usuario: 'maria',
                rol: 1
            });
            await writer.writeEntry({
                timestamp: '2026-11-15T10:05:00.000Z',
                metodo: 'POST',
                ruta: '/api/sp/cambioPeriodo',
                status: 500,
                usuario: 'carlos',
                rol: 1,
                error: 'ORA-00001'
            });

            // Dar tiempo a la limpieza asíncrona
            await new Promise(r => setTimeout(r, 30));

            const todayFile = path.join(tmpDir, 'audit-2026-11-15.jsonl');
            assert.ok(fs.existsSync(todayFile), 'Debe existir audit-2026-11-15.jsonl');
            assert.ok(!fs.existsSync(oldFile), 'El archivo más viejo que 30 días debe haber sido eliminado');

            // Consultar todo (ordenado del más reciente al más antiguo)
            const all = await auditLogger.queryAuditLogs({ limit: 10 }, { logDir: tmpDir });
            assert.strictEqual(all.total, 2);
            assert.strictEqual(all.items[0].usuario, 'carlos');
            assert.strictEqual(all.items[1].usuario, 'maria');

            // Filtrar por usuario y status
            const byUser = await auditLogger.queryAuditLogs({ usuario: 'mar', ruta: 'generaResumenLiq' }, { logDir: tmpDir });
            assert.strictEqual(byUser.total, 1);
            assert.strictEqual(byUser.items[0].ruta, '/api/sp/generaResumenLiq');

            const byStatus = await auditLogger.queryAuditLogs({ status: '500' }, { logDir: tmpDir });
            assert.strictEqual(byStatus.total, 1);
            assert.strictEqual(byStatus.items[0].error, 'ORA-00001');
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });
});
