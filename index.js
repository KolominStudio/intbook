// Интбук — сервер
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 8080;
const DB_FILE = path.join(__dirname, 'db.json');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

// ---------- База данных ----------
let db;
function saveDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}
function loadDb() {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { db = null; }
  if (!db || !db.users) {
    db = {
      users: [
        { id: 1, name: 'Тимофей', login: 'Tim',    pass: sha('Px+j812ba1'), bio: 'Админ Интбука', admin: true,  verified: true,  banned: false },
        { id: 2, name: 'Юлия',    login: 'yulia',  pass: sha('2014'),       bio: '',              admin: false, verified: false, banned: false },
        { id: 3, name: 'Антон',   login: 'tosha',  pass: sha('Kilka'),      bio: '',              admin: false, verified: false, banned: false }
      ],
      posts: [
        { id: 1, userId: 1, text: 'Добро пожаловать в Интбук! Первая запись здесь 🎉', created: Date.now() - 3600000, likes: [2, 3], comments: [{ userId: 2, text: 'Привет!', created: Date.now() - 3500000 }] },
        { id: 2, userId: 2, text: 'Отличная погода сегодня ☀️', created: Date.now() - 1800000, likes: [], comments: [] }
      ],
      stories: [],
      messages: [],
      sessions: {},
      seq: 10
    };
    saveDb();
  }
}
loadDb();

// Чистим истории старше 24 часов
setInterval(() => {
  const now = Date.now();
  const before = db.stories.length;
  db.stories = db.stories.filter(s => now - s.created < 24 * 3600 * 1000);
  if (db.stories.length !== before) saveDb();
}, 60 * 1000);

// ---------- Помощники ----------
app.use(express.json());
app.use(express.static(__dirname, { extensions: ['html'] }));

function pubUser(u) {
  return { id: u.id, name: u.name, login: u.login, bio: u.bio, admin: !!u.admin, verified: !!u.verified, banned: !!u.banned };
}
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const t = h.replace('Bearer ', '');
  const u = db.users.find(x => x.id === db.sessions[t]);
  if (!u) return res.status(401).json({ error: 'Не авторизован' });
  if (u.banned) return res.status(403).json({ error: 'Ваш аккаунт заблокирован' });
  req.user = u; req.token = t;
  next();
}
function adminOnly(req, res, next) {
  if (!req.user.admin) return res.status(403).json({ error: 'Только для админа' });
  next();
}

// ---------- Авторизация ----------
app.post('/api/register', (req, res) => {
  const { name, login, pass } = req.body || {};
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Введите имя' });
  if (!/^[A-Za-z0-9_]{3,20}$/.test(login || '')) return res.status(400).json({ error: 'Логин: 3–20 символов, латиница, цифры и знак _' });
  if (!pass || String(pass).length < 4) return res.status(400).json({ error: 'Пароль — минимум 4 символа' });
  if (db.users.some(u => u.login.toLowerCase() === String(login).toLowerCase()))
    return res.status(400).json({ error: 'Этот логин уже занят' });
  const u = { id: ++db.seq, name: String(name).trim(), login, pass: sha(pass), bio: '', admin: false, verified: false, banned: false };
  db.users.push(u);
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id;
  saveDb();
  res.json({ token, user: pubUser(u) });
});

app.post('/api/login', (req, res) => {
  const { login, pass } = req.body || {};
  const u = db.users.find(x => x.login.toLowerCase() === String(login || '').toLowerCase());
  if (!u || u.pass !== sha(pass)) return res.status(401).json({ error: 'Неверный логин или пароль' });
  if (u.banned) return res.status(403).json({ error: 'Ваш аккаунт заблокирован' });
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = u.id;
  saveDb();
  res.json({ token, user: pubUser(u) });
});

app.post('/api/logout', auth, (req, res) => {
  delete db.sessions[req.token];
  saveDb();
  res.json({ ok: true });
});

app.get('/api/me', auth, (req, res) => res.json(pubUser(req.user)));

// ---------- Пользователи ----------
app.get('/api/users', auth, (req, res) => res.json(db.users.filter(u => !u.banned).map(pubUser)));

app.get('/api/search', auth, (req, res) => {
  const q = String(req.query.q || '').toLowerCase();
  res.json(db.users.filter(u => !u.banned && (u.name.toLowerCase().includes(q) || u.login.toLowerCase().includes(q))).map(pubUser));
});

app.get('/api/users/:id', auth, (req, res) => {
  const u = db.users.find(x => x.id === +req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
  const posts = db.posts.filter(p => p.userId === u.id).sort((a, b) => b.created - a.created)
    .map(p => postView(p));
  res.json({ user: pubUser(u), posts });
});

// ---------- Профиль и пароль ----------
app.put('/api/profile', auth, (req, res) => {
  const { name, bio } = req.body || {};
  if (name && String(name).trim()) req.user.name = String(name).trim();
  req.user.bio = String(bio || '');
  saveDb();
  res.json(pubUser(req.user));
});

app.put('/api/password', auth, (req, res) => {
  const { oldPass, newPass } = req.body || {};
  if (req.user.pass !== sha(oldPass || '')) return res.status(400).json({ error: 'Старый пароль неверный' });
  if (!newPass || String(newPass).length < 4) return res.status(400).json({ error: 'Новый пароль — минимум 4 символа' });
  req.user.pass = sha(newPass);
  saveDb();
  res.json({ ok: true });
});

// ---------- Посты ----------
function postView(p) {
  const a = db.users.find(u => u.id === p.userId) || { name: 'Удалённый пользователь', verified: false };
  let repost = null;
  if (p.repostOf) {
    const orig = db.posts.find(x => x.id === p.repostOf);
    if (orig) {
      const oa = db.users.find(u => u.id === orig.userId);
      repost = { authorName: oa ? oa.name : '?', text: orig.text };
    }
  }
  return {
    id: p.id, userId: p.userId, text: p.text, created: p.created,
    author: { id: a.id, name: a.name, verified: a.verified },
    likes: p.likes, comments: p.comments.map(c => ({ ...c, user: pubUser(db.users.find(u => u.id === c.userId) || { id: 0, name: '?' }) })),
    repost
  };
}

app.get('/api/posts', auth, (req, res) => {
  res.json(db.posts.slice().sort((a, b) => b.created - a.created).map(postView));
});

app.post('/api/posts', auth, (req, res) => {
  const t = String((req.body || {}).text || '').trim();
  if (!t) return res.status(400).json({ error: 'Пустой пост' });
  const p = { id: ++db.seq, userId: req.user.id, text: t, created: Date.now(), likes: [], comments: [], repostOf: null };
  db.posts.push(p);
  saveDb();
  res.json(postView(p));
});

app.post('/api/posts/:id/like', auth, (req, res) => {
  const p = db.posts.find(x => x.id === +req.params.id);
  if (!p) return res.status(404).json({ error: 'Пост не найден' });
  const i = p.likes.indexOf(req.user.id);
  if (i >= 0) p.likes.splice(i, 1); else p.likes.push(req.user.id);
  saveDb();
  res.json({ ok: true });
});

app.post('/api/posts/:id/comments', auth, (req, res) => {
  const p = db.posts.find(x => x.id === +req.params.id);
  const t = String((req.body || {}).text || '').trim();
  if (!p || !t) return res.status(400).json({ error: 'Пустой комментарий' });
  p.comments.push({ userId: req.user.id, text: t, created: Date.now() });
  saveDb();
  res.json({ ok: true });
});

app.post('/api/posts/:id/repost', auth, (req, res) => {
  const orig = db.posts.find(x => x.id === +req.params.id);
  if (!orig) return res.status(404).json({ error: 'Пост не найден' });
  const p = { id: ++db.seq, userId: req.user.id, text: 'Репост:', created: Date.now(), likes: [], comments: [], repostOf: orig.id };
  db.posts.push(p);
  saveDb();
  res.json({ ok: true });
});

app.delete('/api/posts/:id', auth, (req, res) => {
  const p = db.posts.find(x => x.id === +req.params.id);
  if (!p) return res.status(404).json({ error: 'Пост не найден' });
  if (p.userId !== req.user.id && !req.user.admin) return res.status(403).json({ error: 'Нет прав' });
  db.posts = db.posts.filter(x => x.id !== p.id);
  saveDb();
  res.json({ ok: true });
});

// ---------- Истории ----------
app.get('/api/stories', auth, (req, res) => {
  const now = Date.now();
  res.json(db.stories.filter(s => now - s.created < 24 * 3600 * 1000).map(s => ({
    ...s, user: pubUser(db.users.find(u => u.id === s.userId) || { id: 0, name: '?', verified: false })
  })));
});

app.post('/api/stories', auth, (req, res) => {
  const t = String((req.body || {}).text || '').trim();
  if (!t) return res.status(400).json({ error: 'Пустая история' });
  const s = { id: ++db.seq, userId: req.user.id, text: t, gradient: Math.abs(+(req.body.gradient) || 0) % 5, created: Date.now() };
  db.stories.push(s);
  saveDb();
  res.json(s);
});

// ---------- Сообщения ----------
app.get('/api/messages/:login', auth, (req, res) => {
  const other = db.users.find(u => u.login.toLowerCase() === req.params.login.toLowerCase());
  if (!other) return res.status(404).json({ error: 'Пользователь не найден' });
  const conv = db.messages.filter(m =>
    (m.fromId === req.user.id && m.toId === other.id) || (m.fromId === other.id && m.toId === req.user.id)
  ).sort((a, b) => a.created - b.created)
   .map(m => ({ from: m.fromId, fromLogin: db.users.find(u => u.id === m.fromId).login, text: m.text, created: m.created }));
  res.json(conv);
});

app.post('/api/messages', auth, (req, res) => {
  const { to, text } = req.body || {};
  const other = db.users.find(u => u.login.toLowerCase() === String(to || '').toLowerCase());
  if (!other) return res.status(404).json({ error: 'Пользователь не найден' });
  const t = String(text || '').trim();
  if (!t) return res.status(400).json({ error: 'Пустое сообщение' });
  db.messages.push({ fromId: req.user.id, toId: other.id, text: t, created: Date.now() });
  saveDb();
  res.json({ ok: true });
});

// ---------- Админка ----------
app.get('/api/admin/users', auth, adminOnly, (req, res) => res.json(db.users.map(pubUser)));

app.post('/api/admin/users/:id/ban', auth, adminOnly, (req, res) => {
  const u = db.users.find(x => x.id === +req.params.id);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  if (u.admin) return res.status(400).json({ error: 'Админа забанить нельзя' });
  u.banned = !!(req.body || {}).banned;
  if (u.banned) for (const t in db.sessions) if (db.sessions[t] === u.id) delete db.sessions[t];
  saveDb();
  res.json(pubUser(u));
});

app.post('/api/admin/users/:id/verify', auth, adminOnly, (req, res) => {
  const u = db.users.find(x => x.id === +req.params.id);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  u.verified = !!(req.body || {}).verified;
  saveDb();
  res.json(pubUser(u));
});

app.delete('/api/admin/users/:id', auth, adminOnly, (req, res) => {
  const u = db.users.find(x => x.id === +req.params.id);
  if (!u) return res.status(404).json({ error: 'Не найден' });
  if (u.admin) return res.status(400).json({ error: 'Админа удалить нельзя' });
  db.users = db.users.filter(x => x.id !== u.id);
  db.posts = db.posts.filter(p => p.userId !== u.id);
  db.stories = db.stories.filter(s => s.userId !== u.id);
  db.messages = db.messages.filter(m => m.fromId !== u.id && m.toId !== u.id);
  for (const t in db.sessions) if (db.sessions[t] === u.id) delete db.sessions[t];
  saveDb();
  res.json({ ok: true });
});

app.listen(PORT, () => console.log('Интбук запущен: http://localhost:' + PORT));
