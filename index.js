// ============================================
// Интбук — сервер. Чистый Node.js, без пакетов.
// Запуск: node index.js  (порт 8080)
// ============================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const DB_FILE = path.join(__dirname, 'db.json');
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const DAY = 24 * 60 * 60 * 1000;

// Лимиты загрузки файлов (бинарно, без base64)
const MAX_UPLOAD = { image: 12 * 1024 * 1024, video: 310 * 1024 * 1024, audio: 3 * 1024 * 1024 };
// Лимит JSON-тела (медиа больше не идёт в JSON)
const MAX_JSON = 4 * 1024 * 1024;
// Для совместимости со старыми записями базы (data:URL в старых постах)
const MAX_VIDEO_B64 = Math.floor(300 * 1024 * 1024 * 1.4);

try { fs.mkdirSync(UPLOAD_DIR); } catch (e) {}

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav'
};
const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  bin: 'application/octet-stream'
};

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const uid = () => crypto.randomBytes(8).toString('hex');

const START_USERS = [
  { name: 'Тимофей', login: 'Tim',   password: 'Px+j812ba1', admin: true,  verified: true  },
  { name: 'Юлия',    login: 'yulia', password: '2014',       admin: false, verified: false },
  { name: 'Антон',   login: 'tosha', password: 'Kilka',      admin: false, verified: false },
];

let db = { users: [], posts: [], stories: [], messages: [], groups: [], tokens: {} };

function loadDb() {
  try {
    const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = { users: [], posts: [], stories: [], messages: [], groups: [], tokens: {}, ...data };
  } catch (e) { /* файла нет — создадим при первом сохранении */ }
}

function saveDb() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
  catch (e) { console.error('Не удалось сохранить базу:', e.message); }
}

function ensureStartUsers() {
  for (const s of START_USERS) {
    let u = db.users.find(x => x.login.toLowerCase() === s.login.toLowerCase());
    if (!u) {
      u = { id: uid(), name: s.name, login: s.login, passHash: sha(s.password),
            admin: s.admin, verified: s.verified, banned: false, bio: '', avatar: '', createdAt: Date.now() };
      db.users.push(u);
    } else {
      u.passHash = sha(s.password);
      delete u.pass;
      if (s.admin) u.admin = true;
      if (s.verified) u.verified = true;
      if (typeof u.avatar !== 'string') u.avatar = '';
    }
  }
  for (const g of db.groups) {
    if (!Array.isArray(g.admins)) g.admins = [];
    if (!Array.isArray(g.members)) g.members = [];
  }
  if (db.posts.length === 0) {
    const now = Date.now();
    db.posts.push({
      id: uid(), author: 'Tim', groupId: '',
      text: 'Добро пожаловать в Интбук! Здесь можно писать посты, выкладывать истории, фото и видео, создавать группы и каналы.',
      time: now, likes: ['yulia'], photo: '', video: '',
      comments: [{ id: uid(), author: 'yulia', text: 'Отличная соцсеть!', time: now }]
    });
  }
  saveDb();
}

function revokeTokensOf(login) {
  for (const t of Object.keys(db.tokens)) {
    if (db.tokens[t] === login) delete db.tokens[t];
  }
}

function activeStories() { return db.stories.filter(s => Date.now() - s.time < DAY); }
function pub(u) { return { name: u.name, login: u.login, verified: !!u.verified, admin: !!u.admin, bio: u.bio || '', avatar: u.avatar || '' }; }
function findUser(login) {
  const l = String(login).toLowerCase();
  return db.users.find(u => u.login.toLowerCase() === l) || null;
}
function findGroup(id) { return db.groups.find(g => g.id === id) || null; }
function isSuperAdmin(user) { return user && user.login === 'Tim'; }

// Проверка ссылки на медиа: новая (/media/...) или старая (data:URL из старой базы)
function okMediaRef(s, type) {
  if (typeof s !== 'string' || !s) return false;
  if (s.startsWith('/media/')) return true;
  if (type === 'image') return s.startsWith('data:image/') && s.length <= 900000;
  if (type === 'video') return s.startsWith('data:video/') && s.length <= MAX_VIDEO_B64;
  return false;
}

function postView(post, me) {
  const author = findUser(post.author) || { name: post.author, login: post.author, verified: false, avatar: '' };
  const g = post.groupId ? findGroup(post.groupId) : null;
  const isOwner = !!(g && g.owner === me.login);
  const isGroupAdmin = !!(g && g.admins && g.admins.includes(me.login));
  return {
    id: post.id, text: post.text, photo: post.photo || '', video: post.video || '', time: post.time,
    groupId: post.groupId || '',
    likes: post.likes.length,
    likedByMe: post.likes.includes(me.login),
    canDelete: post.author === me.login || me.admin || isOwner || isGroupAdmin,
    comments: post.comments.map((c, i) => {
      const a = findUser(c.author) || { name: c.author, login: c.author, verified: false, avatar: '' };
      return { id: c.id || ('c' + i), author: pub(a), text: c.text, time: c.time,
               canDelete: c.author === me.login || me.admin || isOwner || isGroupAdmin };
    }),
    author: pub(author)
  };
}
function storiesView(me) {
  return activeStories().map(s => {
    const author = findUser(s.author) || { name: s.author, login: s.author, verified: false, avatar: '' };
    return { id: s.id, photo: s.photo || '', text: s.text || '', gradient: s.gradient || '1',
             time: s.time, canDelete: s.author === me.login || me.admin, author: pub(author) };
  });
}
function groupView(g, me) {
  const isGroupAdmin = me ? (g.admins || []).includes(me.login) : false;
  return { id: g.id, type: g.type || 'group', name: g.name, description: g.description || '',
           owner: g.owner, admins: g.admins || [], avatar: g.avatar || '', verified: !!g.verified, blocked: !!g.blocked,
           members: g.members.length, joined: me ? g.members.includes(me.login) : false,
           isGroupAdmin,
           canManage: me ? (g.owner === me.login || me.admin) : false,
           canPost: me ? ((g.type === 'channel')
             ? (g.owner === me.login || me.admin || isGroupAdmin)
             : g.members.includes(me.login)) : false,
           time: g.createdAt };
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > MAX_JSON) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function authUser(req) {
  const t = req.headers['x-token'] || '';
  const login = db.tokens[t];
  if (!login) return null;
  return db.users.find(u => u.login === login) || null;
}
function issueToken(user) {
  const token = crypto.randomBytes(24).toString('hex');
  db.tokens[token] = user.login;
  return token;
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;

    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
        if (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('index.html не найден рядом с index.js');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      });
      return;
    }

    // ---- раздача загруженных файлов (с поддержкой перемотки видео) ----
    if (req.method === 'GET' && p.startsWith('/media/')) {
      const fname = p.slice('/media/'.length);
      if (!/^[a-z0-9]+\.(jpg|jpeg|png|webp|gif|mp4|webm|mov|mkv|ogg|mp3|m4a|aac|wav|bin)$/.test(fname)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Файл не найден');
        return;
      }
      const fp = path.join(UPLOAD_DIR, fname);
      let stat;
      try { stat = fs.statSync(fp); }
      catch (e) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Файл не найден');
        return;
      }
      const mime = MIME_BY_EXT[fname.split('.').pop()] || 'application/octet-stream';
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      const range = req.headers['range'];
      if (range) {
        const mm = /bytes=(\d*)-(\d*)/.exec(range);
        let start = mm && mm[1] ? parseInt(mm[1], 10) : 0;
        let end = mm && mm[2] ? parseInt(mm[2], 10) : stat.size - 1;
        if (isNaN(start) || start > end || start >= stat.size) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + stat.size });
          res.end();
          return;
        }
        end = Math.min(end, stat.size - 1);
        res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + stat.size,
                             'Content-Length': end - start + 1, 'Content-Type': mime });
        fs.createReadStream(fp, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { 'Content-Length': stat.size, 'Content-Type': mime });
        fs.createReadStream(fp).pipe(res);
      }
      return;
    }

    // ---- загрузка файлов: бинарное тело, потоковая запись на диск ----
    if (req.method === 'POST' && p === '/api/upload') {
      const me = authUser(req);
      if (!me) return send(res, 401, { error: 'Войдите в аккаунт' });
      if (me.banned && !isSuperAdmin(me)) {
        revokeTokensOf(me.login);
        saveDb();
        return send(res, 403, { banned: true, error: 'Аккаунт заблокирован администратором' });
      }
      const kindRaw = String(req.headers['x-file-kind'] || 'image');
      const kind = kindRaw === 'video' ? 'video' : kindRaw === 'audio' ? 'audio' : 'image';
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ext = EXT_BY_MIME[mime] || (kind === 'video' ? 'mp4' : kind === 'audio' ? 'webm' : 'jpg');
      const limit = MAX_UPLOAD[kind];
      const fname = uid() + '.' + ext;
      const tmp = path.join(UPLOAD_DIR, fname + '.part');
      const finalPath = path.join(UPLOAD_DIR, fname);
      const ws = fs.createWriteStream(tmp);
      let size = 0, aborted = false;
      req.on('data', c => {
        size += c.length;
        if (size > limit && !aborted) {
          aborted = true;
          req.unpipe(ws);
          req.destroy();
          ws.destroy();
          try { fs.unlinkSync(tmp); } catch (e) {}
          try { send(res, 400, { error: kind === 'video' ? 'Видео слишком большое (до 300 МБ)' : 'Файл слишком большой' }); } catch (e) {}
        }
      });
      req.on('error', () => { if (!aborted) { ws.destroy(); try { fs.unlinkSync(tmp); } catch (e) {} } });
      ws.on('error', () => { try { fs.unlinkSync(tmp); } catch (e) {} });
      ws.on('finish', () => {
        if (aborted) return;
        try { fs.renameSync(tmp, finalPath); send(res, 200, { url: '/media/' + fname }); }
        catch (e) { send(res, 500, { error: 'Не удалось сохранить файл' }); }
      });
      req.pipe(ws);
      return;
    }

    if (!p.startsWith('/api/')) { send(res, 404, { error: 'Не найдено' }); return; }

    const body = await readBody(req);
    const me = authUser(req);

    if (me && me.banned && !isSuperAdmin(me)) {
      revokeTokensOf(me.login);
      saveDb();
      return send(res, 403, { banned: true, error: 'Аккаунт заблокирован администратором' });
    }

    if (req.method === 'POST' && p === '/api/register') {
      const name = String(body.name || '').trim().slice(0, 40);
      const login = String(body.login || '').trim();
      const password = String(body.password || '');
      if (!name) return send(res, 400, { error: 'Введите имя' });
      if (!/^[A-Za-z0-9_]{3,20}$/.test(login)) return send(res, 400, { error: 'Логин: 3–20 символов, латиница, цифры и _' });
      if (password.length < 4) return send(res, 400, { error: 'Пароль минимум 4 символа' });
      if (findUser(login)) return send(res, 400, { error: 'Этот логин уже занят' });
      const user = { id: uid(), name, login, passHash: sha(password),
                     admin: false, verified: false, banned: false, bio: '', avatar: '', createdAt: Date.now() };
      db.users.push(user);
      const token = issueToken(user);
      saveDb();
      return send(res, 200, { token, user: pub(user) });
    }

    if (req.method === 'POST' && p === '/api/login') {
      const login = String(body.login || '').trim();
      const password = String(body.password || '');
      const user = findUser(login);
      if (!user) return send(res, 401, { error: 'Неверный логин или пароль' });
      if (user.banned && !isSuperAdmin(user))
        return send(res, 403, { banned: true, error: 'Аккаунт заблокирован администратором' });
      if (typeof user.pass === 'string' && user.pass) {
        if (user.pass === password) { user.passHash = sha(password); delete user.pass; }
        else return send(res, 401, { error: 'Неверный логин или пароль' });
      } else if (user.passHash !== sha(password)) {
        return send(res, 401, { error: 'Неверный логин или пароль' });
      }
      const token = issueToken(user);
      saveDb();
      return send(res, 200, { token, user: pub(user) });
    }

    if (!me) return send(res, 401, { error: 'Войдите в аккаунт' });

    if (req.method === 'GET' && p === '/api/me') return send(res, 200, { user: pub(me) });

    if (req.method === 'POST' && p === '/api/avatar') {
      const av = String(body.avatar || '');
      if (av && (!av.startsWith('data:image/') || av.length > 300000))
        return send(res, 400, { error: 'Слишком большое изображение (до ~200 КБ)' });
      me.avatar = av;
      saveDb();
      return send(res, 200, { user: pub(me) });
    }

    if (req.method === 'GET' && p === '/api/feed') {
      const posts = db.posts.filter(x => !x.groupId).sort((a, b) => b.time - a.time).map(x => postView(x, me));
      return send(res, 200, { posts, stories: storiesView(me) });
    }

    if (req.method === 'GET' && p === '/api/groups') {
      const type = u.searchParams.get('type');
      const list = db.groups
        .filter(g => (!g.blocked || me.admin) && (!type || (g.type || 'group') === type))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(g => groupView(g, me));
      return send(res, 200, { groups: list });
    }

    if (req.method === 'POST' && p === '/api/groups') {
      const name = String(body.name || '').trim().slice(0, 40);
      const description = String(body.description || '').trim().slice(0, 300);
      const type = body.type === 'channel' ? 'channel' : 'group';
      if (name.length < 2) return send(res, 400, { error: 'Название минимум 2 символа' });
      const g = { id: uid(), type, name, description, owner: me.login, admins: [], avatar: '',
                  verified: false, blocked: false, members: [me.login], createdAt: Date.now() };
      db.groups.push(g);
      saveDb();
      return send(res, 200, { group: groupView(g, me) });
    }

    let m;
    if (req.method === 'GET' && (m = p.match(/^\/api\/group\/([a-z0-9]+)$/))) {
      const g = findGroup(m[1]);
      if (!g) return send(res, 404, { error: 'Не найдено' });
      const posts = db.posts.filter(x => x.groupId === g.id)
        .sort((a, b) => b.time - a.time).map(x => postView(x, me));
      const owner = findUser(g.owner);
      const memberInfos = g.members.map(l => {
        const mu = findUser(l);
        return mu ? { ...pub(mu), isGroupAdmin: (g.admins || []).includes(l) } :
          { name: l, login: l, verified: false, avatar: '', isGroupAdmin: (g.admins || []).includes(l) };
      });
      return send(res, 200, { group: groupView(g, me),
        ownerInfo: owner ? pub(owner) : { name: g.owner, login: g.owner, verified: false, avatar: '' },
        memberInfos, posts });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/group\/([a-z0-9]+)\/join$/))) {
      const g = findGroup(m[1]);
      if (!g) return send(res, 404, { error: 'Не найдено' });
      if (g.blocked) return send(res, 403, { error: (g.type === 'channel' ? 'Канал' : 'Группа') + ' заблокирован(а)' });
      const i = g.members.indexOf(me.login);
      if (i === -1) g.members.push(me.login); else g.members.splice(i, 1);
      saveDb();
      return send(res, 200, { joined: i === -1, members: g.members.length });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/group\/([a-z0-9]+)\/avatar$/))) {
      const g = findGroup(m[1]);
      if (!g) return send(res, 404, { error: 'Не найдено' });
      if (g.owner !== me.login && !me.admin) return send(res, 403, { error: 'Только владелец может менять аватар' });
      const av = String(body.avatar || '');
      if (av && (!av.startsWith('data:image/') || av.length > 300000))
        return send(res, 400, { error: 'Слишком большое изображение (до ~200 КБ)' });
      g.avatar = av;
      saveDb();
      return send(res, 200, { group: groupView(g, me) });
    }

    // ---- назначить или снять админа группы/канала ----
    if (req.method === 'POST' && (m = p.match(/^\/api\/group\/([a-z0-9]+)\/promote$/))) {
      const g = findGroup(m[1]);
      if (!g) return send(res, 404, { error: 'Не найдено' });
      if (g.owner !== me.login && !me.admin) return send(res, 403, { error: 'Только владелец может назначать админов' });
      if (!Array.isArray(g.admins)) g.admins = [];
      const target = findUser(String(body.login || '').trim());
      if (!target) return send(res, 404, { error: 'Пользователь не найден' });
      if (target.login === g.owner) return send(res, 400, { error: 'Владелец уже главнее админа' });
      if (!g.members.includes(target.login)) return send(res, 400, { error: 'Пользователь не участник этой общности' });
      const idx = g.admins.indexOf(target.login);
      if (idx === -1) g.admins.push(target.login); else g.admins.splice(idx, 1);
      saveDb();
      return send(res, 200, { isAdmin: idx === -1, group: groupView(g, me) });
    }

    // ---- переименование группы/канала ----
    if (req.method === 'POST' && (m = p.match(/^\/api\/group\/([a-z0-9]+)\/rename$/))) {
      const g = findGroup(m[1]);
      if (!g) return send(res, 404, { error: 'Не найдено' });
      if (g.owner !== me.login && !me.admin) return send(res, 403, { error: 'Только владелец может переименовывать' });
      if (g.blocked) return send(res, 403, { error: 'Заблокирован(а) — сначала разблокируйте' });
      const name = String(body.name || '').trim().slice(0, 40);
      const description = String(body.description !== undefined ? body.description : g.description).trim().slice(0, 300);
      if (name.length < 2) return send(res, 400, { error: 'Название минимум 2 символа' });
      g.name = name;
      g.description = description;
      saveDb();
      return send(res, 200, { group: groupView(g, me) });
    }

    if (req.method === 'POST' && p === '/api/posts') {
      const text = String(body.text || '').trim().slice(0, 1000);
      const photo = String(body.photo || '');
      const video = String(body.video || '');
      if (!text && !photo && !video) return send(res, 400, { error: 'Пост не может быть пустым' });
      if (photo && !okMediaRef(photo, 'image')) return send(res, 400, { error: 'Некорректное фото' });
      if (video && !okMediaRef(video, 'video')) return send(res, 400, { error: 'Видео слишком большое (до 300 МБ)' });
      let groupId = '';
      if (body.groupId) {
        const g = findGroup(String(body.groupId));
        if (!g) return send(res, 404, { error: 'Не найдено' });
        if (g.blocked) return send(res, 403, { error: (g.type === 'channel' ? 'Канал' : 'Группа') + ' заблокирован(а)' });
        if (g.type === 'channel') {
          if (g.owner !== me.login && !me.admin && !(g.admins || []).includes(me.login))
            return send(res, 403, { error: 'В канале публикуют владелец и админы' });
        } else if (!g.members.includes(me.login)) {
          return send(res, 403, { error: 'Писать могут только участники группы' });
        }
        groupId = g.id;
      }
      const post = { id: uid(), author: me.login, text, photo, video, groupId, time: Date.now(), likes: [], comments: [] };
      db.posts.push(post);
      saveDb();
      return send(res, 200, { post: postView(post, me) });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)\/like$/))) {
      const post = db.posts.find(x => x.id === m[1]);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const i = post.likes.indexOf(me.login);
      if (i === -1) post.likes.push(me.login); else post.likes.splice(i, 1);
      saveDb();
      return send(res, 200, { likes: post.likes.length, likedByMe: i === -1 });
    }

    if (req.method === 'POST' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)\/comment$/))) {
      const post = db.posts.find(x => x.id === m[1]);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const text = String(body.text || '').trim().slice(0, 500);
      if (!text) return send(res, 400, { error: 'Пустой комментарий' });
      post.comments.push({ id: uid(), author: me.login, text, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)\/comment\/([a-z0-9]+)$/))) {
      const post = db.posts.find(x => x.id === m[1]);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const idx = post.comments.findIndex((c, i) => (c.id || ('c' + i)) === m[2]);
      if (idx === -1) return send(res, 404, { error: 'Комментарий не найден' });
      const g = post.groupId ? findGroup(post.groupId) : null;
      const isGroupAdmin = !!(g && g.admins && g.admins.includes(me.login));
      const canDel = post.comments[idx].author === me.login || me.admin || (g && g.owner === me.login) || isGroupAdmin;
      if (!canDel) return send(res, 403, { error: 'Можно удалять только свои комментарии' });
      post.comments.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)$/))) {
      const idx = db.posts.findIndex(x => x.id === m[1]);
      if (idx === -1) return send(res, 404, { error: 'Пост не найден' });
      const post = db.posts[idx];
      const g = post.groupId ? findGroup(post.groupId) : null;
      const isGroupAdmin = !!(g && g.admins && g.admins.includes(me.login));
      if (post.author !== me.login && !me.admin && !(g && g.owner === me.login) && !isGroupAdmin)
        return send(res, 403, { error: 'Можно удалять только свои посты' });
      db.posts.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/stories') return send(res, 200, { stories: storiesView(me) });

    if (req.method === 'POST' && p === '/api/stories') {
      const photo = String(body.photo || '');
      const text = String(body.text || '').trim().slice(0, 100);
      if (!photo || !okMediaRef(photo, 'image'))
        return send(res, 400, { error: 'Прикрепите фото для истории' });
      db.stories = activeStories();
      db.stories.push({ id: uid(), author: me.login, photo, text, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && (m = p.match(/^\/api\/stories\/([a-z0-9]+)$/))) {
      const idx = db.stories.findIndex(x => x.id === m[1]);
      if (idx === -1) return send(res, 404, { error: 'История не найдена' });
      if (db.stories[idx].author !== me.login && !me.admin)
        return send(res, 403, { error: 'Можно удалять только свои истории' });
      db.stories.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim().toLowerCase();
      if (!q) return send(res, 200, { users: [], groups: [] });
      const users = db.users
        .filter(x => !x.banned && (x.name.toLowerCase().includes(q) || x.login.toLowerCase().includes(q)))
        .map(pub);
      const groups = db.groups
        .filter(g => (!g.blocked || me.admin) &&
          ((g.name || '').toLowerCase().includes(q) || (g.description || '').toLowerCase().includes(q)))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(g => groupView(g, me));
      return send(res, 200, { users, groups });
    }

    if (req.method === 'GET' && (m = p.match(/^\/api\/profile\/(.+)$/))) {
      const target = findUser(decodeURIComponent(m[1]));
      if (!target) return send(res, 404, { error: 'Пользователь не найден' });
      const posts = db.posts.filter(x => x.author === target.login && !x.groupId)
        .sort((a, b) => b.time - a.time).map(x => postView(x, me));
      return send(res, 200, { user: pub(target), banned: !!target.banned, posts });
    }

    if (req.method === 'POST' && p === '/api/profile') {
      if (body.name !== undefined) { const n = String(body.name).trim().slice(0, 40); if (n) me.name = n; }
      if (body.bio !== undefined) me.bio = String(body.bio).slice(0, 200);
      saveDb();
      return send(res, 200, { user: pub(me) });
    }

    if (req.method === 'POST' && p === '/api/password') {
      const oldP = String(body.oldPassword || '');
      const newP = String(body.newPassword || '');
      let ok = (typeof me.pass === 'string' && me.pass === oldP);
      if (ok) delete me.pass;
      else ok = me.passHash === sha(oldP);
      if (!ok) return send(res, 400, { error: 'Старый пароль неверный' });
      if (newP.length < 4) return send(res, 400, { error: 'Новый пароль минимум 4 символа' });
      me.passHash = sha(newP);
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/messages') {
      const dialogs = {};
      for (const msg of db.messages) {
        if (msg.from !== me.login && msg.to !== me.login) continue;
        const partner = msg.from === me.login ? msg.to : msg.from;
        const unread = msg.to === me.login && !msg.read ? 1 : 0;
        if (!dialogs[partner]) dialogs[partner] = { partner, text: '', time: 0, fromMe: false, unread: 0 };
        if (dialogs[partner].time <= msg.time) {
          dialogs[partner].text = msg.text
            || (msg.photo ? '📷 Фото' : msg.video ? '🎬 Видео' : msg.audio ? '🎙 Голосовое' : '');
          dialogs[partner].time = msg.time;
          dialogs[partner].fromMe = msg.from === me.login;
        }
        dialogs[partner].unread += unread;
      }
      const list = Object.values(dialogs).sort((a, b) => b.time - a.time).map(d => {
        const pi = findUser(d.partner);
        return { ...d, partnerInfo: pi ? pub(pi) : { name: d.partner, login: d.partner, verified: false, avatar: '' } };
      });
      return send(res, 200, { dialogs: list });
    }

    if (req.method === 'GET' && (m = p.match(/^\/api\/messages\/(.+)$/))) {
      // Приводим логин партнёра к каноническому виду (учёт регистра)
      const pRaw = decodeURIComponent(m[1]);
      const pUser = findUser(pRaw);
      const partner = pUser ? pUser.login : pRaw;
      let changed = false;
      const msgs = db.messages
        .filter(x => (x.from === me.login && x.to === partner) || (x.from === partner && x.to === me.login))
        .sort((a, b) => a.time - b.time);
      for (const x of msgs) {
        if (x.to === me.login && !x.read) { x.read = true; changed = true; }
      }
      if (changed) saveDb();
      return send(res, 200, { messages: msgs.map(x => ({
        id: x.id,
        from: x.from, text: x.text || '', photo: x.photo || '', video: x.video || '', audio: x.audio || '',
        time: x.time, fromMe: x.from === me.login, read: !!x.read,
        canDelete: x.from === me.login || isSuperAdmin(me)
      })) });
    }

    if (req.method === 'POST' && p === '/api/messages') {
      const to = String(body.to || '').trim();
      const text = String(body.text || '').trim().slice(0, 1000);
      const photo = String(body.photo || '');
      const video = String(body.video || '');
      const audio = String(body.audio || '');
      const target = findUser(to);
      if (!target) return send(res, 404, { error: 'Пользователь не найден' });
      if (!text && !photo && !video && !audio) return send(res, 400, { error: 'Пустое сообщение' });
      if (photo && !okMediaRef(photo, 'image')) return send(res, 400, { error: 'Некорректное фото' });
      if (video && !okMediaRef(video, 'video')) return send(res, 400, { error: 'Видео слишком большое (до 300 МБ)' });
      if (audio && !(audio.startsWith('/media/') || (audio.startsWith('data:audio/') && audio.length < 2000000)))
        return send(res, 400, { error: 'Голосовое слишком длинное' });
      db.messages.push({ id: uid(), from: me.login, to: target.login, text, photo, video, audio, read: false, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }

    // ---- удаление личного сообщения ----
    // Свой может удалить только автор сообщения, Тимофей (Tim) — любое у всех.
    if (req.method === 'DELETE' && (m = p.match(/^\/api\/messages\/([a-z0-9]+)$/))) {
      const msgId = m[1];
      const msg = db.messages.find(x => x.id === msgId);
      if (!msg) return send(res, 404, { error: 'Сообщение не найдено' });
      if (msg.from !== me.login && !isSuperAdmin(me))
        return send(res, 403, { error: 'Можно удалять только свои сообщения' });
      db.messages = db.messages.filter(x => x.id !== msgId);
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (p.startsWith('/api/admin/')) {
      if (!me.admin) return send(res, 403, { error: 'Только для администратора' });

      if (req.method === 'GET' && p === '/api/admin/users') {
        return send(res, 200, { users: db.users.map(x => ({ ...pub(x), banned: !!x.banned, itIsMe: x.login === me.login })) });
      }

      if (req.method === 'GET' && (m = p.match(/^\/api\/admin\/(groups|channels)$/))) {
        const type = m[1] === 'channels' ? 'channel' : 'group';
        return send(res, 200, { groups: db.groups.filter(g => (g.type || 'group') === type).map(g => groupView(g, me)) });
      }

      const target = findUser(String(body.login || ''));

      if (req.method === 'POST' && p === '/api/admin/ban') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя забанить самого себя' });
        target.banned = !target.banned;
        if (target.banned) revokeTokensOf(target.login);
        saveDb();
        return send(res, 200, { banned: target.banned });
      }

      if (req.method === 'POST' && p === '/api/admin/verify') {
        if (me.login !== 'Tim') return send(res, 403, { error: 'Выдавать галочку может только Тимофей' });
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        target.verified = !target.verified;
        saveDb();
        return send(res, 200, { verified: target.verified });
      }

      if (req.method === 'POST' && p === '/api/admin/delete') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя удалить самого себя' });
        revokeTokensOf(target.login);
        db.users = db.users.filter(x => x.login !== target.login);
        db.posts = db.posts.filter(x => x.author !== target.login);
        db.stories = db.stories.filter(x => x.author !== target.login);
        db.messages = db.messages.filter(x => x.from !== target.login && x.to !== target.login);
        for (const g of db.groups) {
          g.members = g.members.filter(x => x !== target.login);
          if (Array.isArray(g.admins)) g.admins = g.admins.filter(x => x !== target.login);
        }
        for (const post of db.posts) {
          post.likes = post.likes.filter(l => l !== target.login);
          post.comments = post.comments.filter(c => c.author !== target.login);
        }
        db.groups = db.groups.filter(g => g.owner !== target.login);
        saveDb();
        return send(res, 200, { ok: true });
      }

      const gTarget = findGroup(String(body.id || ''));

      if (req.method === 'POST' && p === '/api/admin/group/block') {
        if (!gTarget) return send(res, 404, { error: 'Не найдено' });
        gTarget.blocked = !gTarget.blocked;
        saveDb();
        return send(res, 200, { blocked: gTarget.blocked });
      }

      if (req.method === 'POST' && p === '/api/admin/group/verify') {
        if (me.login !== 'Tim') return send(res, 403, { error: 'Выдавать галочку может только Тимофей' });
        if (!gTarget) return send(res, 404, { error: 'Не найдено' });
        gTarget.verified = !gTarget.verified;
        saveDb();
        return send(res, 200, { verified: gTarget.verified });
      }

      if (req.method === 'POST' && p === '/api/admin/group/delete') {
        if (!gTarget) return send(res, 404, { error: 'Не найдено' });
        db.groups = db.groups.filter(g => g.id !== gTarget.id);
        db.posts = db.posts.filter(x => x.groupId !== gTarget.id);
        saveDb();
        return send(res, 200, { ok: true });
      }

      return send(res, 404, { error: 'Не найдено' });
    }

    return send(res, 404, { error: 'Не найдено' });
  } catch (e) {
    try { send(res, 500, { error: 'Ошибка сервера: ' + e.message }); } catch (_) {}
  }
});

server.on('error', e => console.error('Ошибка сервера:', e.message));

loadDb();
ensureStartUsers();
server.listen(PORT, '0.0.0.0', () => console.log('Интбук запущен: http://localhost:' + PORT));
