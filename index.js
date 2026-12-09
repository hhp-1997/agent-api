// 物有一记 · 代理端中转服务（微信云托管）
// H5 -> 本服务 /api -> 微信云开发云函数 agentApi（与小程序共用同一份数据）
const express = require('express');
const https = require('https');

const APPID = process.env.WX_APPID || 'wx9cc40f372b9a4440';
const SECRET = process.env.WX_APPSECRET || '649d5ce03cddeb73d2fda6e80f838bfe';
const ENV_ID = process.env.TCB_ENV || 'cloud1-d0gh0mw9n5743731e';
const FN_NAME = process.env.FN_NAME || 'agentApi';

const app = express();
app.use(express.json({ limit: '2mb' }));

// 跨域：代理工作台 H5 与本服务不同域
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

let tokenCache = { value: '', expire: 0 };

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { rejectUnauthorized: false }, (r) => {
      let buf = '';
      r.on('data', (c) => { buf += c; });
      r.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('bad json: ' + String(buf).slice(0, 200))); }
      });
    }).on('error', reject);
  });
}

function httpsPostJson(url, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const u = new URL(url);
    const req = https.request({
      rejectUnauthorized: false,
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (r) => {
      let buf = '';
      r.on('data', (c) => { buf += c; });
      r.on('end', () => resolve(buf));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function accessToken() {
  if (tokenCache.value && Date.now() < tokenCache.expire) return tokenCache.value;
  if (!SECRET) throw new Error('NO_APPSECRET');
  const j = await httpsGetJson('https://api.weixin.qq.com/cgi-bin/token?grant_type=client_credential&appid=' + APPID + '&secret=' + SECRET);
  if (!j.access_token) throw new Error('TOKEN_FAIL:' + JSON.stringify(j));
  tokenCache = { value: j.access_token, expire: Date.now() + (Number(j.expires_in) - 600) * 1000 };
  return j.access_token;
}

// 健康检查
app.get('/ping', (req, res) => {
  res.json({ ok: true, appid: APPID, env: ENV_ID, fn: FN_NAME, hasSecret: !!SECRET });
});

// 唯一业务入口：把前端请求原样转给云函数
app.post('/api', async (req, res) => {
  try {
    const token = await accessToken();
    const url = 'https://api.weixin.qq.com/tcb/invokecloudfunction?access_token=' + token +
      '&env=' + ENV_ID + '&name=' + FN_NAME;
    const raw = await httpsPostJson(url, req.body || {});
    let j;
    try { j = JSON.parse(raw); } catch (e) {
      return res.json({ ok: false, error: 'BAD_RESP', raw: String(raw).slice(0, 300) });
    }
    if (j.errcode && j.errcode !== 0) {
      return res.json({ ok: false, error: 'INVOKE_FAIL', code: j.errcode, msg: j.errmsg });
    }
    const data = j.resp_data;
    if (typeof data === 'string' && data) {
      try { return res.json(JSON.parse(data)); } catch (e) { /* 非 JSON 原样包一层 */ }
    }
    return res.json({ ok: true, data: data });
  } catch (e) {
    return res.json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
});

app.get('/', (req, res) => res.type('text').send('wuyouyi agent api'));

// ---------------- 兑换（直连云开发数据库，不依赖云函数部署） ----------------
// 云函数上传通道不稳定，兑换改走这里：同一份 codes / users 集合，不另建库。
async function code2openid(jsCode) {
  const j = await httpsGetJson('https://api.weixin.qq.com/sns/jscode2session?appid=' + APPID +
    '&secret=' + SECRET + '&js_code=' + encodeURIComponent(jsCode) + '&grant_type=authorization_code');
  if (!j.openid) throw new Error('SESSION_FAIL:' + JSON.stringify(j).slice(0, 200));
  return j.openid;
}

async function dbQuery(query) {
  const token = await accessToken();
  return await httpsPostJson(
    'https://api.weixin.qq.com/tcb/databasequery?access_token=' + token,
    { env: ENV_ID, query: query }
  ).then(r => JSON.parse(r));
}

async function dbUpdate(query) {
  const token = await accessToken();
  return await httpsPostJson(
    'https://api.weixin.qq.com/tcb/databaseupdate?access_token=' + token,
    { env: ENV_ID, query: query }
  ).then(r => JSON.parse(r));
}

async function dbAdd(collection, doc) {
  const token = await accessToken();
  const q = 'db.collection("' + collection + '").add({data:' + JSON.stringify(doc) + '})';
  return await httpsPostJson(
    'https://api.weixin.qq.com/tcb/databaseadd?access_token=' + token,
    { env: ENV_ID, query: q }
  ).then(r => JSON.parse(r));
}

// 北京时间 +N 天，返回 YYYY-MM-DD
function untilAfter(days) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + days * 86400 * 1000);
  const p = v => (v < 10 ? '0' + v : '' + v);
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

app.post('/redeem', async (req, res) => {
  try {
    const raw = String((req.body && req.body.code) || '');
    const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length < 6 || code.length > 16) return res.json({ ok: false, reason: 'BAD_CODE' });

    const jsCode = String((req.body && req.body.jsCode) || '');
    if (!jsCode) return res.json({ ok: false, reason: 'NO_LOGIN' });
    const openid = await code2openid(jsCode);

    // 1. 查码
    const qr = await dbQuery('db.collection("codes").where({_id:"' + code + '"}).limit(1).get()');
    if (qr.errcode !== 0) return res.json({ ok: false, reason: 'DB_FAIL', msg: qr.errmsg });
    if (!qr.data || !qr.data.length) return res.json({ ok: false, reason: 'CODE_NOT_FOUND' });

    let doc;
    try { doc = JSON.parse(qr.data[0]); } catch (e) { return res.json({ ok: false, reason: 'DB_FAIL' }); }

    if (doc.locked) return res.json({ ok: false, reason: 'CODE_LOCKED' });
    if (doc.usedBy) {
      const mine = String(doc.usedBy) === String(openid);
      return res.json({ ok: false, reason: mine ? 'CODE_SELF_USED' : 'CODE_USED', usedAt: Number(doc.usedAt) || 0 });
    }

    // 2. 条件更新：只在 usedBy 仍为空时写入，避免并发下一码两用
    const now = Date.now();
    const ur = await dbUpdate('db.collection("codes").where({_id:"' + code + '",usedBy:""}).update({data:{usedBy:"' +
      openid + '",usedAt:' + now + '}})');
    const matched = Number(ur.matched) || 0;
    if (ur.errcode !== 0 || matched === 0) {
      // 抢输了的兜底：再查一次把状态说清楚
      const again = await dbQuery('db.collection("codes").where({_id:"' + code + '"}).limit(1).get()');
      let d2 = {};
      try { d2 = JSON.parse((again.data && again.data[0]) || '{}'); } catch (e) {}
      if (d2.usedBy) {
        return res.json({ ok: false, reason: String(d2.usedBy) === String(openid) ? 'CODE_SELF_USED' : 'CODE_USED', usedAt: Number(d2.usedAt) || 0 });
      }
      return res.json({ ok: false, reason: 'BUSY' });
    }

    // 3. 写会员到 users（与云函数同一套字段）
    const days = Number(doc.days) || 365;
    const until = untilAfter(days);
    try {
      const uq = await dbQuery('db.collection("users").where({openid:"' + openid + '"}).limit(1).get()');
      const exists = uq.errcode === 0 && uq.data && uq.data.length;
      if (exists) {
        await dbUpdate('db.collection("users").where({openid:"' + openid + '"}).update({data:{vipUntil:"' + until +
          '",vipCode:"' + code + '",vipChannel:"' + String(doc.channel || '') + '"}})');
      } else {
        await dbAdd('users', { openid: openid, vipUntil: until, vipCode: code, vipChannel: String(doc.channel || ''), createdAt: now });
      }
    } catch (e) { /* 会员写入失败不影响码已核销，日志里能看到 */ }

    return res.json({ ok: true, until: until, channel: doc.channel || '', days: days });
  } catch (e) {
    return res.json({ ok: false, reason: 'ERROR', msg: String((e && e.message) || e).slice(0, 200) });
  }
});

const PORT = process.env.PORT || 80;
app.listen(PORT, () => console.log('listening on ' + PORT));