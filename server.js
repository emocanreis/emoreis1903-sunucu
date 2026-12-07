const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

const PORT = process.env.PORT || 3000;
const WORLD_W = 2000;
const WORLD_H = 1400;
const MATCH_DURATION = 210; // 03:30
const VOTE_DURATION = 30;   // 30 saniye oylama süresi

const ROOM_ZONES = [
  { x: 170, y: 210 },
  { x: 510, y: 390 },
  { x: 960, y: 460 },
  { x: 740, y: 1140 },
  { x: 1580, y: 740 },
  { x: 1740, y: 260 },
  { x: 1460, y: 1160 }
];

const TASK_POOL = ["wire", "key", "volt", "leak", "code"];

const rooms = {};

app.get("/", (req, res) => {
  res.status(200).send("EMOREIS1903 OUTBREAK Server Running");
});

function generateRoomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 5; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms[code] ? generateRoomCode() : code;
}

function sanitizeImpostorCount(rawCount, playerCount) {
  const parsed = Number(rawCount);
  const desired = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
  const clamped = Math.max(1, Math.min(3, desired));
  if (playerCount <= 1) return 1;
  return Math.min(clamped, playerCount - 1);
}

function createTasks() {
  const types = [];
  for (let i = 0; i < ROOM_ZONES.length; i++) {
    types.push(TASK_POOL[i % TASK_POOL.length]);
  }
  for (let i = types.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [types[i], types[j]] = [types[j], types[i]];
  }

  return ROOM_ZONES.map((zone, idx) => ({
    id: `t${idx + 1}`,
    type: types[idx],
    x: zone.x,
    y: zone.y,
    zoneIndex: idx,
    done: false
  }));
}

function getLobbyPayload(room) {
  const playerCount = Object.keys(room.players).length;
  const activeImpostorCount = sanitizeImpostorCount(room.impostorCount, Math.max(1, playerCount));
  return {
    code: room.code,
    hostId: room.hostId,
    map: room.map,
    impostorCount: activeImpostorCount,
    players: Object.values(room.players).map((p) => ({
      id: p.id,
      name: p.name
    }))
  };
}

function getVoteStatePayload(room) {
  const alivePlayers = Object.values(room.players)
    .filter((p) => p.alive !== false)
    .map((p) => ({
      id: p.id,
      name: p.name,
      alive: true
    }));

  return {
    votes: { ...room.meetingVotes },
    alivePlayers,
    voteTimeLeft: Math.max(0, room.voteTimeLeft),
    votedCount: Object.keys(room.meetingVotes).length,
    totalAlive: alivePlayers.length
  };
}

function clearMeetingTimers(room) {
  if (room.voteInterval) {
    clearInterval(room.voteInterval);
    room.voteInterval = null;
  }
}

function endMatch(room, reason) {
  if (!room.started) return;
  room.started = false;
  room.meetingActive = false;
  room.meetingVotes = {};
  clearMeetingTimers(room);
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
  io.to(room.code).emit("matchEnded", { reason });
}

function checkWinConditions(room) {
  if (!room.started) return false;
  const alivePlayers = Object.values(room.players).filter((p) => p.alive !== false);
  const aliveZombies = alivePlayers.filter((p) => p.role === "zombie");
  const aliveSurvivors = alivePlayers.filter((p) => p.role === "survivor");

  if (aliveZombies.length === 0) {
    endMatch(room, "Tüm impostorlar elendi! İnsanlar kazandı!");
    return true;
  }
  if (aliveSurvivors.length === 0) {
    endMatch(room, "Tüm insanlar avlandı veya elendi! İmpostorlar kazandı!");
    return true;
  }
  return false;
}

function finalizeMeeting(room, timedOut = false) {
  if (!room.started || !room.meetingActive) return;
  clearMeetingTimers(room);
  room.meetingActive = false;

  const counts = {};
  Object.values(room.meetingVotes).forEach((v) => {
    if (v && v !== "SKIP") {
      counts[v] = (counts[v] || 0) + 1;
    }
  });

  let topId = null;
  let maxVotes = 0;
  let tie = false;

  Object.entries(counts).forEach(([id, c]) => {
    if (c > maxVotes) {
      maxVotes = c;
      topId = id;
      tie = false;
    } else if (c === maxVotes) {
      tie = true;
    }
  });

  const finalVotes = { ...room.meetingVotes };
  room.meetingVotes = {};

  if (!tie && topId && room.players[topId]) {
    room.players[topId].alive = false;
    const ejectedName = room.players[topId].name;
    io.to(room.code).emit("playerEjected", {
      ejectedId: topId,
      ejectedName,
      votes: finalVotes,
      players: Object.values(room.players),
      message: `${ejectedName} en çok oyu alarak (${maxVotes} oy) elendi!`
    });
    checkWinConditions(room);
  } else {
    io.to(room.code).emit("playerEjected", {
      ejectedId: null,
      ejectedName: null,
      votes: finalVotes,
      players: Object.values(room.players),
      message: timedOut
        ? "30 saniyelik oylama süresi doldu; kimse elenmedi."
        : "Oylar eşit çıktı veya pas geçildi; kimse elenmedi."
    });
  }
}

function startEmergencyForRoom(room, callerName) {
  if (!room || !room.started || room.meetingActive) return;
  clearMeetingTimers(room);
  room.meetingActive = true;
  room.meetingVotes = {};
  room.voteTimeLeft = VOTE_DURATION;

  io.to(room.code).emit("emergencyMeeting", {
    callerName: callerName || "Bir oyuncu",
    voteDuration: VOTE_DURATION,
    ...getVoteStatePayload(room)
  });

  room.voteInterval = setInterval(() => {
    if (!room.started || !room.meetingActive) {
      clearInterval(room.voteInterval);
      return;
    }
    room.voteTimeLeft -= 1;
    io.to(room.code).emit("voteTimerUpdate", Math.max(0, room.voteTimeLeft));

    if (room.voteTimeLeft <= 0) {
      finalizeMeeting(room, true);
    }
  }, 1000);
}

io.on("connection", (socket) => {
  socket.on("createRoom", ({ name, map, impostorCount } = {}) => {
    const cleanName = (name || "Oyuncu").toString().trim().slice(0, 18) || "Oyuncu";
    const code = generateRoomCode();
    const chosenCount = Math.max(1, Math.min(3, Number(impostorCount) || 1));

    rooms[code] = {
      code,
      hostId: socket.id,
      map: map || "lab",
      impostorCount: chosenCount,
      started: false,
      timeLeft: MATCH_DURATION,
      voteTimeLeft: VOTE_DURATION,
      tasks: [],
      meetingActive: false,
      meetingVotes: {},
      voteInterval: null,
      timerInterval: null,
      players: {}
    };

    rooms[code].players[socket.id] = {
      id: socket.id,
      name: cleanName,
      role: "survivor",
      alive: true,
      x: WORLD_W / 2 - 80,
      y: WORLD_H / 2,
      aim: 0
    };

    socket.join(code);
    socket.roomCode = code;
    io.to(code).emit("lobbyUpdate", getLobbyPayload(rooms[code]));
  });

  socket.on("setImpostorCount", (count) => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id || room.started) return;
    room.impostorCount = Math.max(1, Math.min(3, Number(count) || 1));
    io.to(room.code).emit("lobbyUpdate", getLobbyPayload(room));
  });

  socket.on("joinRoom", ({ code, name } = {}) => {
    const cleanCode = (code || "").toString().trim().toUpperCase();
    const room = rooms[cleanCode];
    if (!room) {
      socket.emit("errorMsg", "Oda bulunamadı!");
      return;
    }
    if (room.started) {
      socket.emit("errorMsg", "Maç zaten başladı!");
      return;
    }

    const cleanName = (name || "Oyuncu").toString().trim().slice(0, 18) || "Oyuncu";
    room.players[socket.id] = {
      id: socket.id,
      name: cleanName,
      role: "survivor",
      alive: true,
      x: WORLD_W / 2 + 80,
      y: WORLD_H / 2,
      aim: 0
    };

    socket.join(cleanCode);
    socket.roomCode = cleanCode;
    io.to(cleanCode).emit("lobbyUpdate", getLobbyPayload(room));
  });

  socket.on("startMatch", (payload = {}) => {
    const room = rooms[socket.roomCode];
    if (!room || room.hostId !== socket.id || room.started) return;

    const playerList = Object.values(room.players);
    if (playerList.length < 1) return;

    const requestedCount = (payload && typeof payload.impostorCount !== "undefined")
      ? Math.max(1, Math.min(3, Number(payload.impostorCount) || 1))
      : room.impostorCount;

    const finalImpostorCount = sanitizeImpostorCount(requestedCount, playerList.length);
    room.impostorCount = finalImpostorCount;

    const indices = playerList.map((_, idx) => idx);
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    const impSet = new Set(indices.slice(0, finalImpostorCount));

    playerList.forEach((p, idx) => {
      p.role = impSet.has(idx) ? "zombie" : "survivor";
      p.alive = true;
      const angle = (Math.PI * 2 * idx) / Math.max(1, playerList.length);
      p.x = Math.max(80, Math.min(WORLD_W - 80, WORLD_W / 2 + Math.cos(angle) * 140));
      p.y = Math.max(80, Math.min(WORLD_H - 80, WORLD_H / 2 + Math.sin(angle) * 140));
      p.aim = 0;
    });

    clearMeetingTimers(room);
    room.started = true;
    room.timeLeft = MATCH_DURATION;
    room.voteTimeLeft = VOTE_DURATION;
    room.tasks = createTasks();
    room.meetingActive = false;
    room.meetingVotes = {};

    if (room.timerInterval) clearInterval(room.timerInterval);
    room.timerInterval = setInterval(() => {
      if (!room.started || room.meetingActive) return;

      room.timeLeft -= 1;
      io.to(room.code).emit("timeUpdate", room.timeLeft);

      if (room.timeLeft <= 0) {
        endMatch(room, "Süre doldu! İmpostorlar kazandı!");
      }
    }, 1000);

    io.to(room.code).emit("matchStarted", {
      players: Object.values(room.players),
      tasks: room.tasks,
      timeLeft: room.timeLeft,
      impostorCount: finalImpostorCount
    });
  });

  socket.on("move", ({ x, y, aim } = {}) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.meetingActive) return;
    const p = room.players[socket.id];
    if (!p || p.alive === false) return;

    if (typeof x === "number" && typeof y === "number") {
      p.x = Math.max(28, Math.min(WORLD_W - 28, x));
      p.y = Math.max(28, Math.min(WORLD_H - 28, y));
    }
    if (typeof aim === "number") {
      p.aim = aim;
    }

    socket.to(room.code).emit("playerMoved", {
      id: socket.id,
      x: p.x,
      y: p.y,
      aim: p.aim
    });
  });

  socket.on("completeTask", (taskId) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.meetingActive) return;
    const p = room.players[socket.id];
    if (!p || p.alive === false || p.role !== "survivor") return;

    const task = room.tasks.find((t) => t.id === taskId);
    if (!task || task.done) return;

    task.done = true;
    io.to(room.code).emit("taskUpdated", room.tasks);

    if (room.tasks.length > 0 && room.tasks.every((t) => t.done)) {
      io.to(room.code).emit("timeUpdate", room.timeLeft);
    }
  });

  socket.on("killPlayer", (victimId) => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.meetingActive) return;
    const killer = room.players[socket.id];
    const victim = room.players[victimId];
    if (!killer || !victim || killer.alive === false || victim.alive === false) return;
    if (killer.role !== "zombie" || victim.role !== "survivor") return;

    const dist = Math.hypot(killer.x - victim.x, killer.y - victim.y);
    if (dist > 75) return;

    victim.alive = false;
    io.to(room.code).emit("playerKilled", { victimId: victim.id });
    checkWinConditions(room);
  });

  socket.on("emergencyMeeting", () => {
    let room = rooms[socket.roomCode];
    if (!room) {
      room = Object.values(rooms).find((r) => r.players && r.players[socket.id]);
      if (room) socket.roomCode = room.code;
    }
    if (!room || !room.started || room.meetingActive) return;
    const caller = room.players[socket.id];
    if (!caller || caller.alive === false) return;

    startEmergencyForRoom(room, caller.name);
  });

  socket.on("votePlayer", ({ targetId } = {}) => {
    let room = rooms[socket.roomCode];
    if (!room) {
      room = Object.values(rooms).find((r) => r.players && r.players[socket.id]);
      if (room) socket.roomCode = room.code;
    }
    if (!room || !room.started || !room.meetingActive) return;
    const voter = room.players[socket.id];
    if (!voter || voter.alive === false || room.meetingVotes[socket.id]) return;

    room.meetingVotes[socket.id] = targetId || "SKIP";
    io.to(room.code).emit("voteUpdate", getVoteStatePayload(room));

    const alivePlayers = Object.values(room.players).filter((p) => p.alive !== false);
    if (Object.keys(room.meetingVotes).length >= alivePlayers.length) {
      finalizeMeeting(room, false);
    }
  });

  socket.on("reachedExit", () => {
    const room = rooms[socket.roomCode];
    if (!room || !room.started || room.meetingActive) return;
    const p = room.players[socket.id];
    if (!p || p.alive === false || p.role !== "survivor") return;

    const allDone = room.tasks.length > 0 && room.tasks.every((t) => t.done);
    if (!allDone) return;

    const dist = Math.hypot(p.x - 1840, p.y - 1240);
    if (dist <= 75) {
      endMatch(room, `${p.name} çıkışa ulaştı ve insanlar kaçtı!`);
    }
  });

  socket.on("disconnect", () => {
    const code = socket.roomCode;
    const room = rooms[code];
    if (!room || !room.players[socket.id]) return;

    delete room.players[socket.id];
    delete room.meetingVotes[socket.id];
    const remaining = Object.values(room.players);

    if (remaining.length === 0) {
      clearMeetingTimers(room);
      if (room.timerInterval) clearInterval(room.timerInterval);
      delete rooms[code];
      return;
    }

    if (room.hostId === socket.id) {
      room.hostId = remaining[0].id;
    }

    if (room.started) {
      if (room.meetingActive) {
        io.to(code).emit("voteUpdate", getVoteStatePayload(room));
        const alivePlayers = remaining.filter((p) => p.alive !== false);
        if (Object.keys(room.meetingVotes).length >= alivePlayers.length) {
          finalizeMeeting(room, false);
        }
      }
      checkWinConditions(room);
    } else {
      io.to(code).emit("lobbyUpdate", getLobbyPayload(room));
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
