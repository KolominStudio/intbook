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

// Видео до 300 МБ; base64 раздувает файл примерно в 1.4 раза
const MAX_VIDEO_B64 = Math.floor(300 * 1024 * 1024 * 1.4);

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const uid = () => crypto.randomBytes(8).toString('hex');

const START_USERS = [
  { name: 'Тимофей', login: 'Tim',   password: 'Px+j812ba1', admin: true,  verified: true  },
  { name: 'Юлия',    login: 'yulia', password: '2014',       admin: false, verified: false },
  { name: 'Антон',   login: 'tosha', password: 'Kilka',      admin: false, verified: false },
];

let db = { users: [], posts: [], stories: [], messages: [], groups: [], tokens: {}, premiumRequests: [],
           board: { passHash: '', tokens: {}, boards: {} } };

function loadDb() {
  try {
    const data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db = { users: [], posts: [], stories: [], messages: [], groups: [], tokens: {}, premiumRequests: [], ...data };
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
      if (s.admin) u.premium = true;
      if (s.verified) u.verified = true;
      if (typeof u.avatar !== 'string') u.avatar = '';
    }
  }
  // Миграция старых групп: у всех должен быть массив админов
  for (const g of db.groups) {
    if (!Array.isArray(g.admins)) g.admins = [];
    if (!Array.isArray(g.members)) g.members = [];
  }
  if (db.posts.length === 0) {
    const now = Date.now();
    db.posts.push({
      id: uid(), author: 'Tim', groupId: '',
      text: 'Добро пожаловать в Интбук! Здесь можно писать посты, выкладывать истории, видео, создавать группы и каналы.',
      time: now, likes: ['yulia'], photo: '', video: '',
      comments: [{ id: uid(), author: 'yulia', text: 'Отличная соцсеть!', time: now }]
    });
  }
  ensureBoard();
  saveDb();
}

// ---- Доска: личная у каждого аккаунта ----
// Доска = { content: строка-рисунок (dataURL), texts: массив надписей }
function emptyBoard() { return { content: '', texts: [] }; }
function ensureBoard() {
  if (!db.board || typeof db.board !== 'object') db.board = {};
  if (!db.board.passHash) db.board.passHash = sha('kidkod');
  if (!db.board.tokens || typeof db.board.tokens !== 'object') db.board.tokens = {};
  if (!db.board.boards || typeof db.board.boards !== 'object') db.board.boards = {};
  // Миграция старой модели (строка рисунка) в новую
  for (const k of Object.keys(db.board.boards)) {
    const v = db.board.boards[k];
    if (typeof v === 'string') db.board.boards[k] = { content: v, texts: [] };
    else if (!v || typeof v !== 'object') db.board.boards[k] = emptyBoard();
    else { if (typeof v.content !== 'string') v.content = ''; if (!Array.isArray(v.texts)) v.texts = []; }
  }
  // Миграция старой общей доски: рисунок переходит на доску Тимофея
  if (typeof db.board.content === 'string' && db.board.content) {
    if (!db.board.boards.Tim || !db.board.boards.Tim.content) db.board.boards.Tim = { content: db.board.content, texts: [] };
    delete db.board.content;
  }
  ensureSupport();
}

// БАН: аннулировать все токены заблокированного пользователя
function revokeTokensOf(login) {
  for (const t of Object.keys(db.tokens)) {
    if (db.tokens[t] === login) delete db.tokens[t];
  }
}

function activeStories() { return db.stories.filter(s => Date.now() - s.time < DAY); }
function pub(u) { return { name: u.name, login: u.login, verified: !!u.verified, admin: !!u.admin, premium: !!u.premium, isSupport: !!u.isSupport, bio: u.bio || '', avatar: u.avatar || '' }; }
function findUser(login) {
  const l = String(login).toLowerCase();
  return db.users.find(u => u.login.toLowerCase() === l) || null;
}
function findGroup(id) { return db.groups.find(g => g.id === id) || null; }
function isSuperAdmin(user) {
  return user && user.login === 'Tim';
}

// ---- IntBook Premium и аккаунт Поддержки ----
const PREMIUM_WELCOME = 'Здравствуйте! Ваша заявка на подписку принята. Теперь вы премиум пользователь ИнтБук! 🎉';
const PREMIUM_REJECT = 'Здравствуйте! Ваша заявка отклонена. Попробуйте еще раз.';
const PREMIUM_REMOVED = 'Здравствуйте! Ваша подписка IntBook Premium была отключена. Все премиум-возможности больше недоступны. Вы можете подать заявку заново.';
function supportMsg(login, text) {
  db.messages.push({ id: uid(), from: 'support', to: login, text, time: Date.now(), read: false });
}
function ensureSupport() {
  let u = db.users.find(x => x.isSupport || x.login.toLowerCase() === 'support');
  if (!u) {
    u = { id: uid(), name: 'Поддержка', login: 'support', passHash: sha(crypto.randomBytes(16).toString('hex')),
          admin: false, verified: true, banned: false, premium: false, bio: 'Служба поддержки Интбук', avatar: '', isSupport: true, createdAt: Date.now() };
    db.users.push(u);
  } else {
    u.isSupport = true;
    u.verified = true; // галочка Поддержки закреплена навсегда
    if (typeof u.avatar !== 'string') u.avatar = '';
  }
  const tim = db.users.find(x => x.login.toLowerCase() === 'tim');
  if (tim) tim.premium = true;
  if (!Array.isArray(db.premiumRequests)) db.premiumRequests = [];
}

// Доступ к доске: если пароль задан — нужен токен, выданный после верного пароля
function boardUnlocked(req) {
  if (!db.board.passHash) return true;
  const t = req.headers['x-board-token'] || '';
  return !!(t && db.board.tokens[t]);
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
// Лимит тела поднят для видео до 300 МБ в base64
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 5e8) req.destroy(); });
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
function checkMedia(dataUrl, prefix, maxLen) {
  return typeof dataUrl === 'string' && dataUrl.startsWith(prefix) && dataUrl.length <= maxLen;
}
// Видео: некоторые форматы (.avi/.mkv/.wmv) браузер отдаёт как octet-stream — тоже принимаем
function isVideoData(dataUrl) {
  return typeof dataUrl === 'string' &&
    (dataUrl.startsWith('data:video/') || dataUrl.startsWith('data:application/octet-stream')) &&
    dataUrl.length <= MAX_VIDEO_B64;
}
function videoError(video) {
  if (video.length > MAX_VIDEO_B64) return 'Видео слишком большое (до 300 МБ)';
  return 'Не удалось распознать видеофайл';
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

    // БАН: заблокированному пользователю запрещены ВСЕ действия,
    // его токен аннулируется, фронт получит флаг banned и покажет окно бана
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
      // БАН: при входе забаненным — сразу окно бана (фронт видит флаг banned)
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

    // ---- IntBook Premium ----
    if (req.method === 'GET' && p === '/api/premium/status') {
      const asked = db.premiumRequests.some(r => r.login === me.login);
      return send(res, 200, { premium: !!me.premium, requested: asked });
    }
    if (req.method === 'POST' && p === '/api/premium/request') {
      if (me.isSupport) return send(res, 400, { error: 'Поддержка не подаёт заявки' });
      if (me.premium) return send(res, 400, { error: 'У вас уже есть подписка IntBook Premium' });
      if (db.premiumRequests.some(r => r.login === me.login))
        return send(res, 400, { error: 'Ваша заявка уже отправлена' });
      db.premiumRequests.push({ login: me.login, name: me.name, time: Date.now() });
      saveDb();
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/api/premium/disable') {
      me.premium = false;
      saveDb();
      return send(res, 200, { ok: true });
    }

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
      if (photo && !checkMedia(photo, 'data:image/', 900000))
        return send(res, 400, { error: 'Фото слишком большое, попробуйте другое' });
      if (video && !isVideoData(video))
        return send(res, 400, { error: videoError(video) });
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
      if (!photo || !photo.startsWith('data:image/'))
        return send(res, 400, { error: 'Прикрепите фото для истории' });
      if (photo.length > 900000)
        return send(res, 400, { error: 'Фото слишком большое, попробуйте другое' });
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

    // ---- поиск: люди + группы + каналы ----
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

    // ---- Доска: личная у каждого аккаунта ----
    if (p.startsWith('/api/board')) {
      if (req.method === 'POST' && p === '/api/board/unlock') {
        const pass = String(body.password || '');
        if (db.board.passHash && db.board.passHash !== sha(pass))
          return send(res, 403, { error: 'Неверный пароль' });
        const bt = crypto.randomBytes(16).toString('hex');
        db.board.tokens[bt] = me.login;
        saveDb();
        return send(res, 200, { ok: true, boardToken: bt });
      }
      if (!boardUnlocked(req)) return send(res, 403, { error: 'Доска закрыта паролем' });

      if (req.method === 'GET' && p === '/api/board/get') {
        const b = db.board.boards[me.login];
        return send(res, 200, { content: (b && b.content) || '', texts: (b && Array.isArray(b.texts)) ? b.texts : [],
                                protected: !!db.board.passHash });
      }
      if (req.method === 'POST' && p === '/api/board/save') {
        const content = String(body.content || '');
        if (content.length > 3000000) return send(res, 400, { error: 'Рисунок слишком большой' });
        let texts = Array.isArray(body.texts) ? body.texts.slice(0, 200) : [];
        texts = texts.filter(t => t && typeof t === 'object' && typeof t.text === 'string' && t.text.length <= 500)
          .map(t => ({ x: Math.round(+t.x || 0), y: Math.round(+t.y || 0), text: String(t.text),
                       font: String(t.font || 'Arial').slice(0, 40), size: Math.min(300, Math.max(8, Math.round(+t.size || 32))),
                       color: /^#[0-9a-fA-F]{6}$/.test(String(t.color)) ? t.color : '#26262e' }));
        db.board.boards[me.login] = { content, texts };
        saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/board/clear') {
        db.board.boards[me.login] = emptyBoard();
        saveDb();
        return send(res, 200, { ok: true });
      }
    }

    if (req.method === 'GET' && p === '/api/messages') {
      const dialogs = {};
      for (const msg of db.messages) {
        if (msg.from !== me.login && msg.to !== me.login) continue;
        const partner = msg.from === me.login ? msg.to : msg.from;
        const unread = msg.to === me.login && !msg.read ? 1 : 0;
        if (!dialogs[partner]) dialogs[partner] = { partner, text: '', time: 0, fromMe: false, unread: 0 };
        if (dialogs[partner].time <= msg.time) {
          dialogs[partner].text = msg.text;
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
      const partner = decodeURIComponent(m[1]);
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
      if (photo && !checkMedia(photo, 'data:image/', 900000))
        return send(res, 400, { error: 'Фото слишком большое' });
      if (video && !isVideoData(video))
        return send(res, 400, { error: videoError(video) });
      if (audio && !(audio.startsWith('data:audio/') && audio.length < 2000000))
        return send(res, 400, { error: 'Голосовое слишком длинное (до ~1 минуты)' });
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

      // ---- админ-панель: доска ----
      if (req.method === 'GET' && p === '/api/admin/board/password') {
        return send(res, 200, { hasPassword: !!db.board.passHash });
      }
      if (req.method === 'POST' && p === '/api/admin/board/password') {
        const pass = String(body.password || '').trim();
        if (pass && pass.length < 3) return send(res, 400, { error: 'Пароль минимум 3 символа (или уберите его совсем)' });
        db.board.passHash = pass ? sha(pass) : '';
        db.board.tokens = {}; // сброс всех выданных доступов
        saveDb();
        return send(res, 200, { ok: true, removed: !pass });
      }
      if (req.method === 'GET' && p === '/api/admin/board/list') {
        const list = Object.entries(db.board.boards)
          .filter(([, b]) => b && ((typeof b.content === 'string' && b.content.length > 50) ||
                                   (Array.isArray(b.texts) && b.texts.length > 0)))
          .map(([login, b]) => ({
            login,
            size: (typeof b.content === 'string' ? b.content.length : 0) +
                  (Array.isArray(b.texts) ? b.texts.length * 200 : 0),
            texts: Array.isArray(b.texts) ? b.texts.length : 0
          }))
          .sort((a, b) => b.size - a.size);
        return send(res, 200, { boards: list, hasPassword: !!db.board.passHash });
      }
      if (req.method === 'POST' && p === '/api/admin/board/clear') {
        if (body.login) {
          const l = String(body.login);
          if (!(l in db.board.boards)) return send(res, 404, { error: 'Доска не найдена' });
          db.board.boards[l] = emptyBoard();
        } else {
          db.board.boards = {};
        }
        saveDb();
        return send(res, 200, { ok: true });
      }

      // ---- админ-панель: IntBook Premium ----
      if (req.method === 'GET' && p === '/api/admin/premium/requests') {
        return send(res, 200, { requests: db.premiumRequests.slice().sort((a, b) => b.time - a.time) });
      }
      if (req.method === 'POST' && (p === '/api/admin/premium/approve' || p === '/api/admin/premium/grant')) {
        const t = findUser(String(body.login || ''));
        if (!t) return send(res, 404, { error: 'Пользователь не найден' });
        if (t.isSupport) return send(res, 403, { error: 'Нельзя изменить аккаунт поддержки' });
        db.premiumRequests = db.premiumRequests.filter(r => r.login !== t.login);
        t.premium = true;
        supportMsg(t.login, PREMIUM_WELCOME);
        saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/premium/reject') {
        const t = findUser(String(body.login || ''));
        if (!t) return send(res, 404, { error: 'Пользователь не найден' });
        db.premiumRequests = db.premiumRequests.filter(r => r.login !== t.login);
        supportMsg(t.login, PREMIUM_REJECT);
        saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/premium/revoke') {
        const t = findUser(String(body.login || ''));
        if (!t) return send(res, 404, { error: 'Пользователь не найден' });
        if (t.isSupport) return send(res, 403, { error: 'Нельзя изменить аккаунт поддержки' });
        if (t.login.toLowerCase() === 'tim') return send(res, 403, { error: 'У Тимофея премиум всегда' });
        t.premium = false;
        supportMsg(t.login, PREMIUM_REMOVED);
        saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && p === '/api/admin/support/update') {
        const sup = db.users.find(x => x.isSupport);
        if (!sup) return send(res, 404, { error: 'Аккаунт поддержки не найден' });
        if (typeof body.name === 'string' && body.name.trim()) sup.name = body.name.trim();
        if (typeof body.avatar === 'string' && body.avatar) sup.avatar = body.avatar;
        if (typeof body.login === 'string' && body.login.trim()) {
          const nl = body.login.trim();
          if (nl.toLowerCase() !== sup.login.toLowerCase()) {
            if (findUser(nl)) return send(res, 400, { error: 'Такой логин уже занят' });
            const oldL = sup.login;
            sup.login = nl;
            for (const m2 of db.messages) {
              if (m2.from === oldL) m2.from = nl;
              if (m2.to === oldL) m2.to = nl;
            }
          }
        }
        saveDb();
        return send(res, 200, { ok: true, support: pub(sup) });
      }

      const target = findUser(String(body.login || ''));

      // БАН: при разбане/бане сбрасываем токены — забаненный вылетает сразу
      if (req.method === 'POST' && p === '/api/admin/ban') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя забанить самого себя' });
        if (target.isSupport) return send(res, 403, { error: 'Нельзя изменить аккаунт поддержки' });
        target.banned = !target.banned;
        if (target.banned) revokeTokensOf(target.login);
        saveDb();
        return send(res, 200, { banned: target.banned });
      }

      if (req.method === 'POST' && p === '/api/admin/verify') {
        if (me.login !== 'Tim') return send(res, 403, { error: 'Выдавать галочку может только Тимофей' });
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.isSupport) return send(res, 403, { error: 'Нельзя изменить аккаунт поддержки' });
        target.verified = !target.verified;
        saveDb();
        return send(res, 200, { verified: target.verified });
      }

      if (req.method === 'POST' && p === '/api/admin/delete') {
        if (!target) return send(res, 404, { error: 'Пользователь не найден' });
        if (target.login === me.login) return send(res, 400, { error: 'Нельзя удалить самого себя' });
        if (target.isSupport) return send(res, 403, { error: 'Нельзя изменить аккаунт поддержки' });
        revokeTokensOf(target.login);
        db.users = db.users.filter(x => x.login !== target.login);
        db.posts = db.posts.filter(x => x.author !== target.login);
        db.stories = db.stories.filter(x => x.author !== target.login);
        db.messages = db.messages.filter(x => x.from !== target.login && x.to !== target.login);
        if (db.board && db.board.boards) delete db.board.boards[target.login];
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
ensureBoard();
ensureStartUsers();
server.listen(PORT, '0.0.0.0', () => console.log('Интбук запущен: http://localhost:' + PORT));
