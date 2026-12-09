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

const PORT = process.env.PORT || 80;
app.listen(PORT, () => console.log('listening on ' + PORT));