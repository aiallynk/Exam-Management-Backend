const required = ['NODE_ENV', 'MONGODB_URI', 'JWT_SECRET', 'JWT_REFRESH_SECRET', 'CORS_ORIGIN', 'APP_BASE_URL'];
const missing = required.filter((name) => !String(process.env[name] || '').trim());
const invalid = [];

if (process.env.NODE_ENV && process.env.NODE_ENV !== 'production') invalid.push('NODE_ENV');

for (const name of ['MONGODB_URI']) {
  const value = String(process.env[name] || '');
  if (value && !/^mongodb(\+srv)?:\/\//.test(value)) invalid.push(name);
}

for (const name of ['CORS_ORIGIN', 'APP_BASE_URL']) {
  const value = String(process.env[name] || '');
  if (!value) continue;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) invalid.push(name);
  } catch {
    invalid.push(name);
  }
}

const placeholders = new Set(['change-me', 'change-me-too', 'secret']);
for (const name of ['JWT_SECRET', 'JWT_REFRESH_SECRET']) {
  const value = String(process.env[name] || '');
  if (value && (placeholders.has(value) || value.length < 32)) invalid.push(name);
}

if (missing.length || invalid.length) {
  for (const name of [...new Set(missing)]) console.error(`MISSING: ${name}`);
  for (const name of [...new Set(invalid)]) console.error(`INVALID FORMAT: ${name}`);
  process.exit(1);
}

for (const name of required) console.log(`CONFIGURED: ${name}`);
console.log('Optional AI, Redis, email, and object-storage providers are not required by this startup-only check.');
