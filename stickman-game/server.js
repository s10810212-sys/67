const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

// === Upstash 永久雲端存檔設定 ===
const UPSTASH_URL = process.env.UPSTASH_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_TOKEN;

let db = {
  users: { 'A01': { pass: '82323', role: 'author' } },
  admins: [],
  banned: []
};

async function initDB() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const res = await fetch(`${UPSTASH_URL}/get/stickman_db`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
    });
    const data = await res.json();
    if (data.result) {
      db = JSON.parse(data.result);
    } else {
      await saveDB();
    }
    console.log('✅ 已成功連線至 Upstash 永久雲端資料庫！');
  } catch (e) {
    console.log('讀取資料庫失敗:', e);
  }
}

async function saveDB() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    await fetch(`${UPSTASH_URL}/set/stickman_db`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
      body: JSON.stringify(db)
    });
  } catch (e) {
    console.log('寫入資料庫失敗:', e);
  }
}

function genUniqueId() {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const all = [];
  for (let l of letters) {
    for (let n = 1; n <= 99; n++) {
      const id = l + String(n).padStart(2, '0');
      if (!db.users[id]) all.push(id);
    }
  }
  return all.length ? all[Math.floor(Math.random() * all.length)] : null;
}

function genUniquePass() {
  const used = new Set(Object.values(db.users).map(u => u.pass));
  for (let i = 0; i < 10000; i++) {
    const p = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    if (!used.has(p)) return p;
  }
  return null;
}

const queues = { '1v1': [], '2v2': [], '3v3': [] };
const modeCap = { '1v1': 2, '2v2': 4, '3v3': 6 };
const rooms = {};
const onlineSockets = {};

io.on('connection', (socket) => {
  socket.on('register', async () => {
    const id = genUniqueId();
    const pass = genUniquePass();
    if (!id || !pass) return socket.emit('authRes', { ok: false, msg: '伺服器帳號已滿' });
    db.users[id] = { pass, role: 'player' };
    await saveDB();
    socket.emit('authRes', { ok: true, isNew: true, id, pass, role: 'player' });
  });

  socket.on('login', ({ id, pass }) => {
    id = (id || '').toUpperCase().trim();
    if (db.banned.includes(id)) {
      return socket.emit('authRes', { ok: false, msg: `編號 ${id} 已被封鎖，無法登入！` });
    }
    const user = db.users[id];
    if (!user || user.pass !== pass) {
      return socket.emit('authRes', { ok: false, msg: '編號或密碼錯誤' });
    }
    const role = id === 'A01' ? 'author' : (db.admins.includes(id) ? 'admin' : 'player');
    socket.userId = id;
    socket.role = role;
    onlineSockets[id] = socket;
    socket.emit('authRes', {
      ok: true, id, role,
      panelData: role !== 'player' ? { admins: db.admins, banned: db.banned } : null
    });
  });

  socket.on('banUser', async (targetId) => {
    if (socket.role !== 'author' && socket.role !== 'admin') return;
    targetId = (targetId || '').toUpperCase().trim();
    if (targetId === 'A01') return socket.emit('panelMsg', '權限不足：無法 BAN 作者 A01！');
    if (!db.users[targetId]) return socket.emit('panelMsg', `查無編號 ${targetId}`);
    if (!db.banned.includes(targetId)) {
      db.banned.push(targetId);
      db.admins = db.admins.filter(a => a !== targetId);
      await saveDB();
    }
    if (onlineSockets[targetId]) {
      onlineSockets[targetId].emit('kicked', '您已被管理團隊封鎖帳號！');
      onlineSockets[targetId].disconnect();
    }
    socket.emit('panelUpdate', { admins: db.admins, banned: db.banned, msg: `已永久封鎖 ${targetId}` });
  });

  socket.on('unbanUser', async (targetId) => {
    if (socket.role !== 'author') return;
    targetId = (targetId || '').toUpperCase().trim();
    db.banned = db.banned.filter(b => b !== targetId);
    await saveDB();
    socket.emit('panelUpdate', { admins: db.admins, banned: db.banned, msg: `已解除封鎖 ${targetId}` });
  });

  socket.on('toggleAdmin', async (targetId) => {
    if (socket.role !== 'author') return;
    targetId = (targetId || '').toUpperCase().trim();
    if (targetId === 'A01' || !db.users[targetId]) return socket.emit('panelMsg', '無效的玩家編號');
    if (db.admins.includes(targetId)) {
      db.admins = db.admins.filter(a => a !== targetId);
      await saveDB();
      socket.emit('panelUpdate', { admins: db.admins, banned: db.banned, msg: `已卸任管理員 ${targetId}` });
    } else {
      if (db.admins.length >= 5) return socket.emit('panelMsg', '管理員已達 5 位上限，請先卸任其他管理員！');
      db.admins.push(targetId);
      await saveDB();
      socket.emit('panelUpdate', { admins: db.admins, banned: db.banned, msg: `已永久任命 ${targetId} 為管理員` });
    }
  });

  socket.on('joinQueue', ({ mode }) => {
    if (!socket.userId || !queues[mode]) return;
    queues[mode].push(socket);
    const needed = modeCap[mode];
    io.to(socket.id).emit('queueStatus', { current: queues[mode].length, needed });
    if (queues[mode].length >= needed) {
      const matched = queues[mode].splice(0, needed);
      const roomId = `room_${Date.now()}`;
      rooms[roomId] = { id: roomId, mode, players: {} };
      matched.forEach((s, i) => {
        const team = i % 2 === 0 ? 'RED' : 'BLUE';
        s.join(roomId);
        s.roomId = roomId;
        rooms[roomId].players[s.id] = {
          id: s.id, nickname: s.userId, team,
          x: team === 'RED' ? 240 : 2820, y: 300, hp: 100, weapon: 'AK47'
        };
      });
      io.to(roomId).emit('matchStart', rooms[roomId]);
    }
  });

  socket.on('playerUpdate', (st) => {
    if (socket.roomId) socket.to(socket.roomId).emit('remotePlayerUpdate', { id: socket.id, ...st });
  });
  socket.on('shoot', (d) => {
    if (socket.roomId) socket.to(socket.roomId).emit('remoteShoot', { ownerId: socket.id, ...d });
  });
  socket.on('throwGrenade', (d) => {
    if (socket.roomId) socket.to(socket.roomId).emit('remoteGrenade', { ownerId: socket.id, ...d });
  });

  socket.on('disconnect', () => {
    if (socket.userId) delete onlineSockets[socket.userId];
    Object.keys(queues).forEach(m => queues[m] = queues[m].filter(s => s.id !== socket.id));
    if (socket.roomId && rooms[socket.roomId]) {
      delete rooms[socket.roomId].players[socket.id];
      io.to(socket.roomId).emit('playerLeft', socket.id);
    }
  });
});

initDB().then(() => {
  server.listen(process.env.PORT || 3000, () => console.log('伺服器已啟動於 Port 3000'));
});
