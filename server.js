const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");
const session = require("express-session");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

const rooms = new Map();
const sessions = new Map();
const otpStore = new Map();
const blockedPhones = new Map();

app.use(express.json());

app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex"),
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "strict",
    secure: false,
    maxAge: 30 * 60 * 1000
  }
}));

function requireAdmin(req, res, next) {
  if (req.session && req.session.isAdmin) return next();
  return res.status(401).json({ error: "دسترسی غیرمجاز" });
}

// Admin login
app.post("/admin/login", (req, res) => {
  const password = String(req.body.password || "");
  const savedPassword = process.env.ADMIN_PASSWORD || "";

  if (!savedPassword || password !== savedPassword) {
    return res.status(401).json({
      ok: false,
      error: "رمز اشتباه است"
    });
  }

  req.session.isAdmin = true;
  res.json({ ok: true });
});

app.get("/admin/check", requireAdmin, (req, res) => {
  res.json({ ok: true });
});

app.post("/admin/logout", requireAdmin, (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// Block user
app.post("/admin/users/:socketId/block", requireAdmin, async (req, res) => {
  const socket = io.sockets.sockets.get(req.params.socketId);

  if (!socket || !socket.data.user) {
    return res.status(404).json({ error: "کاربر پیدا نشد" });
  }

  const phone = socket.data.user.phone;

  blockedPhones.set(phone, {
    name: socket.data.user.name,
    date: Date.now()
  });

  // Disconnect all active connections for this phone
  const connectedSockets = await io.fetchSockets();

  for (const s of connectedSockets) {
    if (s.data.user?.phone === phone) {
      s.disconnect(true);
    }
  }

  res.json({ ok: true, message: "کاربر مسدود شد" });
});

// Unblock user
app.post("/admin/users/:phone/unblock", requireAdmin, (req, res) => {
  const phone = req.params.phone;

  if (!blockedPhones.has(phone)) {
    return res.status(404).json({
      error: "کاربر مسدودشده پیدا نشد"
    });
  }

  blockedPhones.delete(phone);

  res.json({
    ok: true,
    message: "مسدودی برداشته شد"
  });
});

// List blocked users
app.get("/admin/blocked", requireAdmin, (req, res) => {
  const users = [...blockedPhones.entries()].map(([phone, info]) => ({
    phone,
    name: info.name,
    date: info.date
  }));

  res.json({ ok: true, users });
});

// Disconnect user
app.post("/admin/users/:socketId/disconnect", requireAdmin, (req, res) => {
  const socket = io.sockets.sockets.get(req.params.socketId);

  if (!socket) {
    return res.status(404).json({ error: "کاربر پیدا نشد" });
  }

  socket.disconnect(true);

  res.json({ ok: true });
});

// Online users
app.get("/admin/users", requireAdmin, (req, res) => {
  const users = [...sessions.entries()].map(([socketId, user]) => {
    const socket = io.sockets.sockets.get(socketId);

    const room = socket?.data.roomCode
      ? rooms.get(socket.data.roomCode)
      : null;

    return {
      id: socketId.slice(0, 8),
      socketId,
      name: user.name,
      roomCode: room ? room.code : null,
      roomTitle: room ? room.title : null
    };
  });

  res.json({ ok: true, users });
});

// Statistics
app.get("/admin/stats", requireAdmin, (req, res) => {
  const roomList = [...rooms.values()];

  res.json({
    onlineUsers: sessions.size,
    activeRooms: roomList.length,
    totalPlayers: roomList.reduce(
      (sum, room) => sum + room.players.size, 0
    ),
    runningGames: roomList.filter(
      room => room.phase !== "lobby"
    ).length
  });
});

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (_, res) => {
  res.json({ ok: true, app: "Mafia Best" });
});

// Helpers
function normalizeIranPhone(input) {
  let p = String(input || "").replace(/[\s-]/g, "");

  if (p.startsWith("+98")) {
    p = "0" + p.slice(3);
  } else if (p.startsWith("0098")) {
    p = "0" + p.slice(4);
  }

  if (!/^09\d{9}$/.test(p)) return null;

  return p;
}

function safeUser(socket) {
  return socket.data.user || null;
}

function roomView(room) {
  return {
    code: room.code,
    title: room.title,
    isPrivate: room.isPrivate,
    hostId: room.hostId,
    phase: room.phase,
    players: [...room.players.values()].map(p => ({
      id: p.id,
      name: p.name,
      alive: p.alive,
      isHost: p.id === room.hostId
    }))
  };
}

function emitRoom(room) {
  io.to(room.code).emit("room:update", roomView(room));

  io.emit("rooms:update",
    [...rooms.values()]
      .filter(r => !r.isPrivate && r.phase === "lobby")
      .map(r => ({
        code: r.code,
        title: r.title,
        playersCount: r.players.size,
        capacity: 20,
        phase: r.phase
      }))
  );
}

function makeCode() {
  return crypto.randomBytes(3).toString("hex").toUpperCase();
}

function getRoomFor(socket) {
  const code = socket.data.roomCode;
  return code ? rooms.get(code) : null;
}

function leaveRoom(socket) {
  const room = getRoomFor(socket);

  if (!room) return;

  room.players.delete(socket.id);
  socket.leave(room.code);
  socket.data.roomCode = null;

  if (!room.players.size) {
    rooms.delete(room.code);
  } else {
    if (room.hostId === socket.id) {
      room.hostId = room.players.keys().next().value;
    }

    emitRoom(room);
  }
}

// Socket connections
io.on("connection", socket => {

  // Request OTP
  socket.on("auth:request", ({ phone } = {}, cb = () => {}) => {
    const normalized = normalizeIranPhone(phone);

    if (!normalized) {
      return cb({
        ok: false,
        error: "شماره باید موبایل ایران باشد؛ مثل 09123456789"
      });
    }

    if (blockedPhones.has(normalized)) {
      return cb({
        ok: false,
        error: "حساب شما توسط مدیر مسدود شده است."
      });
    }

    const code = String(
      Math.floor(10000 + Math.random() * 90000)
    );

    otpStore.set(normalized, {
      code,
      expires: Date.now() + 3 * 60 * 1000
    });

    cb({
      ok: true,
      demoCode: code,
      message: "کد آزمایشی صادر شد."
    });
  });

  // Verify OTP
  socket.on("auth:verify", ({ phone, code, nickname } = {}, cb = () => {}) => {
    const normalized = normalizeIranPhone(phone);

    if (normalized && blockedPhones.has(normalized)) {
      return cb({
        ok: false,
        error: "حساب شما توسط مدیر مسدود شده است."
      });
    }

    const entry = normalized && otpStore.get(normalized);

    if (
      !entry ||
      entry.expires < Date.now() ||
      entry.code !== String(code || "")
    ) {
      return cb({
        ok: false,
        error: "کد تأیید اشتباه است یا منقضی شده."
      });
    }

    const name = String(nickname || "").trim().slice(0, 20);

    if (name.length < 2) {
      return cb({
        ok: false,
        error: "نام مستعار باید حداقل ۲ حرف باشد."
      });
    }

    otpStore.delete(normalized);

    socket.data.user = {
      phone: normalized,
      name
    };

    sessions.set(socket.id, socket.data.user);

    cb({
      ok: true,
      user: { name }
    });
  });

  // List rooms
  socket.on("rooms:list", (_, cb = () => {}) => {
    cb(
      [...rooms.values()]
        .filter(r => !r.isPrivate && r.phase === "lobby")
        .map(roomView)
    );
  });

  // Create room
  socket.on("room:create", ({ title, isPrivate, password } = {}, cb = () => {}) => {
    const user = safeUser(socket);

    if (!user) {
      return cb({ ok: false, error: "ابتدا وارد حساب شوید." });
    }

    leaveRoom(socket);

    let code = makeCode();

    while (rooms.has(code)) {
      code = makeCode();
    }

    const room = {
      code,
      title: String(title || "اتاق مافیا").trim().slice(0, 30),
      isPrivate: !!isPrivate,
      password: isPrivate ? String(password || "").slice(0, 20) : null,
      hostId: socket.id,
      players: new Map(),
      phase: "lobby",
      roles: {},
      votes: {}
    };

    room.players.set(socket.id, {
      id: socket.id,
      name: user.name,
      alive: true
    });

    rooms.set(code, room);

    socket.join(code);
    socket.data.roomCode = code;

    cb({ ok: true, room: roomView(room) });

    emitRoom(room);
  });

  // Join room
  socket.on("room:join", ({ code, password } = {}, cb = () => {}) => {
    const user = safeUser(socket);

    if (!user) {
      return cb({ ok: false, error: "ابتدا وارد حساب شوید." });
    }

    const room = rooms.get(String(code || "").toUpperCase());

    if (!room) {
      return cb({ ok: false, error: "اتاق پیدا نشد." });
    }

    if (room.phase !== "lobby") {
      return cb({ ok: false, error: "بازی شروع شده است." });
    }

    if (
      room.isPrivate &&
      room.password !== String(password || "")
    ) {
      return cb({ ok: false, error: "رمز اتاق اشتباه است." });
    }

    if (room.players.size >= 20) {
      return cb({ ok: false, error: "ظرفیت اتاق تکمیل است." });
    }

    leaveRoom(socket);

    room.players.set(socket.id, {
      id: socket.id,
      name: user.name,
      alive: true
    });

    socket.join(room.code);
    socket.data.roomCode = room.code;

    cb({ ok: true, room: roomView(room) });

    emitRoom(room);
  });

  // Start game
  socket.on("game:start", (_, cb = () => {}) => {
    const room = getRoomFor(socket);

    if (!room || room.hostId !== socket.id) {
      return cb({
        ok: false,
        error: "فقط گاد می‌تواند بازی را شروع کند."
      });
    }

    const players = [...room.players.values()];

    if (players.length < 5) {
      return cb({
        ok: false,
        error: "برای شروع حداقل ۵ بازیکن لازم است."
      });
    }

    const shuffled = [...players].sort(() => Math.random() - 0.5);

    const mafiaCount = Math.max(
      1,
      Math.floor(players.length / 4)
    );

    const assignments = shuffled.map((p, i) => ({
      id: p.id,
      role:
        i < mafiaCount
          ? "مافیا"
          : i === mafiaCount
          ? "کارآگاه"
          : i === mafiaCount + 1
          ? "دکتر"
          : "شهروند"
    }));

    room.roles = Object.fromEntries(
      assignments.map(a => [a.id, a.role])
    );

    room.phase = "night";

    for (const a of assignments) {
      io.to(a.id).emit("game:role", { role: a.role });
    }

    io.to(room.code).emit("game:phase", {
      phase: "night",
      message: "شب شد؛ نقش خود را فقط خودت می‌بینی."
    });

    emitRoom(room);

    cb({ ok: true });
  });

  // Vote
  socket.on("game:vote", ({ targetId } = {}, cb = () => {}) => {
    const room = getRoomFor(socket);

    if (!room || room.phase !== "day") {
      return cb({
        ok: false,
        error: "رأی‌گیری روز در دسترس نیست."
      });
    }

    if (!room.players.get(socket.id)?.alive) {
      return cb({
        ok: false,
        error: "بازیکن حذف‌شده نمی‌تواند رأی دهد."
      });
    }

    if (!room.players.has(targetId) || targetId === socket.id) {
      return cb({
        ok: false,
        error: "انتخاب نامعتبر است."
      });
    }

    room.votes[socket.id] = targetId;

    io.to(room.code).emit("game:voteCount", {
      count: Object.keys(room.votes).length,
      total: [...room.players.values()].filter(p => p.alive).length
    });

    cb({ ok: true });
  });

  // Day
  socket.on("game:day", (_, cb = () => {}) => {
    const room = getRoomFor(socket);

    if (
      !room ||
      room.hostId !== socket.id ||
      room.phase === "lobby"
    ) {
      return cb({
        ok: false,
        error: "دستور نامعتبر است."
      });
    }

    room.phase = "day";
    room.votes = {};

    io.to(room.code).emit("game:phase", {
      phase: "day",
      message: "روز شد؛ گفت‌وگو و رأی‌گیری آغاز شد."
    });

    emitRoom(room);

    cb({ ok: true });
  });

  // Leave room
  socket.on("room:leave", () => {
    leaveRoom(socket);
  });

  // Disconnect
  socket.on("disconnect", () => {
    leaveRoom(socket);
    sessions.delete(socket.id);
  });

});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Mafia Best running on http://localhost:${PORT}`);
});
