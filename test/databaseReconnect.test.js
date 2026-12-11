const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dbConfig = require('../config/database');
const database = require('../services/database');

test('config/database - opciones de resiliencia del pool y resolución multi-instancia (PM2)', async (t) => {
    await t.test('incluye poolPingInterval y poolPingTimeout por defecto y respeta variables de entorno', () => {
        const origInterval = process.env.DB_POOL_PING_INTERVAL;
        const origTimeout = process.env.DB_POOL_PING_TIMEOUT;
        try {
            delete process.env.DB_POOL_PING_INTERVAL;
            delete process.env.DB_POOL_PING_TIMEOUT;
            const defCfg = dbConfig.getEffectivePoolConfig({ ignoreOverrideFile: true });
            assert.strictEqual(defCfg.poolPingInterval, 30);
            assert.strictEqual(defCfg.poolPingTimeout, 5000);

            process.env.DB_POOL_PING_INTERVAL = '15';
            process.env.DB_POOL_PING_TIMEOUT = '3000';
            const customCfg = dbConfig.getEffectivePoolConfig({ ignoreOverrideFile: true });
            assert.strictEqual(customCfg.poolPingInterval, 15);
            assert.strictEqual(customCfg.poolPingTimeout, 3000);
        } finally {
            if (origInterval !== undefined) process.env.DB_POOL_PING_INTERVAL = origInterval;
            else delete process.env.DB_POOL_PING_INTERVAL;
            if (origTimeout !== undefined) process.env.DB_POOL_PING_TIMEOUT = origTimeout;
            else delete process.env.DB_POOL_PING_TIMEOUT;
        }
    });

    await t.test('resolveOverrideFilePath aísla instancias PM2 automáticamente sin colisiones', () => {
        const saved = {
            DB_OVERRIDE_FILE: process.env.DB_OVERRIDE_FILE,
            INSTANCE_NAME: process.env.INSTANCE_NAME,
            pm_id: process.env.pm_id,
            name: process.env.name,
            ENV_FILE: process.env.ENV_FILE
        };

        try {
            delete process.env.DB_OVERRIDE_FILE;
            delete process.env.INSTANCE_NAME;
            delete process.env.pm_id;
            delete process.env.name;
            delete process.env.ENV_FILE;

            // Default fuera de PM2
            assert.strictEqual(path.basename(dbConfig.resolveOverrideFilePath()), 'database.local.json');

            // Auto-detección PM2
            process.env.pm_id = '0';
            process.env.name = 'api-muni1';
            assert.strictEqual(path.basename(dbConfig.resolveOverrideFilePath()), 'database.api-muni1.local.json');

            // INSTANCE_NAME tiene prioridad sobre PM2
            process.env.INSTANCE_NAME = 'concepcion';
            assert.strictEqual(path.basename(dbConfig.resolveOverrideFilePath()), 'database.concepcion.local.json');

            // DB_OVERRIDE_FILE tiene máxima prioridad
            process.env.DB_OVERRIDE_FILE = '/tmp/custom-muni.json';
            assert.strictEqual(dbConfig.resolveOverrideFilePath(), path.resolve('/tmp/custom-muni.json'));
        } finally {
            for (const [k, v] of Object.entries(saved)) {
                if (v !== undefined) process.env[k] = v;
                else delete process.env[k];
            }
        }
    });

    await t.test('writeConnectionStringOverride guarda solo connectionString (nunca credenciales)', async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apiliq-db-override-'));
        const filePath = path.join(tmpDir, 'database.muni1.local.json');
        try {
            dbConfig.writeConnectionStringOverride('10.20.30.40:1521/orcl', filePath);
            const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
            assert.strictEqual(raw.connectionString, '10.20.30.40:1521/orcl');
            assert.strictEqual(raw.user, undefined);
            assert.strictEqual(raw.password, undefined);

            const effective = dbConfig.getEffectivePoolConfig({ overrideFilePath: filePath });
            assert.strictEqual(effective.connectionString, '10.20.30.40:1521/orcl');

            dbConfig.clearConnectionStringOverride(filePath);
            assert.strictEqual(fs.existsSync(filePath), false);
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });
});

test('services/database - reconnectPool en caliente sin interrumpir producción', async (t) => {
    await t.test('si el nuevo host falla en pre-flight, NO cierra el pool actual ni escribe en disco', async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apiliq-reconnect-fail-'));
        const overrideFilePath = path.join(tmpDir, 'database.local.json');
        let poolClosed = false;
        let createPoolCalled = false;

        const mockDriver = {
            getConnection: async () => {
                const err = new Error('ORA-12541: TNS:no listener');
                err.errorNum = 12541;
                throw err;
            },
            getPool: () => ({
                close: async () => { poolClosed = true; }
            }),
            createPool: async () => { createPoolCalled = true; }
        };

        try {
            await assert.rejects(
                () => database.reconnectPool({
                    connectionString: '198.51.100.99:1521/orcl',
                    persist: true,
                    overrideFilePath,
                    driver: mockDriver
                }),
                err => err.statusCode === 502 && err.message.includes('ORA-12541')
            );

            assert.strictEqual(poolClosed, false, 'No debe cerrar el pool activo si falla el pre-flight');
            assert.strictEqual(createPoolCalled, false, 'No debe recrear el pool si falla el pre-flight');
            assert.strictEqual(fs.existsSync(overrideFilePath), false, 'No debe persistir una IP fallida');
        } finally {
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('reconecta en caliente tras SELECT 1 FROM DUAL, persiste override y permite resetToEnv', async () => {
        const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'apiliq-reconnect-ok-'));
        const overrideFilePath = path.join(tmpDir, 'database.local.json');
        const origEnvConn = process.env.CONNECTIONSTRING;
        const origActiveConn = database.getActiveConnectionString();
        const events = [];

        const mockDriver = {
            getConnection: async (cfg) => {
                events.push({ step: 'testConn', connectionString: cfg.connectionString });
                return {
                    execute: async (sql) => {
                        events.push({ step: 'testSql', sql });
                        return { rows: [{ '1': 1 }] };
                    },
                    close: async () => {
                        events.push({ step: 'testClose' });
                    }
                };
            },
            getPool: () => ({
                close: async (drain) => {
                    events.push({ step: 'oldPoolClose', drain });
                }
            }),
            createPool: async (cfg) => {
                events.push({ step: 'createPool', connectionString: cfg.connectionString, poolPingInterval: cfg.poolPingInterval });
                return { status: 6000 };
            }
        };

        try {
            process.env.CONNECTIONSTRING = '192.168.1.50:1521/orcl';

            // 1. Cambiar IP en caliente y persistir
            const res1 = await database.reconnectPool({
                connectionString: '203.0.113.25:1521/desa',
                persist: true,
                overrideFilePath,
                driver: mockDriver
            });

            assert.strictEqual(res1.status, 'ok');
            assert.strictEqual(res1.connectionString, '203.0.113.25:1521/desa');
            assert.strictEqual(res1.persisted, true);
            assert.strictEqual(database.getActiveConnectionString(), '203.0.113.25:1521/desa');
            assert.strictEqual(dbConfig.readConnectionStringOverride(overrideFilePath), '203.0.113.25:1521/desa');

            assert.deepStrictEqual(
                events.map(e => e.step),
                ['testConn', 'testSql', 'testClose', 'oldPoolClose', 'createPool']
            );
            assert.strictEqual(events[4].poolPingInterval, 30);

            // 2. Reset a .env -> elimina archivo local y vuelve a CONNECTIONSTRING de .env
            events.length = 0;
            const res2 = await database.reconnectPool({
                resetToEnv: true,
                overrideFilePath,
                driver: mockDriver
            });

            assert.strictEqual(res2.status, 'ok');
            assert.strictEqual(res2.resetToEnv, true);
            assert.strictEqual(res2.connectionString, '192.168.1.50:1521/orcl');
            assert.strictEqual(fs.existsSync(overrideFilePath), false);
        } finally {
            if (origEnvConn !== undefined) process.env.CONNECTIONSTRING = origEnvConn;
            else delete process.env.CONNECTIONSTRING;
            // Restaurar connectionString en memoria si existía antes del test
            if (origActiveConn && origActiveConn !== database.getActiveConnectionString()) {
                await database.reconnectPool({
                    connectionString: origActiveConn,
                    persist: false,
                    overrideFilePath,
                    driver: mockDriver
                }).catch(() => {});
            }
            await fs.promises.rm(tmpDir, { recursive: true, force: true });
        }
    });

    await t.test('rechaza connectionString inválido con 400 antes de tocar Oracle', async () => {
        await assert.rejects(
            () => database.reconnectPool({ connectionString: '192.168.1.1:1521/orcl ; DROP TABLE x' }),
            err => err.statusCode === 400
        );
    });
});
