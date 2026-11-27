const socket = io();
const $ = id => document.getElementById(id);
let currentRoom = null, currentUser = null, myRole = null;
function show(id) { ["auth","home","lobby"].forEach(x => $(x).classList.toggle("hidden", x !== id)); }
function msg(id, text) { $(id).textContent = text || ""; }
function call(event, data) { return new Promise(resolve => socket.emit(event, data, resolve)); }

$("sendOtp").onclick = async () => {
  const r = await call("auth:request", { phone: $("phone").value });
  if (!r.ok) return msg("authMsg", r.error);
  $("verifyBox").classList.remove("hidden");
  msg("authMsg", `کد آزمایشی شما: ${r.demoCode}`);
};
$("verify").onclick = async () => {
  const r = await call("auth:verify", { phone: $("phone").value, code: $("otp").value, nickname: $("nickname").value });
  if (!r.ok) return msg("authMsg", r.error);
  currentUser = r.user; $("playerName").textContent = currentUser.name; show("home"); loadRooms();
};
$("privacy").onchange = () => $("roomPass").classList.toggle("hidden", $("privacy").value !== "private");
$("createRoom").onclick = async () => {
  const r = await call("room:create", { title: $("roomTitle").value, isPrivate: $("privacy").value === "private", password: $("roomPass").value });
  if (!r.ok) return msg("globalMsg", r.error); enterRoom(r.room);
};
$("joinRoom").onclick = async () => {
  const r = await call("room:join", { code: $("roomCode").value, password: $("joinPass").value });
  if (!r.ok) return msg("globalMsg", r.error); enterRoom(r.room);
};
async function loadRooms() {
  const list = await call("rooms:list", {});
  $("roomList").innerHTML = "";
  if (!list.length) { $("roomList").textContent = "فعلاً اتاق عمومی فعالی وجود ندارد."; return; }
  list.forEach(room => {
    const div = document.createElement("div"); div.className = "roomitem";
    const span = document.createElement("span"); span.textContent = `${room.title} · ${room.players.length}/20`;
    const btn = document.createElement("button"); btn.textContent = "ورود";
    btn.onclick = async () => { const r = await call("room:join", { code: room.code }); if (r.ok) enterRoom(r.room); else msg("globalMsg", r.error); };
    div.append(span, btn); $("roomList").append(div);
  });
}
$("refresh").onclick = loadRooms;
function enterRoom(room) { currentRoom = room; show("lobby"); renderRoom(room); }
function renderRoom(room) {
  currentRoom = room; $("roomHeading").textContent = room.title; $("roomCodeShow").textContent = room.code;
  $("playerCount").textContent = `${room.players.length}/20`;
  $("players").innerHTML = "";
  room.players.forEach(p => { const li = document.createElement("li"); li.textContent = p.name + (p.isHost ? " 👑 گاد" : "") + (p.alive ? "" : " (حذف‌شده)"); $("players").append(li); });
  const isHost = room.hostId === socket.id;
  $("hostHint").textContent = isHost ? "شما گرداننده این اتاق هستید." : "منتظر شروع بازی توسط گاد بمانید.";
  $("startGame").classList.toggle("hidden", !isHost || room.phase !== "lobby");
  $("gameBox").classList.toggle("hidden", room.phase === "lobby");
  $("makeDay").classList.toggle("hidden", !isHost || room.phase !== "night");
}
$("startGame").onclick = async () => { const r = await call("game:start", {}); if (!r.ok) msg("globalMsg", r.error); };
$("makeDay").onclick = async () => { const r = await call("game:day", {}); if (!r.ok) msg("globalMsg", r.error); };
$("leaveRoom").onclick = () => { socket.emit("room:leave"); currentRoom = null; myRole = null; show("home"); loadRooms(); };
$("copyCode").onclick = async () => { try { await navigator.clipboard.writeText($("roomCodeShow").textContent); msg("globalMsg","کد اتاق کپی شد."); } catch { msg("globalMsg","کد اتاق: " + $("roomCodeShow").textContent); } };
socket.on("room:update", room => { if (currentRoom && room.code === currentRoom.code) renderRoom(room); if (!$("home").classList.contains("hidden")) loadRooms(); });
socket.on("rooms:update", () => { if (!$("home").classList.contains("hidden")) loadRooms(); });
socket.on("game:role", data => { myRole = data.role; $("myRole").textContent = "نقش شما: " + myRole; });
socket.on("game:phase", data => {
  $("gameBox").classList.remove("hidden"); $("phaseText").textContent = data.message;
  $("makeDay").classList.toggle("hidden", !currentRoom || currentRoom.hostId !== socket.id || data.phase !== "night");
  if (data.phase === "day") renderVoteOptions();
});
function renderVoteOptions() {
  $("voteArea").innerHTML = "<h4>رأی‌گیری</h4>";
  (currentRoom?.players || []).filter(p => p.alive && p.id !== socket.id).forEach(p => {
    const b = document.createElement("button"); b.className = "secondary"; b.textContent = "رأی به " + p.name;
    b.onclick = async () => { const r = await call("game:vote", { targetId: p.id }); msg("globalMsg", r.ok ? "رأی شما ثبت شد." : r.error); };
    $("voteArea").append(b);
  });
}
socket.on("game:voteCount", d => msg("globalMsg", `رأی ثبت‌شده: ${d.count} از ${d.total}`));
socket.on("connect", () => { if (currentRoom) msg("globalMsg", "اتصال برقرار شد؛ در صورت قطع اتصال دوباره وارد اتاق شوید."); });
