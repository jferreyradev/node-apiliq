const fs = require('fs');
const path = require('path');

function sanitizeConnectionString(raw) {
  if (raw === undefined || raw === null) return '';
  return String(raw).replace(/^https?:\/\//i, '').trim();
}

function validateConnectionString(raw) {
  const clean = sanitizeConnectionString(raw);
  if (!clean) {
    return { valid: false, error: 'connectionString es obligatorio' };
  }
  if (clean.length > 512) {
    return { valid: false, error: 'connectionString excede la longitud máxima permitida (512 caracteres)' };
  }
  if (/[\r\n\t\s]/.test(clean)) {
    return { valid: false, error: 'connectionString no debe contener espacios ni saltos de línea' };
  }
  return { valid: true, value: clean };
}

function sanitizeInstanceSlug(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
}

function resolveInstanceLabel() {
  if (process.env.INSTANCE_NAME) {
    return sanitizeInstanceSlug(process.env.INSTANCE_NAME);
  }
  if (process.env.pm_id !== undefined && process.env.name) {
    return sanitizeInstanceSlug(process.env.name);
  }
  const envFile = process.env.ENV_FILE || process.env.NODE_ENV_FILE;
  if (envFile) {
    const base = path.basename(envFile).replace(/^\.?env\.?/i, '');
    const slug = sanitizeInstanceSlug(base);
    if (slug) return slug;
  }
  return '';
}

function resolveOverrideFilePath(customPath) {
  if (customPath) {
    return path.resolve(customPath);
  }
  if (process.env.DB_OVERRIDE_FILE) {
    return path.resolve(process.env.DB_OVERRIDE_FILE);
  }
  const instance = resolveInstanceLabel();
  const fileName = instance ? `database.${instance}.local.json` : 'database.local.json';
  return path.resolve(__dirname, fileName);
}

function readConnectionStringOverride(customPath) {
  const filePath = resolveOverrideFilePath(customPath);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.connectionString === 'string') {
      const check = validateConnectionString(parsed.connectionString);
      if (check.valid) return check.value;
    }
  } catch (_) {
    // Si el archivo local está corrupto o ilegible, caer silenciosamente al .env
  }
  return null;
}

function writeConnectionStringOverride(connectionString, customPath) {
  const check = validateConnectionString(connectionString);
  if (!check.valid) {
    throw new Error(check.error);
  }
  const filePath = resolveOverrideFilePath(customPath);
  const payload = {
    connectionString: check.value,
    updatedAt: new Date().toISOString(),
    instance: resolveInstanceLabel() || 'default'
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
  return { filePath, ...payload };
}

function clearConnectionStringOverride(customPath) {
  const filePath = resolveOverrideFilePath(customPath);
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch (_) {
    // ignore
  }
  return false;
}

function getEnvConnectionString() {
  return sanitizeConnectionString(process.env.CONNECTIONSTRING || '');
}

function getEffectivePoolConfig(overrides = {}) {
  const overrideConn = overrides.ignoreOverrideFile ? null : readConnectionStringOverride(overrides.overrideFilePath);
  const effectiveConn = overrides.connectionString !== undefined
    ? sanitizeConnectionString(overrides.connectionString)
    : (overrideConn || getEnvConnectionString());

  return {
    user: overrides.user !== undefined ? overrides.user : process.env.USERDB,
    password: overrides.password !== undefined ? overrides.password : process.env.PASSWORD,
    connectionString: effectiveConn,
    poolMin: Number(process.env.DB_POOL_MIN || 0),
    poolMax: Number(process.env.DB_POOL_MAX || 10),
    poolIncrement: Number(process.env.DB_POOL_INCREMENT || 1),
    poolTimeout: Number(process.env.DB_POOL_TIMEOUT || 60),
    queueTimeout: Number(process.env.DB_QUEUE_TIMEOUT || 10000),
    poolPingInterval: Number(process.env.DB_POOL_PING_INTERVAL || 30),
    poolPingTimeout: Number(process.env.DB_POOL_PING_TIMEOUT || 5000)
  };
}

const initialPoolConfig = getEffectivePoolConfig();

module.exports = {
  dbPool: initialPoolConfig,
  jwtSecretKey: process.env.JWT_SECRET,
  sanitizeConnectionString,
  validateConnectionString,
  resolveInstanceLabel,
  resolveOverrideFilePath,
  readConnectionStringOverride,
  writeConnectionStringOverride,
  clearConnectionStringOverride,
  getEnvConnectionString,
  getEffectivePoolConfig
};
