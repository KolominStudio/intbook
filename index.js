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
const DAY = 24 * 60 * 60 * 1000;

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const uid = () => crypto.randomBytes(8).toString('hex');

const START_USERS = [
  { name: 'Тимофей', login: 'Tim',   password: 'Px+j812ba1', admin: true,  verified: true  },
  { name: 'Юлия',    login: 'yulia', password: '2014',       admin: false, verified: false },
  { name: 'Антон',   login: 'tosha', password: 'Kilka',      admin: false, verified: false },
];

let db = { users: [], posts: [], stories: [], messages: [], tokens: {} };

// ---------- база данных ----------
function loadDb() {
  try {
    const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = { users: [], posts: [], stories: [], messages: [], tokens: {}, ...data };
  } catch (e) { /* файла нет — создадим при первом сохранении */ }
}

function saveDb() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }
  catch (e) { console.error('Не удалось сохранить базу:', e.message); }
}

// Самолечение: три стартовых аккаунта всегда входят
function ensureStartUsers(fresh) {
  for (const s of START_USERS) {
    let u = db.users.find(x => x.login.toLowerCase() === s.login.toLowerCase());
    if (!u) {
      u = { id: uid(), name: s.name, login: s.login, passHash: sha(s.password),
            admin: s.admin, verified: s.verified, banned: false, bio: '', avatar: '', createdAt: Date.now() };
      db.users.push(u);
    } else {
      u.passHash = sha(s.password);      // пароль всегда восстановим
      delete u.pass;                     // убираем открытый текст из старых версий
      if (s.admin) u.admin = true;
      if (s.verified) u.verified = true; // галочка Тимофея неснимаема
      if (typeof u.avatar !== 'string') u.avatar = '';
    }
  }
  if (fresh && db.posts.length === 0) {
    const now = Date.now();
    db.posts.push({
      id: uid(), author: 'Tim',
      text: 'Добро пожаловать в Интбук! Здесь можно писать посты, выкладывать истории и общаться в личных сообщениях.',
      time: now, likes: ['yulia'],
      comments: [{ id: uid(), author: 'yulia', text: 'Отличная соцсеть!', time: now }]
    });
  }
  saveDb();
}

function activeStories() { return db.stories.filter(s => Date.now() - s.time < DAY); }
function pub(u) { return { name: u.name, login: u.login, verified: !!u.verified, admin: !!u.admin, bio: u.bio || '', avatar: u.avatar || '' }; }
function findUser(login) {
  const l = String(login).toLowerCase();
  return db.users.find(u => u.login.toLowerCase() === l) || null;
}

function postView(post, me) {
  const author = findUser(post.author) || { name: post.author, login: post.author, verified: false, avatar: '' };
  return {
    id: post.id, text: post.text, time: post.time,
    likes: post.likes.length,
    likedByMe: post.likes.includes(me.login),
    canDelete: post.author === me.login || me.admin,
    comments: post.comments.map((c, i) => {
      const a = findUser(c.author) || { name: c.author, login: c.author, verified: false, avatar: '' };
      return { id: c.id || ('c' + i), author: pub(a), text: c.text, time: c.time,
               canDelete: c.author === me.login || me.admin };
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

// ---------- вспомогательное ----------
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 2e6) req.destroy(); });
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

// ---------- сервер ----------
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

    if (!p.startsWith('/api/')) { send(res, 404, { error: 'Не найдено' }); return; }

    const body = await readBody(req);
    const me = authUser(req);

    // ---- регистрация ----
    if (req.method === 'POST' && p === '/api/register') {
      const name = String(body.name || '').trim().slice(0, 40);
      const login = String(body.login || '').trim();
      const password = String(body.password || '');
      if (!name) return send(res, 400, { error: 'Введите имя' });
      if (!/^[A-Za-z0-9_]{3,20}$/.test(login)) return send(res, 400, { error: 'Логин: 3–20 символов, латиница, цифры и _' });
      if (password.length < 4) return send(res, 400, { error: 'Пароль минимум 4 символа' });
      if (findUser(login)) return send(res, 400, { error: 'Этот логин уже занят' });
      const user = { id: uid(), name, login, passHash: sha(password), admin: false, verified: false, banned: false, bio: '', avatar: '', createdAt: Date.now() };
      db.users.push(user);
      const token = issueToken(user);
      saveDb();
      return send(res, 200, { token, user: pub(user) });
    }

    // ---- вход ----
    if (req.method === 'POST' && p === '/api/login') {
      const login = String(body.login || '').trim();
      const password = String(body.password || '');
      const user = findUser(login);
      if (!user) return send(res, 401, { error: 'Неверный логин или пароль' });
      if (user.banned) return send(res, 403, { error: 'Аккаунт заблокирован администратором' });
      if (typeof user.pass === 'string' && user.pass) {           // миграция старой базы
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

    // ---- я ----
    if (req.method === 'GET' && p === '/api/me') return send(res, 200, { user: pub(me) });

    // ---- аватар ----
    if (req.method === 'POST' && p === '/api/avatar') {
      const av = String(body.avatar || '');
      if (av && (!av.startsWith('data:image/') || av.length > 300000))
        return send(res, 400, { error: 'Слишком большое изображение (до ~200 КБ)' });
      me.avatar = av;
      saveDb();
      return send(res, 200, { user: pub(me) });
    }

    // ---- лента ----
    if (req.method === 'GET' && p === '/api/feed') {
      const posts = db.posts.slice().sort((a, b) => b.time - a.time).map(x => postView(x, me));
      return send(res, 200, { posts, stories: storiesView(me) });
    }

    if (req.method === 'POST' && p === '/api/posts') {
      const text = String(body.text || '').trim().slice(0, 1000);
      if (!text) return send(res, 400, { error: 'Пост не может быть пустым' });
      const post = { id: uid(), author: me.login, text, time: Date.now(), likes: [], comments: [] };
      db.posts.push(post);
      saveDb();
      return send(res, 200, { post: postView(post, me) });
    }

    let m;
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

    // удаление комментария: свой или админом — любой
    if (req.method === 'DELETE' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)\/comment\/([a-z0-9]+)$/))) {
      const post = db.posts.find(x => x.id === m[1]);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const idx = post.comments.findIndex((c, i) => (c.id || ('c' + i)) === m[2]);
      if (idx === -1) return send(res, 404, { error: 'Комментарий не найден' });
      if (post.comments[idx].author !== me.login && !me.admin)
        return send(res, 403, { error: 'Можно удалять только свои комментарии' });
      post.comments.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    // удаление поста: свой или админом — любой
    if (req.method === 'DELETE' && (m = p.match(/^\/api\/posts\/([a-z0-9]+)$/))) {
      const idx = db.posts.findIndex(x => x.id === m[1]);
      if (idx === -1) return send(res, 404, { error: 'Пост не найден' });
      if (db.posts[idx].author !== me.login && !me.admin) return send(res, 403, { error: 'Можно удалять только свои посты' });
      db.posts.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    // ---- истории (как во ВКонтакте: фото + название снизу) ----
    if (req.method === 'GET' && p === '/api/stories') return send(res, 200, { stories: storiesView(me) });

    if (req.method === 'POST' && p === '/api/stories') {
      const photo = String(body.photo || '');
      const text = String(body.text || '').trim().slice(0, 100);
      if (!photo || !photo.startsWith('data:image/'))
        return send(res, 400, { error: 'Прикрепите фото для истории' });
      if (photo.length > 700000)
        return send(res, 400, { error: 'Фото слишком большое, попробуйте другое' });
      db.stories = activeStories(); // выкинуть протухшие
      db.stories.push({ id: uid(), author: me.login, photo, text, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }

    // удаление истории: своя или админом — любая
    if (req.method === 'DELETE' && (m = p.match(/^\/api\/stories\/([a-z0-9]+)$/))) {
      const idx = db.stories.findIndex(x => x.id === m[1]);
      if (idx === -1) return send(res, 404, { error: 'История не найдена' });
      if (db.stories[idx].author !== me.login && !me.admin)
        return send(res, 403, { error: 'Можно удалять только свои истории' });
      db.stories.splice(idx, 1);
      saveDb();
      return send(res, 200, { ok: true });
    }

    // ---- поиск ----
    if (req.method === 'GET' && p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim().toLowerCase();
      if (!q) return send(res, 200, { users: [] });
      const users = db.users
        .filter(x => !x.banned && (x.name.toLowerCase().includes(q) || x.login.toLowerCase().includes(q)))
        .map(pub);
      return send(res, 200, { users });
    }

    // ---- профиль ----
    if (req.method === 'GET' && (m = p.match(/^\/api\/profile\/(.+)$/))) {
      const target = findUser(decodeURIComponent(m[1]));
      if (!target) return send(res, 404, { error: 'Пользователь не найден' });
      const posts = db.posts.filter(x => x.author === target.login)
        .sort((a, b) => b.time - a.time).map(x => postView(x, me));
      return send(res, 200, { user: pub(target), banned: !!target.banned, posts });
    }

    if (req.method === 'POST' && p === '/api/profile') {
      if (body.name !== undefined) { const n = String(body.name).trim().slice(0, 40); if (n) me.name = n; }
      if (body.bio !== undefined) me.bio = String(body.bio).slice(0, 200);
      saveDb();
      return send(res, 200, { user: pub(me) });
    }

    // ---- смена пароля ----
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

    // ---- сообщения ----
    if (req.method === 'GET' && p === '/api/messages') {
      const dialogs = {};
      for (const msg of db.messages) {
        if (msg.from !== me.login && msg.to !== me.login) continue;
        const partner = msg.from === me.login ? msg.to : msg.from;
        if (!dialogs[partner] || dialogs[partner].time < msg.time)
          dialogs[partner] = { partner, text: msg.text, time: msg.time, fromMe: msg.from === me.login };
      }
      const list = Object.values(dialogs).sort((a, b) => b.time - a.time).map(d => {
        const pi = findUser(d.partner);
        return { ...d, partnerInfo: pi ? pub(pi) : { name: d.partner, login: d.partner, verified: false, avatar: '' } };
      });
      return send(res, 200, { dialogs: list });
    }

    if (req.method === 'GET' && (m = p.match(/^\/api\/messages\/(.+)$/))) {
      const partner = decodeURIComponent(m[1]);
      const msgs = db.messages
        .filter(x => (x.from === me.login && x.to === partner) || (x.from === partner && x.to === me.login))
        .sort((a, b) => a.time - b.time)
        .map(x => ({ from: x.from, text: x.text, time: x.time, fromMe: x.from === me.login }));
      return send(res, 200, { messages: msgs });
    }

    if (req.method === 'POST' && p === '/api/messages') {
      const to = String(body.to || '').trim();
      const text = String(body.text || '').trim().slice(0, 1000);
      const target = findUser(to);
      if (!target) return send(res, 404, { error: 'Пользователь не найден' });
      if (!text) return send(res, 400, { error: 'Пустое сообщение' });
      db.messages.push({ id: uid(), from: me.login, to: target.login, text, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }

    // ---- админка ----
    if (p.startsWith('/api/admin/')) {
      if (!me.admin) return send(res, 403, { error: 'Только для администратора' });

      if (req.method === 'GET' && p === '/api/admin/users') {
        return send(res, 200, { users: db.users.map(x => ({ ...pub(x), banned: !!x.banned, itIsMe: x.login === me.login })) });
      }

      const target = findUser(String(body.login || ''));

      if (req.method === 'POST' && p === '/api/admin/ban') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя забанить самого себя' });
        target.banned = !target.banned;
        saveDb();
        return send(res, 200, { banned: target.banned });
      }

      if (req.method === 'POST' && p === '/api/admin/verify') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        target.verified = !target.verified;
        saveDb();
        return send(res, 200, { verified: target.verified });
      }

      if (req.method === 'POST' && p === '/api/admin/delete') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя удалить самого себя' });
        db.users = db.users.filter(x => x.login !== target.login);
        db.posts = db.posts.filter(x => x.author !== target.login);
        db.stories = db.stories.filter(x => x.author !== target.login);
        db.messages = db.messages.filter(x => x.from !== target.login && x.to !== target.login);
        for (const post of db.posts) {
          post.likes = post.likes.filter(l => l !== target.login);
          post.comments = post.comments.filter(c => c.author !== target.login);
        }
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
ensureStartUsers(true);
server.listen(PORT, '0.0.0.0', () => console.log('Интбук запущен: http://localhost:' + PORT));
