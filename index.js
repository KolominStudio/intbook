// ============================================
//  Интбук — сервер на чистом Node.js (без зависимостей)
// ============================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Порт: хостинг передаёт его в переменной окружения PORT.
// Если переменной нет (локальный запуск) — используем 8080.
const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = '0.0.0.0'; // слушаем все интерфейсы, иначе извне недоступен
const DB_FILE = path.join(__dirname, 'db.json');

function hashPassword(p) {
  return crypto.createHash('sha256').update('intbook:' + p).digest('hex');
}
function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

// ---------- База данных ----------
let db;
function loadDB() {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    db = null;
  }
  if (!db || !Array.isArray(db.users)) {
    db = { users: [], posts: [], stories: [], messages: [], tokens: {}, seq: 1 };
    const now = Date.now();
    const mk = (name, login, pass, opts) => {
      opts = opts || {};
      const u = {
        id: db.seq++, name, login, passHash: hashPassword(pass),
        bio: opts.bio || '', color: opts.color || '#3b5998',
        verified: !!opts.verified, banned: false, admin: !!opts.admin,
        createdAt: now
      };
      db.users.push(u);
      return u;
    };
    const tim = mk('Тимофей', 'Tim', 'Px+j812ba1', {
      verified: true, admin: true, color: '#3b5998', bio: 'Администратор Интбука. Основатель Kolomin Studio.'
    });
    const yulia = mk('Юлия', 'yulia', '2014', { color: '#a359a0', bio: 'Привет! Я Юлия.' });
    mk('Антон', 'tosha', 'Kilka', { color: '#4e8a4e', bio: 'Тут был Антон.' });
    db.posts.push({
      id: db.seq++, userId: tim.id,
      text: 'Добро пожаловать в Интбук! Регистрируйтесь, выкладывайте посты и истории 🎉',
      likes: [db.users[1].id],
      comments: [{ userId: db.users[1].id, text: 'Отличный старт!', createdAt: now }],
      createdAt: now - 120000
    });
    db.posts.push({
      id: db.seq++, userId: db.users[1].id,
      text: 'Привет всем! Кто уже здесь?',
      likes: [tim.id], comments: [], createdAt: now - 60000
    });
    saveDB();
    console.log('База данных создана, аккаунты: Tim, yulia, tosha');
  }
}
function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    console.error('Ошибка сохранения базы:', e.message);
  }
}

// ---------- Утилиты ----------
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => {
      data += c;
      if (data.length > 1000000) { req.destroy(); resolve({}); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}
function pubUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.name, login: u.login, bio: u.bio, color: u.color,
    verified: !!u.verified, admin: !!u.admin, banned: !!u.banned,
    createdAt: u.createdAt
  };
}
function authUser(req) {
  const t = String(req.headers['x-token'] || '').trim();
  if (!t) return null;
  const uid = db.tokens[t];
  if (!uid) return null;
  const u = db.users.find(x => x.id === uid);
  if (!u || u.banned) return null;
  return u;
}
function postView(p) {
  const author = db.users.find(u => u.id === p.userId);
  return {
    id: p.id, text: p.text, likes: p.likes || [], createdAt: p.createdAt,
    author: pubUser(author),
    comments: (p.comments || []).map(c => ({
      id: c.id, text: c.text, createdAt: c.createdAt,
      author: pubUser(db.users.find(u => u.id === c.userId))
    }))
  };
}
function storyView(s) {
  return {
    id: s.id, text: s.text, gradient: s.gradient, createdAt: s.createdAt,
    author: pubUser(db.users.find(u => u.id === s.userId))
  };
}

// ---------- HTTP-сервер ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) {
      await handleAPI(req, res, url);
    } else if (req.method === 'GET') {
      fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
        if (err) { json(res, 500, { error: 'index.html не найден рядом с index.js' }); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      });
    } else {
      json(res, 404, { error: 'Не найдено' });
    }
  } catch (e) {
    console.error('Ошибка запроса:', e.message);
    try { json(res, 500, { error: 'Внутренняя ошибка сервера' }); } catch (e2) {}
  }
});

async function handleAPI(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const me = authUser(req);
  let body = {};
  if (m === 'POST' || m === 'PUT' || m === 'DELETE') body = await readBody(req);
  const q = url.searchParams.get('q') || '';

  if (p === '/api/register' && m === 'POST') {
    const name = String(body.name || '').trim();
    const login = String(body.login || '').trim();
    const pass = String(body.password || '');
    if (!name || name.length > 50) return json(res, 400, { error: 'Укажите имя (до 50 символов)' });
    if (!/^[A-Za-z0-9_]{3,20}$/.test(login)) return json(res, 400, { error: 'Логин: 3-20 символов, латиница, цифры и _' });
    if (pass.length < 4) return json(res, 400, { error: 'Пароль минимум 4 символа' });
    if (db.users.some(u => u.login.toLowerCase() === login.toLowerCase())) {
      return json(res, 400, { error: 'Такой логин уже занят' });
    }
    const u = {
      id: db.seq++, name, login, passHash: hashPassword(pass),
      bio: '', color: '#3b5998', verified: false, banned: false, admin: false,
      createdAt: Date.now()
    };
    db.users.push(u);
    const t = newToken();
    db.tokens[t] = u.id;
    saveDB();
    return json(res, 200, { token: t, user: pubUser(u) });
  }

  if (p === '/api/login' && m === 'POST') {
    const login = String(body.login || '').trim();
    const pass = String(body.password || '');
    const u = db.users.find(x => x.login.toLowerCase() === login.toLowerCase());
    if (!u || u.passHash !== hashPassword(pass)) {
      return json(res, 401, { error: 'Неверный логин или пароль' });
    }
    if (u.banned) return json(res, 403, { error: 'Аккаунт заблокирован администрацией' });
    const t = newToken();
    db.tokens[t] = u.id;
    saveDB();
    return json(res, 200, { token: t, user: pubUser(u) });
  }

  if (p === '/api/logout' && m === 'POST') {
    const t = String(req.headers['x-token'] || '').trim();
    if (t && db.tokens[t]) { delete db.tokens[t]; saveDB(); }
    return json(res, 200, { ok: true });
  }

  if (p === '/api/me' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    return json(res, 200, { user: pubUser(me) });
  }

  if (p === '/api/feed' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const posts = db.posts.slice().sort((a, b) => b.createdAt - a.createdAt).map(postView);
    return json(res, 200, { posts });
  }

  if (p === '/api/post' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'Пустой пост' });
    if (text.length > 3000) return json(res, 400, { error: 'Слишком длинный пост' });
    const post = { id: db.seq++, userId: me.id, text, likes: [], comments: [], createdAt: Date.now() };
    db.posts.push(post);
    saveDB();
    return json(res, 200, { post: postView(post) });
  }

  const likeMatch = p.match(/^\/api\/post\/(\d+)\/like$/);
  if (likeMatch && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const post = db.posts.find(x => x.id === Number(likeMatch[1]));
    if (!post) return json(res, 404, { error: 'Пост не найден' });
    const i = post.likes.indexOf(me.id);
    if (i >= 0) post.likes.splice(i, 1); else post.likes.push(me.id);
    saveDB();
    return json(res, 200, { likes: post.likes });
  }

  const commentMatch = p.match(/^\/api\/post\/(\d+)\/comment$/);
  if (commentMatch && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const post = db.posts.find(x => x.id === Number(commentMatch[1]));
    if (!post) return json(res, 404, { error: 'Пост не найден' });
    const text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'Пустой комментарий' });
    post.comments.push({ id: db.seq++, userId: me.id, text, createdAt: Date.now() });
    saveDB();
    return json(res, 200, { post: postView(post) });
  }

  const delPostMatch = p.match(/^\/api\/post\/(\d+)$/);
  if (delPostMatch && m === 'DELETE') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const post = db.posts.find(x => x.id === Number(delPostMatch[1]));
    if (!post) return json(res, 404, { error: 'Пост не найден' });
    if (post.userId !== me.id && !me.admin) return json(res, 403, { error: 'Нет прав' });
    db.posts = db.posts.filter(x => x.id !== post.id);
    saveDB();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/stories' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const limit = Date.now() - 24 * 3600 * 1000;
    const stories = db.stories.filter(s => s.createdAt > limit)
      .sort((a, b) => b.createdAt - a.createdAt).map(storyView);
    return json(res, 200, { stories });
  }
  if (p === '/api/story' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'Пустая история' });
    if (text.length > 300) return json(res, 400, { error: 'Слишком длинная история' });
    const s = { id: db.seq++, userId: me.id, text, gradient: String(body.gradient || 'g1'), createdAt: Date.now() };
    db.stories.push(s);
    saveDB();
    return json(res, 200, { story: storyView(s) });
  }

  if (p === '/api/users' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const query = q.trim().toLowerCase();
    let list = db.users;
    if (query) {
      list = list.filter(u =>
        u.name.toLowerCase().includes(query) || u.login.toLowerCase().includes(query));
    }
    return json(res, 200, { users: list.map(pubUser) });
  }

  const profMatch = p.match(/^\/api\/user\/([A-Za-z0-9_]+)$/);
  if (profMatch && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const u = db.users.find(x => x.login.toLowerCase() === profMatch[1].toLowerCase());
    if (!u) return json(res, 404, { error: 'Пользователь не найден' });
    const posts = db.posts.filter(x => x.userId === u.id)
      .sort((a, b) => b.createdAt - a.createdAt).map(postView);
    return json(res, 200, { user: pubUser(u), posts });
  }

  if (p === '/api/dialogs' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const map = {};
    db.messages.forEach(msg => {
      if (msg.from !== me.id && msg.to !== me.id) return;
      const otherId = msg.from === me.id ? msg.to : msg.from;
      if (!map[otherId] || map[otherId].createdAt < msg.createdAt) map[otherId] = msg;
    });
    const dialogs = Object.keys(map).map(otherId => ({
      user: pubUser(db.users.find(u => u.id === Number(otherId))),
      last: map[otherId]
    })).sort((a, b) => b.last.createdAt - a.last.createdAt);
    return json(res, 200, { dialogs });
  }
  const msgMatch = p.match(/^\/api\/messages\/([A-Za-z0-9_]+)$/);
  if (msgMatch && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const other = db.users.find(x => x.login.toLowerCase() === msgMatch[1].toLowerCase());
    if (!other) return json(res, 404, { error: 'Пользователь не найден' });
    const msgs = db.messages.filter(x =>
      (x.from === me.id && x.to === other.id) || (x.from === other.id && x.to === me.id))
      .sort((a, b) => a.createdAt - b.createdAt);
    return json(res, 200, { user: pubUser(other), messages: msgs });
  }
  if (p === '/api/messages' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const to = db.users.find(x => x.login.toLowerCase() === String(body.to || '').toLowerCase());
    if (!to) return json(res, 404, { error: 'Пользователь не найден' });
    const text = String(body.text || '').trim();
    if (!text) return json(res, 400, { error: 'Пустое сообщение' });
    if (text.length > 2000) return json(res, 400, { error: 'Слишком длинное сообщение' });
    const msg = { id: db.seq++, from: me.id, to: to.id, text, createdAt: Date.now() };
    db.messages.push(msg);
    saveDB();
    return json(res, 200, { message: msg });
  }

  if (p === '/api/profile' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const name = String(body.name || '').trim();
    const bio = String(body.bio || '').trim();
    if (!name || name.length > 50) return json(res, 400, { error: 'Имя: 1-50 символов' });
    if (bio.length > 300) return json(res, 400, { error: 'Био до 300 символов' });
    me.name = name;
    me.bio = bio;
    saveDB();
    return json(res, 200, { user: pubUser(me) });
  }
  if (p === '/api/password' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Не авторизован' });
    const oldPass = String(body.oldPassword || '');
    const newPass = String(body.newPassword || '');
    if (me.passHash !== hashPassword(oldPass)) return json(res, 400, { error: 'Старый пароль неверный' });
    if (newPass.length < 4) return json(res, 400, { error: 'Новый пароль минимум 4 символа' });
    me.passHash = hashPassword(newPass);
    saveDB();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/users' && m === 'GET') {
    if (!me || !me.admin) return json(res, 403, { error: 'Только для админа' });
    return json(res, 200, { users: db.users.map(pubUser) });
  }
  if (p === '/api/admin/action' && m === 'POST') {
    if (!me || !me.admin) return json(res, 403, { error: 'Только для админа' });
    const action = String(body.action || '');
    const target = db.users.find(u => u.id === Number(body.userId));
    if (!target) return json(res, 404, { error: 'Пользователь не найден' });
    if (target.id === me.id) return json(res, 400, { error: 'Нельзя применить действие к себе' });
    if (action === 'ban') target.banned = true;
    else if (action === 'unban') target.banned = false;
    else if (action === 'verify') target.verified = true;
    else if (action === 'unverify') {
      if (target.admin) return json(res, 400, { error: 'У админа галочку снять нельзя' });
      target.verified = false;
    } else if (action === 'delete') {
      db.users = db.users.filter(u => u.id !== target.id);
      db.posts = db.posts.filter(x => x.userId !== target.id);
      db.stories = db.stories.filter(x => x.userId !== target.id);
      db.messages = db.messages.filter(x => x.from !== target.id && x.to !== target.id);
    } else return json(res, 400, { error: 'Неизвестное действие' });
    saveDB();
    return json(res, 200, { ok: true });
  }

  return json(res, 404, { error: 'Неизвестный API-маршрут' });
}

loadDB();
server.listen(PORT, HOST, () => {
  console.log('Интбук запущен: http://localhost:' + PORT);
});
process.on('uncaughtException', err => console.error('Ошибка:', err.message));
process.on('unhandledRejection', err => console.error('Ошибка promise:', (err && err.message) || err));
