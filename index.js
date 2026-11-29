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

const MAX_VIDEO_B64 = Math.floor(300 * 1024 * 1024 * 1.4);
const BODY_LIMIT = 500 * 1024 * 1024;

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const uid = () => crypto.randomBytes(8).toString('hex');

const START_USERS = [
  { name: 'Тимофей', login: 'Tim',   password: 'Px+j812ba1', admin: true,  verified: true  },
  { name: 'Юлия',    login: 'yulia', password: '2014',       admin: false, verified: false },
  { name: 'Антон',   login: 'tosha', password: 'Kilka',      admin: false, verified: false },
];

let db = { users: , posts: , stories: , messages: , groups: , tokens: {} };

function loadDb() {
  try {
    const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = {
      users: Array.isArray(data.users) ? data.users : ,
      posts: Array.isArray(data.posts) ? data.posts : ,
      stories: Array.isArray(data.stories) ? data.stories : ,
      messages: Array.isArray(data.messages) ? data.messages : ,
      groups: Array.isArray(data.groups) ? data.groups : ,
      tokens: (data.tokens && typeof data.tokens === 'object') ? data.tokens : {}
    };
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
    if (!Array.isArray(g.admins)) g.admins = ;
    if (!Array.isArray(g.members)) g.members = ;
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
  const isGroupAdmin = me ? (g.admins || ).includes(me.login) : false;
  return { id: g.id, type: g.type || 'group', name: g.name, description: g.description || '',
           owner: g.owner, admins: g.admins || , avatar: g.avatar || '', verified: !!g.verified, blocked: !!g.blocked,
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
    const chunks = ;
    let size = 0;
    let dead = false;
    req.on('data', c => {
      if (dead) return;
      size += c.length;
      if (size > BODY_LIMIT) { dead = true; req.destroy(); resolve({}); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (dead) return;
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { resolve({}); }
    });
    req.on('error', () => { if (!dead) resolve({}); });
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

function checkMedia(dataUrl, prefix, maxLen) {
  return typeof dataUrl === 'string' && dataUrl.startsWith(prefix) && dataUrl.length <= maxLen;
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
      if (!/^[A-Za-z0-9_]{3,20}\$/.test(login)) return send(res, 400, { error: 'Логин: 3–20 символов, латиница, цифры и _' });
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
      const g = { id: uid(), type, name, description, owner: me.login, admins: , avatar: '',
                  verified: false, blocked: false, members: [me.login], createdAt: Date.now() };
      db.groups.push(g);
      saveDb();
      return send(res, 200, { group: groupView(g, me) });
    }

    if (req.method === 'POST' && p === '/api/post') {
      const text = String(body.text || '').trim();
      const photo = checkMedia(body.photo, 'data:image/', MAX_VIDEO_B64) ? body.photo : '';
      const video = checkMedia(body.video, 'data:video/', MAX_VIDEO_B64) ? body.video : '';
      const groupId = String(body.groupId || '').trim();
      if (!text && !photo && !video) return send(res, 400, { error: 'Пустой пост' });
      if (groupId) {
        const g = findGroup(groupId);
        if (!g || !g.members.includes(me.login) && g.type !== 'channel')
          return send(res, 403, { error: 'Нет прав на публикацию' });
      }
      const post = { id: uid(), author: me.login, groupId, text, photo, video,
                    time: Date.now(), likes: , comments:  };
      db.posts.push(post);
      saveDb();
      return send(res, 200, { post: postView(post, me) });
    }

    if (req.method === 'POST' && p === '/api/like') {
      const id = String(body.id || '').trim();
      const post = db.posts.find(x => x.id === id);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const idx = post.likes.indexOf(me.login);
      if (idx === -1) post.likes.push(me.login);
      else post.likes.splice(idx, 1);
      saveDb();
      return send(res, 200, { likes: post.likes.length, likedByMe: idx === -1 });
    }

    if (req.method === 'POST' && p === '/api/comment') {
      const id = String(body.id || '').trim();
      const text = String(body.text || '').trim();
      if (!text) return send(res, 400, { error: 'Пустой комментарий' });
      const post = db.posts.find(x => x.id === id);
      if (!post) return send(res, 404, { error: 'Пост не найден' });
      const c = { id: uid(), author: me.login, text, time: Date.now() };
      post.comments.push(c);
      saveDb();
      return send(res, 200, { comment: { id: c.id, author: pub(me), text: c.text, time: c.time } });
    }

    if (req.method === 'POST' && p === '/api/delete') {
      const id = String(body.id || '').trim();
      const type = body.type || 'post';
      if (type === 'post') {
        const post = db.posts.find(x => x.id === id);
        if (!post) return send(res, 404, { error: 'Пост не найден' });
        const g = post.groupId ? findGroup(post.groupId) : null;
        const isOwner = !!(g && g.owner === me.login);
        const isAdmin = !!(g && g.admins.includes(me.login));
        if (post.author !== me.login && !me.admin && !isOwner && !isAdmin)
          return send(res, 403, { error: 'Нет прав на удаление' });
        db.posts = db.posts.filter(x => x.id !== id);
      } else if (type === 'comment') {
        const idParts = id.split(':'); // format: postId:commentId
        if (idParts.length !== 2) return send(res, 400, { error: 'Неверный ID комментария' });
        const post = db.posts.find(x => x.id === idParts);
        if (!post) return send(res, 404, { error: 'Пост не найден' });
        const cIdx = post.comments.findIndex(c => c.id === idParts); [1](https://dev.to/uploadcare_org/how-to-upload-files-using-javascript-2759)
        if (cIdx === -1) return send(res, 404, { error: 'Комментарий не найден' });
        const c = post.comments[cIdx];
        const g = post.groupId ? findGroup(post.groupId) : null;
        const isOwner = !!(g && g.owner === me.login);
        const isAdmin = !!(g && g.admins.includes(me.login);
        if (c.author !== me.login && !me.admin && !isOwner && !isAdmin)
          return send(res, 403, { error: 'Нет прав на удаление' });
        post.comments.splice(cIdx, 1);
      } else if (type === 'story') {
        const story = db.stories.find(x => x.id === id);
        if (!story) return send(res, 404, { error: 'История не найдена' });
        if (story.author !== me.login && !me.admin)
          return send(res, 403, { error: 'Нет прав на удаление' });
        db.stories = db.stories.filter(x => x.id !== id);
      }
      saveDb();
      return send(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/story') {
      const text = String(body.text || '').trim();
      const photo = checkMedia(body.photo, 'data:image/', MAX_VIDEO_B64) ? body.photo : '';
      const gradient = String(body.gradient || '1').slice(0, 1);
      if (!text && !photo) return send(res, 400, { error: 'Пустая история' });
      const s = { id: uid(), author: me.login, text, photo, gradient, time: Date.now() };
      db.stories.push(s);
      saveDb();
      return send(res, 200, { story: { id: s.id, author: pub(me), text: s.text, photo: s.photo, gradient: s.gradient, time: s.time } });
    }

    send(res, 404, { error: 'Не найдено' });
  } catch (e) {
    console.error('Ошибка сервера:', e);
    send(res, 500, { error: 'Внутренняя ошибка сервера' });
  }
});

loadDb();
ensureStartUsers();
server.listen(PORT, () => {
  console.log(`Интбук запущен: http://localhost:\${PORT}`);
});
