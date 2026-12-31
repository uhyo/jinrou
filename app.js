const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');

const cpx = require('cpx');
const ss = require('socketstream');

// 未捕捉例外/未処理 Promise でプロセスを落とさない（DoS 緩和）。
// 状態不整合の可能性はあるため、必ずログに残す。
// ただし起動完了前のエラー（DB に接続できない等）では終了し、
// Docker の restart policy などのプロセス管理側に再起動を任せる。
let started = false;
process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err && (err.stack || err));
  if (!started) process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('unhandledRejection', reason && (reason.stack || reason));
  if (!started) process.exit(1);
});

ss.client.define('main', {
  view: 'app.jade',
  css: ['libs', 'app.styl'],
  code: ['app', 'libs', 'pages', 'shared'],
  tmpl: '*',
});

ss.http.router.on('/', function(req, res) {
  res.serveClient('main');
});

ss.client.formatters.add(require('ss-latest-coffee'));

// Load config file.
// pull時にはコンフィグファイルないので・・・
try {
  global.Config = require('./config/app.coffee');
} catch (e) {
  console.error('Failed to load config file.');
  console.error(
    'Copy config.default/app.coffee to config/app.coffee, edit app.coffee, and retry.',
  );
  console.error(e.trace || e);
  process.exit(1);
}

/**
 * Load manifest file from builclient-side assets.
 */
let manifestMain;
let legacyManifestMain;
let manifestFeatureCheck;
try {
  const manifest = require('./client/static/front-assets/manifest.json');
  manifestMain = manifest['main.js'];
  manifestFeatureCheck = manifest['feature-check.js'];

  if (Config.front.legacyBuilds) {
    const legacyManifest = require('./client/static/front-assets/legacy/manifest.json');
    legacyManifestMain = legacyManifest['main.js'];
  }
} catch (e) {
  // Failed to load the manifest file.
  console.error(`Error: failed to load the manifest file.
It is not likely that front-end assets are not built.
See build instructions in README for details.`);
  throw e;
}
// Validate manifestMain.
if ('string' !== typeof manifestMain) {
  throw new Error('Manifest data is somehow invalid');
}
const libi18n = require('./server/libs/i18n.coffee');
const i18n = libi18n.getWithDefaultNS('view');
/**
 * Config object for jade formatter.
 */
const jadeConfig = {
  locals: {
    Config,
    bundle: manifestMain,
    legacyBundle: legacyManifestMain,
    featureCheckJs: manifestFeatureCheck,
    notSupportedPage: Config.front.notSupportedPage,
    legacyBuilds: Config.front.legacyBuilds,
    i18n,
  },
};

ss.client.formatters.add(require('ss-jade'), jadeConfig);
ss.client.formatters.add(require('ss-stylus'));

ss.client.templateEngine.use(require('ss-clientjade'));

ss.client.set({ liveReload: false });
ss.session.store.use('redis', { host: Config.redis.host });
ss.publish.transport.use('redis', { host: Config.redis.host });

/**
 * Whether this run is in production mode.
 */
const isProduction = ss.env === 'production';

if (isProduction) {
  ss.client.packAssets();
} else {
  // development
  ss.http.set({
    static: {
      cacheControlHeader: 'no-cache',
    },
  });
}
//---- Middleware
const middleware = require('./server/middleware.coffee');
ss.http.middleware.prepend(middleware.securityheaders);
ss.http.middleware.prepend(middleware.jsonapi);
ss.http.middleware.prepend(middleware.manualxhr);
ss.http.middleware.prepend(middleware.images);
ss.http.middleware.prepend(middleware.twitterbot);

//リッスン先設定
ss.ws.transport.use('engineio', {
  client: Config.ws.connect,
});

//---- init HTTP server
let server;
if (Config.http.secure != null) {
  server = https.createServer(Config.http.secure, ss.http.middleware);
} else {
  server = http.createServer(ss.http.middleware);
}

// X-Forwarded-For の先頭はクライアントが自由に詐称できる。
// 信頼できるリバースプロキシ（Config.http.trustedProxies）から接続された場合のみ、
// 末尾から信頼済みプロキシを除いた最初のアドレスを実クライアント IP として使う。
// IPv4-mapped IPv6 (::ffff:a.b.c.d) は IPv4 として扱う
const normalizeAddress = (addr) => {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(addr);
  return m ? m[1] : addr;
};
const ipv4ToInt = (addr) =>
  addr.split('.').reduce((acc, oct) => acc * 256 + Number(oct), 0);
// "a.b.c.d", "a.b.c.d/n" または IPv6 アドレス（完全一致）を判定関数にする
const parseTrustedProxy = (entry) => {
  const [rawAddr, bits] = String(entry).split('/');
  const addr = normalizeAddress(rawAddr);
  if (net.isIPv4(addr)) {
    const prefix = bits == null ? 32 : Number(bits);
    if (!(Number.isInteger(prefix) && prefix >= 0 && prefix <= 32)) {
      throw new Error(`Invalid entry in Config.http.trustedProxies: ${entry}`);
    }
    const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
    const base = (ipv4ToInt(addr) & mask) >>> 0;
    return (ip) => net.isIPv4(ip) && ((ipv4ToInt(ip) & mask) >>> 0) === base;
  }
  if (net.isIPv6(addr) && bits == null) {
    const lower = addr.toLowerCase();
    return (ip) => ip.toLowerCase() === lower;
  }
  throw new Error(`Invalid entry in Config.http.trustedProxies: ${entry}`);
};
const trustedProxyMatchers = (
  Config.http.trustedProxies || ['127.0.0.1', '::1']
).map(parseTrustedProxy);
const isTrustedProxy = (addr) => {
  if (!addr) return false;
  const ip = normalizeAddress(addr);
  return trustedProxyMatchers.some((match) => match(ip));
};
const sanitizeForwardedFor = (req) => {
  const xff = req.headers['x-forwarded-for'];
  if (!xff) return;
  const peer = req.socket && req.socket.remoteAddress;
  const parts = String(xff)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!isTrustedProxy(peer) || parts.length === 0) {
    // 直接接続、または不正な値。ソケットの実アドレスを使わせる。
    delete req.headers['x-forwarded-for'];
    return;
  }
  // 末尾から信頼済みプロキシを飛ばし、最初に現れたアドレスを実クライアント IP とする
  let i = parts.length - 1;
  while (i > 0 && isTrustedProxy(parts[i])) i--;
  req.headers['x-forwarded-for'] = parts[i];
};

//---- prepare client-side assets
{
  // options for cpx.
  const copySource = path.join(__dirname, 'front/dist/**/*');
  const copyDest = path.join(__dirname, 'client/static/front-assets/');
  const copyOptions = {
    preserve: true,
    update: true,
  };
  /*
    if (isProduction){
        // Copy once and run.
        cpx.copy(
            copySource,
            copyDest,
            copyOptions,
            (err)=>{
                if (err != null){
                    console.error(err);
                    process.exit(1);
                    return;
                }
                runService(server);
            },
        );
    } else {
        // Watch changes to copySource.
        cpx.watch(
            copySource,
            copyDest,
            copyOptions,
        )
        .on('watch-ready', ()=>{
            // Initial copy is done.
            runService(server);
        })
        .on('watch-error', (err)=>{
            if (err != null){
                console.error(err);
            }
        });
    }
   */
  runService(server);
}
/**
 * Function to start the service.
 */
function runService(server) {
  // Init connection to DB
  const db = require('./server/db.coffee');
  db.dbinit(() => {
    // Start application
    server.listen(Config.http.port);
    ss.start(server);
    // engine.io は attach 時に既存の request リスナーを奪ってしまうため、
    // attach 後に prepend して、engine.io のパスでも XFF を先に正規化する。
    server.prependListener('request', sanitizeForwardedFor);
    server.prependListener('upgrade', sanitizeForwardedFor);
    // ss.start が成功し、ポートも確保できた時点で起動完了とする。
    server.once('listening', () => {
      started = true;
    });
  });
}
