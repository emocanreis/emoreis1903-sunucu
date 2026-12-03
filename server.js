const http = require("http");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("EMOREIS1903 OUTBREAK Sunucusu Aktif");
});

const io = new Server(httpServer, {
  cors: { origin: "*" }
});

const rooms = {}; // roomCode -> { hostId, map, players: {}, tasks: [], timeLeft: 180, started: false, timer: null }

function createTasks() {
  return [
    { id: 1, x: 130, y: 460, type: "wire", done: false },
    { id: 2, x: 410, y: 130, type: "code", done: false },
    { id: 3, x: 730, y: 620, type: "wire", done: false },
    { id: 4, x: 1340, y: 160, type: "code", done: false },
    { id: 5, x: 920, y: 940, type: "wire", done: false }
  ];
}

io.on("connection", (socket) => {
  socket.on("createRoom", ({ name, map }) => {
    const code = Math.random().toString(36).substring(2, 7).toUpperCase();
    rooms[code] = {
      code,
      hostId: socket.id,
      map: map || "lab",
      players: {},
      tasks: createTasks(),
      timeLeft: 180,
      started: false,
      timer: null
    };
    joinRoomInternal(socket, code, name || "Kurucu");
  });

  socket.on("joinRoom", ({ code, name }) => {
    const roomCode = (code || "").trim().toUpperCase();
    const room = rooms[code] || rooms[roomCode];
    if (!room) {
      socket.emit("errorMsg", "Böyle bir oda bulunamadı.");
      return;
    }
    if (room.started) {
      socket.emit("errorMsg", "Bu odada maç zaten başladı.");
      return;
    }
    joinRoomInternal(socket, room.code, name || "Oyuncu");
  });

  function joinRoomInternal(sock, code, name) {
    const room = rooms[code];
    sock.join(code);
    sock.data.roomCode = code;
    room.players[sock.id] = {
      id: sock.id,
      name,
      role: "survivor",
      alive: true,
      x: 130,
      y: 130,
      aim: 0
    };
    io.to(code).emit("lobbyUpdate", {
      code,
      hostId: room.hostId,
      map: room.map,
      players: Object.values(room.players)
    });
  }

  socket.on("startMatch", () => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    if (!room || room.hostId !== socket.id || room.started) return;

    const ids = Object.keys(room.players);
    if (ids.length < 2) {
      socket.emit("errorMsg", "Başlamak için odada en az 2 arkadaş olmalı.");
      return;
    }

    room.started = true;
    room.tasks = createTasks();
    room.timeLeft = 180;

    // En az 1 zombi seç (4+ kişide 2 zombi)
    const shuffled = [...ids].sort(() => Math.random() - 0.5);
    const zombieCount = ids.length >= 4 ? 2 : 1;

    ids.forEach((id) => {
      const isZombie = shuffled.slice(0, zombieCount).includes(id);
      room.players[id].role = isZombie ? "zombie" : "survivor";
      room.players[id].alive = true;
      room.players[id].x = isZombie ? 920 : 130;
      room.players[id].y = isZombie ? 540 : 130;
    });

    io.to(code).emit("matchStarted", {
      map: room.map,
      players: Object.values(room.players),
      tasks: room.tasks,
      timeLeft: room.timeLeft
    });

    room.timer = setInterval(() => {
      if (!rooms[code]) return;
      room.timeLeft = Math.max(0, room.timeLeft - 1);
      io.to(code).emit("timeUpdate", room.timeLeft);

      if (room.timeLeft === 0) {
        clearInterval(room.timer);
        room.started = false;
        io.to(code).emit("matchEnded", {
          winner: "zombies",
          reason: "Süre doldu! Zombiler operasyon süresini başarıyla tüketti."
        });
      }
    }, 1000);
  });

  socket.on("move", ({ x, y, aim }) => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    const p = room && room.players[socket.id];
    if (!room || !room.started || !p || !p.alive) return;
    p.x = x;
    p.y = y;
    p.aim = aim;
    socket.to(code).emit("playerMoved", { id: socket.id, x, y, aim });
  });

  socket.on("completeTask", (taskId) => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    const p = room && room.players[socket.id];
    if (!room || !room.started || !p || !p.alive || p.role !== "survivor") return;

    const task = room.tasks.find((t) => t.id === taskId);
    if (task && !task.done) {
      task.done = true;
      io.to(code).emit("taskUpdated", room.tasks);
    }
  });

  socket.on("reachedExit", () => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    const p = room && room.players[socket.id];
    if (!room || !room.started || !p || !p.alive || p.role !== "survivor") return;
    if (room.tasks.every((t) => t.done)) {
      clearInterval(room.timer);
      room.started = false;
      io.to(code).emit("matchEnded", {
        winner: "survivors",
        reason: `${p.name} tüm görevler tamamlandıktan sonra tahliye kapısına ulaştı!`
      });
    }
  });

  socket.on("killPlayer", (targetId) => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    const killer = room && room.players[socket.id];
    const victim = room && room.players[targetId];
    if (!room || !room.started || !killer || !victim) return;
    if (!killer.alive || killer.role !== "zombie" || !victim.alive || victim.role !== "survivor") return;

    const dist = Math.hypot(killer.x - victim.x, killer.y - victim.y);
    if (dist <= 45) {
      victim.alive = false;
      io.to(code).emit("playerKilled", { victimId: targetId, victimName: victim.name });

      const aliveSurvivors = Object.values(room.players).filter(
        (pl) => pl.alive && pl.role === "survivor"
      );
      if (aliveSurvivors.length === 0) {
        clearInterval(room.timer);
        room.started = false;
        io.to(code).emit("matchEnded", {
          winner: "zombies",
          reason: "Zombiler tüm hayatta kalan insanları avladı!"
        });
      }
    }
  });

  socket.on("disconnect", () => {
    const code = socket.data.roomCode;
    const room = rooms[code];
    if (!room) return;
    delete room.players[socket.id];
    if (Object.keys(room.players).length === 0) {
      clearInterval(room.timer);
      delete rooms[code];
    } else {
      if (room.hostId === socket.id) {
        room.hostId = Object.keys(room.players)[0];
      }
      io.to(code).emit("lobbyUpdate", {
        code,
        hostId: room.hostId,
        map: room.map,
        players: Object.values(room.players)
      });
    }
  });
});

httpServer.listen(PORT, () => console.log("Sunucu portta çalışıyor:", PORT));