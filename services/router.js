const express = require('express');
const morgan = require("morgan");
const helmet = require("helmet");
const cors = require("cors");
const fs = require("fs");
const path = require('path');

const files = require('../controllers/files.js');
const importController = require('../controllers/importController.js');
const rbacController = require('../controllers/rbacController.js');

const app = new express.Router();

const requestIdMiddleware = require('./requestId');
const compressionMiddleware = require('./compression');

app.use(requestIdMiddleware);
app.use(compressionMiddleware());

const control = require('../controllers/control');
const controlUser = require('../controllers/controlUsers');
const createInternalAccessMiddleware = require('./internalAccess');
const createCorsOptions = require('./corsConfig');
const adminAuth = require('./adminAuth');
const clientAuth = require('./clientAuth');
const { authLimiter, generalLimiter } = require('./rateLimiter');
const auditLogger = require('./auditLogger');

app.use(express.urlencoded({ extended: false, limit: '50mb' }));

const options = {
    limit: '50mb',
    reviver: (key, value) => {
        if (typeof value === 'string') {
            const isoDateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
            if (isoDateOnly) {
                return new Date(
                    parseInt(isoDateOnly[1], 10),
                    parseInt(isoDateOnly[2], 10) - 1,
                    parseInt(isoDateOnly[3], 10),
                    0, 0, 0
                );
            }
            if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
                const d = new Date(value);
                if (!isNaN(d.getTime())) {
                    if (
                        d.getUTCHours() === 0 &&
                        d.getUTCMinutes() === 0 &&
                        d.getUTCSeconds() === 0 &&
                        d.getHours() !== 0
                    ) {
                        return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0);
                    }
                    return d;
                }
            }
        }
        return value;
    }
};

app.use(express.json(options));

var accessLogStream = fs.createWriteStream(path.join(__dirname, 'access.log'), { flags: 'a' });

app.use(morgan('combined', { stream: accessLogStream }));
app.use(helmet());

app.use(createInternalAccessMiddleware());

app.use(cors(createCorsOptions()));
app.use(generalLimiter);
app.use(auditLogger.auditMiddleware);

app.get('/', (req, res) => {
    res.status(200).json({
        service: 'node-apiliq',
        status: 'online',
        api: '/api',
        documentation: '/api/docs',
        statusEndpoint: '/api/status'
    });
});

const openApiSpec = require('../docs/openapi.json');

app.route('/openapi.json').get(clientAuth.clientAuthMiddleware, (req, res) => res.json(openApiSpec));
app.route('/swagger.json').get(clientAuth.clientAuthMiddleware, (req, res) => res.json(openApiSpec));
app.route('/docs').get(clientAuth.clientAuthMiddleware, (req, res) => {
    res.removeHeader('Content-Security-Policy');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const rawKey = (req.query && (req.query.api_key || req.query.admin_key)) ? String(req.query.api_key || req.query.admin_key) : '';
    const safeKey = rawKey.replace(/[^a-zA-Z0-9_\-\.]/g, '');
    const specUrl = safeKey ? `./openapi.json?api_key=${encodeURIComponent(safeKey)}` : './openapi.json';
    res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Documentación API Sueldos — Swagger UI</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; padding: 0; background: #fafafa; }
    .topbar { display: none !important; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    window.onload = () => {
      const apiKey = '${safeKey}';
      window.ui = SwaggerUIBundle({
        url: '${specUrl}',
        dom_id: '#swagger-ui',
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis],
        requestInterceptor: (req) => {
          if (apiKey && !req.headers['X-API-Key']) {
            req.headers['X-API-Key'] = apiKey;
          }
          return req;
        }
      });
    };
  </script>
</body>
</html>`);
});

app.route('/status').get(adminAuth.statusHandler);
app.route('/health').get(adminAuth.statusHandler);
app.route('/admin/verify').post(authLimiter, adminAuth.verifyKeyHandler);
app.route('/auth/login').post(authLimiter, clientAuth.loginAuthMiddleware, controlUser.login);
app.route('/login').post(authLimiter, clientAuth.loginAuthMiddleware, controlUser.login);
app.route('/admin/health').get(adminAuth.adminHealthHandler);
app.route('/admin/pool-status').get(adminAuth.adminAuthMiddleware, adminAuth.adminPoolStatusHandler);
app.route('/admin/db-reconnect').post(authLimiter, adminAuth.adminAuthMiddleware, adminAuth.adminDbReconnectHandler);
app.route('/audit').get(adminAuth.adminAuthMiddleware, auditLogger.queryAuditHandler);

app.route('/view/list').get(clientAuth.clientAuthMiddleware, control.getViews);
app.route('/view/refresh').post(adminAuth.adminAuthMiddleware, control.refreshViews);
app.route('/catalog/refresh').post(adminAuth.adminAuthMiddleware, control.refreshViews);
app.route('/admin/init-view-mapper').post(adminAuth.adminAuthMiddleware, control.initViewMapper);
app.route('/view/init-table').post(adminAuth.adminAuthMiddleware, control.initViewMapper);
app.route('/view/save').post(adminAuth.adminAuthMiddleware, control.saveView);
app.route('/view/upsert').post(adminAuth.adminAuthMiddleware, control.saveView);
app.route('/view/seed-from-file').post(adminAuth.adminAuthMiddleware, control.seedViewsFromFile);
app.route('/view/import-json').post(adminAuth.adminAuthMiddleware, control.importViewsJson);
app.route('/sql/execute').post(adminAuth.adminAuthMiddleware, control.executeSql);

app.route('/sp/list').get(clientAuth.clientAuthMiddleware, control.getProc);
app.route('/sp/import-json').post(adminAuth.adminAuthMiddleware, control.importProceduresJson);
app.route('/sp/sync-oracle').post(adminAuth.adminAuthMiddleware, control.syncProceduresFromOracle);

app.route('/fn/list').get(clientAuth.clientAuthMiddleware, control.getFunc);
app.route('/fn/import-json').post(adminAuth.adminAuthMiddleware, control.importProceduresJson);

app.route('/en/list').get(clientAuth.clientAuthMiddleware, control.getEntities);

app.route('/repo/list').get(clientAuth.clientAuthMiddleware, control.getReps);

app.route('/sp/*').post(clientAuth.clientAuthMiddleware, control.execSP);

app.route('/fn/*').post(clientAuth.clientAuthMiddleware, control.execFN);

app.route('/view/*')
    .get(clientAuth.clientAuthMiddleware, control.getView)
    .delete(adminAuth.adminAuthMiddleware, control.deleteView);


app.route('/repo/*').get(clientAuth.clientAuthMiddleware, control.getRepo);

app.route('/fileUpload').post(clientAuth.clientAuthMiddleware, files.post);

app.route('/xlsx/*').get(clientAuth.clientAuthMiddleware, control.getxlsx);

app.route('/txt/*').get(clientAuth.clientAuthMiddleware, control.getTXT);

app.route('/txtfromsp/*').post(clientAuth.clientAuthMiddleware, control.getCursorFromSP);

app.route('/adduser').post(authLimiter, adminAuth.adminAuthMiddleware, controlUser.post);

app.route('/boleta').get(clientAuth.clientAuthMiddleware, control.getBoletaPDF2);

app.route('/generaNovIPSST').get(clientAuth.clientAuthMiddleware, files.getHojaId);

app.route('/import/tables').get(adminAuth.adminAuthMiddleware, importController.getTables);
app.route('/import/table-columns/:table').get(adminAuth.adminAuthMiddleware, importController.getTableColumns);
app.route('/import/preview').post(adminAuth.adminAuthMiddleware, importController.preview);
app.route('/import/execute').post(adminAuth.adminAuthMiddleware, importController.execute);
app.route('/import/direct').post(adminAuth.adminAuthMiddleware, importController.directImport);
app.route('/import/cadena').post(clientAuth.clientAuthMiddleware, importController.importCadena);

// RBAC & Permisos
app.route('/admin/rbac/data').get(adminAuth.adminAuthMiddleware, rbacController.getRbacData);
app.route('/admin/rbac/roles').post(adminAuth.adminAuthMiddleware, rbacController.createRole);
app.route('/admin/rbac/roles/:id')
    .put(adminAuth.adminAuthMiddleware, rbacController.updateRole)
    .delete(adminAuth.adminAuthMiddleware, rbacController.deleteRole);
app.route('/admin/rbac/menus').post(adminAuth.adminAuthMiddleware, rbacController.createMenu);
app.route('/admin/rbac/menus/:id')
    .put(adminAuth.adminAuthMiddleware, rbacController.updateMenu)
    .delete(adminAuth.adminAuthMiddleware, rbacController.deleteMenu);
app.route('/admin/rbac/permissions').post(adminAuth.adminAuthMiddleware, rbacController.savePermissions);
app.route('/admin/rbac/users/:id/role').put(adminAuth.adminAuthMiddleware, rbacController.updateUserRole);

app.route('/*')
    .get(control.get)
    .post(control.post)
    .put(control.put)
    .delete(control.del);

app.use((err, req, res, next) => {
    const statusCode = Number.isInteger(err.statusCode) ? err.statusCode :
        Number.isInteger(err.status) ? err.status : 500;
    const safeStatusCode = statusCode >= 400 && statusCode <= 599 ? statusCode : 500;

    console.error('API request failed', {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl,
        statusCode: safeStatusCode,
        code: err.code,
        message: err.message
    });

    if (res.headersSent) {
        return next(err);
    }

    // Guardar el error real (incluyendo ORA-...) en res.locals para el registro de auditoría interno
    res.locals = res.locals || {};
    const errCode = err.code || (err.errorNum ? `ORA-${String(err.errorNum).padStart(5, '0')}` : null);
    const rawErrMsg = err.message || 'Request failed';
    res.locals.auditError = (errCode && !rawErrMsg.includes(String(errCode)))
        ? `${errCode}: ${rawErrMsg}`
        : rawErrMsg;

    const isDevOrAdmin = process.env.NODE_ENV !== 'production' || Boolean(req.isAdmin);

    const message = (safeStatusCode >= 500 && !isDevOrAdmin) ?
        'Internal server error' :
        (err.message || 'Request failed');

    const responsePayload = {
        error: message,
        code: err.code || err.errorNum || undefined
    };

    if (isDevOrAdmin) {
        if (err.call || err.statement) {
            responsePayload.call = err.call || err.statement;
        }
        if (err.params || err.binds) {
            responsePayload.params = err.params || err.binds;
        }
    }
    if (err.sp) {
        responsePayload.sp = err.sp;
    }
    if (err.fn) {
        responsePayload.fn = err.fn;
    }

    res.status(safeStatusCode).json(responsePayload);
});

module.exports = app;