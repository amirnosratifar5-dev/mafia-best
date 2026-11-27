const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;
const rooms = new Map();
const sessions = new Map(); // demo only; use a database in production
const otpStore = new Map();

app.use(express.static(path.join(__dirname, "public")));
app.get("/health", (_, res) => res.json({ ok: true, app: "Mafia Best" }));

function normalizeIranPhone(input) {
  let p = String(input || "").replace(/[\\s-]/g, "");
  if (p.startsWith("+98")) p = "0" + p.slice(3);
  else if (p.startsWith("0098")) p = "0" + p.slice(4);
  if (!/^09\d{9}$/.test(p)) return null;
  return p;
}
function safeUser(socket) { return socket.data.user || null; }
function roomView(room) {
  return {
    code: room.code, title: room.title, isPrivate: room.isPrivate,
    hostId: room.hostId, phase: room.phase, players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, alive: p.alive, isHost: p.id === room.hostId
    }))
  };
}
function emitRoom(room) { io.to(room.code).emit("room:update", roomView(room)); }
function makeCode() { return crypto.randomBytes(3).toString("hex").toUpperCase(); }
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
  if (!room.players.size) rooms.delete(room.code);
  else {
    if (room.hostId === socket.id) room.hostId = room.players.keys().next().value;
    emitRoom(room);
  }
}

io.on("connection", socket => {
  socket.on("auth:request", ({ phone } = {}, cb = () => {}) => {
    const normalized = normalizeIranPhone(phone);
    if (!normalized) return cb({ ok: false, error: "شماره باید موبایل ایران باشد؛ مثل 09123456789" });
    const code = String(Math.floor(10000 + Math.random() * 90000));
    otpStore.set(normalized, { code, expires: Date.now() + 3 * 60 * 1000 });
    // Development mode: return the code on screen. Never do this in production.
    cb({ ok: true, demoCode: code, message: "کد آزمایشی صادر شد؛ برای انتشار باید درگاه پیامک وصل شود." });
  });

  socket.on("auth:verify", ({ phone, code, nickname } = {}, cb = () => {}) => {
    const normalized = normalizeIranPhone(phone);
    const entry = normalized && otpStore.get(normalized);
    if (!entry || entry.expires < Date.now() || entry.code !== String(code || "")) {
      return cb({ ok: false, error: "کد تأیید اشتباه است یا منقضی شده." });
    }
    otpStore.delete(normalized);
    const name = String(nickname || "").trim().slice(0, 20);
    if (name.length < 2) return cb({ ok: false, error: "نام مستعار باید حداقل ۲ حرف باشد." });
    socket.data.user = { phone: normalized, name };
    sessions.set(socket.id, socket.data.user);
    cb({ ok: true, user: { name } });
  });

  socket.on("rooms:list", (_, cb = () => {}) => {
    cb([...rooms.values()].filter(r => !r.isPrivate && r.phase === "lobby").map(roomView));
  });

  socket.on("room:create", ({ title, isPrivate, password } = {}, cb = () => {}) => {
    const user = safeUser(socket);
    if (!user) return cb({ ok: false, error: "ابتدا وارد حساب شوید." });
    leaveRoom(socket);
    let code = makeCode();
    while (rooms.has(code)) code = makeCode();
    const room = {
      code, title: String(title || "اتاق مافیا").trim().slice(0, 30),
      isPrivate: !!isPrivate, password: isPrivate ? String(password || "").slice(0, 20) : null,
      hostId: socket.id, players: new Map(), phase: "lobby", roles: {}, votes: {}
    };
    room.players.set(socket.id, { id: socket.id, name: user.name, alive: true });
    rooms.set(code, room);
    socket.join(code); socket.data.roomCode = code;
    cb({ ok: true, room: roomView(room) }); emitRoom(room);
  });

  socket.on("room:join", ({ code, password } = {}, cb = () => {}) => {
    const user = safeUser(socket);
    if (!user) return cb({ ok: false, error: "ابتدا وارد حساب شوید." });
    const room = rooms.get(String(code || "").toUpperCase());
    if (!room) return cb({ ok: false, error: "اتاق پیدا نشد." });
    if (room.phase !== "lobby") return cb({ ok: false, error: "بازی شروع شده است." });
    if (room.isPrivate && room.password !== String(password || "")) return cb({ ok: false, error: "رمز اتاق اشتباه است." });
    if (room.players.size >= 20) return cb({ ok: false, error: "ظرفیت اتاق تکمیل است." });
    leaveRoom(socket);
    room.players.set(socket.id, { id: socket.id, name: user.name, alive: true });
    socket.join(room.code); socket.data.roomCode = room.code;
    cb({ ok: true, room: roomView(room) }); emitRoom(room);
  });

  socket.on("game:start", (_, cb = () => {}) => {
    const room = getRoomFor(socket);
    if (!room || room.hostId !== socket.id) return cb({ ok: false, error: "فقط گاد می‌تواند بازی را شروع کند." });
    const players = [...room.players.values()];
    if (players.length < 5) return cb({ ok: false, error: "برای شروع حداقل ۵ بازیکن لازم است." });
    const shuffled = [...players].sort(() => Math.random() - 0.5);
    const mafiaCount = Math.max(1, Math.floor(players.length / 4));
    const assignments = shuffled.map((p, i) => ({
      id: p.id, role: i < mafiaCount ? "مافیا" : (i === mafiaCount ? "کارآگاه" : i === mafiaCount + 1 ? "دکتر" : "شهروند")
    }));
    room.roles = Object.fromEntries(assignments.map(a => [a.id, a.role]));
    room.phase = "night";
    for (const a of assignments) io.to(a.id).emit("game:role", { role: a.role });
    io.to(room.code).emit("game:phase", { phase: "night", message: "شب شد؛ نقش خود را فقط خودت می‌بینی." });
    emitRoom(room); cb({ ok: true });
  });

  socket.on("game:vote", ({ targetId } = {}, cb = () => {}) => {
    const room = getRoomFor(socket);
    if (!room || room.phase !== "day") return cb({ ok: false, error: "رأی‌گیری روز در دسترس نیست." });
    if (!room.players.get(socket.id)?.alive) return cb({ ok: false, error: "بازیکن حذف‌شده نمی‌تواند رأی دهد." });
    if (!room.players.has(targetId) || targetId === socket.id) return cb({ ok: false, error: "انتخاب نامعتبر است." });
    room.votes[socket.id] = targetId;
    io.to(room.code).emit("game:voteCount", { count: Object.keys(room.votes).length, total: [...room.players.values()].filter(p => p.alive).length });
    cb({ ok: true });
  });

  socket.on("game:day", (_, cb = () => {}) => {
    const room = getRoomFor(socket);
    if (!room || room.hostId !== socket.id || room.phase === "lobby") return cb({ ok: false, error: "دستور نامعتبر است." });
    room.phase = "day"; room.votes = {};
    io.to(room.code).emit("game:phase", { phase: "day", message: "روز شد؛ گفت‌وگو و رأی‌گیری آغاز شد." });
    emitRoom(room); cb({ ok: true });
  });

  socket.on("room:leave", () => leaveRoom(socket));
  socket.on("disconnect", () => { leaveRoom(socket); sessions.delete(socket.id); });
});

server.listen(PORT, "0.0.0.0", () => console.log(`Mafia Best running on http://localhost:${PORT}`));
