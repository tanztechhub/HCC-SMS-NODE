const mongoose = require('mongoose');

let hccSmsConnection = null;
let hccSmsConnectionPromise = null;

const connectHccSmsDB = async () => {
  if (hccSmsConnection?.readyState === 1) {
    return hccSmsConnection;
  }

  if (hccSmsConnectionPromise) {
    return hccSmsConnectionPromise;
  }

  const mongoUri = process.env.HCC_SMS_MONGODB_URI;
  const configuredDbName = process.env.HCC_SMS_DB_NAME || 'hcc';
  const dbName = configuredDbName.toLowerCase();

  if (configuredDbName !== dbName) {
    console.warn(`HCC SMS DB name normalized from "${configuredDbName}" to "${dbName}" to avoid MongoDB case-conflict.`);
  }

  if (!mongoUri) {
    throw new Error('Missing MongoDB URI for HCC SMS. Set HCC_SMS_MONGODB_URI in server/.env.');
  }

  hccSmsConnectionPromise = mongoose
    .createConnection(mongoUri, {
      dbName,
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 10000
    })
    .asPromise()
    .then((conn) => {
      hccSmsConnection = conn;
      hccSmsConnectionPromise = null;
      console.log('📲 [HCC SMS] MongoDB connected');
      return conn;
    })
    .catch((err) => {
      hccSmsConnectionPromise = null;
      throw err;
    });

  return hccSmsConnectionPromise;
};

const getHccSmsDB = () => {
  if (!hccSmsConnection || hccSmsConnection.readyState !== 1) {
    throw new Error('[HCC SMS] Database not connected yet. Ensure connectHccSmsDB() was called at startup.');
  }
  return hccSmsConnection;
};

// The alumni registry runs in "demo" mode (fictional alumni in a separate
// database) until HCC_SMS_REGISTRY_MODE=live switches it to the school database.
const getRegistryMode = () => (process.env.HCC_SMS_REGISTRY_MODE || 'demo').toLowerCase() === 'live' ? 'live' : 'demo';

const getRegistryDB = () => {
  // Read through module.exports so the offline check script can swap the connection.
  const connection = module.exports.getHccSmsDB();
  if (getRegistryMode() === 'live') return connection;
  const dbName = (process.env.HCC_SMS_REGISTRY_DEMO_DB_NAME || `${process.env.HCC_SMS_DB_NAME || 'hcc'}_registry_demo`).toLowerCase();
  return connection.useDb(dbName, { useCache: true });
};

module.exports = { connectHccSmsDB, getHccSmsDB, getRegistryDB, getRegistryMode };
