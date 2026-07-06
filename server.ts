import express from "express";
import path from "path";
import { createServer as createHttpServer } from "http";
import { Server as SocketServer } from "socket.io";
import { createServer as createViteServer } from "vite";

interface Player {
  id: string;
  name: string;
  isHost: boolean;
  finished: boolean;
  finishedData: string | null;
  color: string;
}

interface Action {
  id: string;
  playerId: string;
  type: "brush" | "bucket" | "eraser";
  points?: number[]; // [x1, y1, x2, y2, ...] flat coordinates
  x?: number;        // For bucket fill
  y?: number;        // For bucket fill
  color?: string;
  size?: number;
}

interface Room {
  roomCode: string;
  mode: "live" | "split";
  image: string; // Original base64 line-art
  players: Player[];
  actions: Action[]; // Global drawing actions history
  sessionStarted: boolean;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Body parser with high limits for base64 uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // In-memory rooms database
  const rooms = new Map<string, Room>();

  // API endpoint to check room existence (useful for direct invite link joining)
  app.get("/api/rooms/:code", (req, res) => {
    const code = req.params.code.toUpperCase();
    const room = rooms.get(code);
    if (!room) {
      return res.status(404).json({ error: "Room not found" });
    }
    res.json({
      roomCode: room.roomCode,
      mode: room.mode,
      playersCount: room.players.length,
      sessionStarted: room.sessionStarted,
    });
  });

  const httpServer = createHttpServer(app);
  const io = new SocketServer(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"],
    },
    maxHttpBufferSize: 1e8, // 100MB for handling large base64 image data easily
  });

  io.on("connection", (socket) => {
    console.log(`Socket connected: ${socket.id}`);

    // Create Room
    socket.on("create-room", ({ nickname, image, mode }) => {
      // Generate a unique 6-character alphanumeric room code
      let roomCode = "";
      const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Removed confusing O, 0, I, 1
      do {
        roomCode = "";
        for (let i = 0; i < 6; i++) {
          roomCode += chars.charAt(Math.floor(Math.random() * chars.length));
        }
      } while (rooms.has(roomCode));

      const hostPlayer: Player = {
        id: socket.id,
        name: nickname,
        isHost: true,
        finished: false,
        finishedData: null,
        color: "#EC4899", // Pink color for P1
      };

      const newRoom: Room = {
        roomCode,
        mode,
        image,
        players: [hostPlayer],
        actions: [],
        sessionStarted: false,
      };

      rooms.set(roomCode, newRoom);
      socket.join(roomCode);

      socket.emit("room-created", { roomCode, room: newRoom });
      console.log(`Room created: ${roomCode} by ${nickname} in ${mode} mode`);
    });

    // Join Room
    socket.on("join-room", ({ roomCode, nickname }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (!room) {
        socket.emit("join-error", "Room not found. Please verify the code.");
        return;
      }

      if (room.players.length >= 2) {
        // Check if player is re-connecting (same nickname or socket ID)
        const existingPlayerIndex = room.players.findIndex(p => p.name === nickname);
        if (existingPlayerIndex !== -1) {
          // Reconnect player
          room.players[existingPlayerIndex].id = socket.id;
          socket.join(code);
          io.to(code).emit("room-updated", room);
          socket.emit("join-success", { roomCode: code, room, playerId: socket.id });
          return;
        }
        socket.emit("join-error", "Room is full. Only 2 players allowed.");
        return;
      }

      const newPlayer: Player = {
        id: socket.id,
        name: nickname,
        isHost: false,
        finished: false,
        finishedData: null,
        color: "#3B82F6", // Blue color for P2
      };

      room.players.push(newPlayer);
      socket.join(code);

      io.to(code).emit("room-updated", room);
      socket.emit("join-success", { roomCode: code, room, playerId: socket.id });
      console.log(`Player ${nickname} joined room: ${code}`);
    });

    // Start Session
    socket.on("start-session", ({ roomCode }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (room && room.players[0].id === socket.id) {
        room.sessionStarted = true;
        io.to(code).emit("session-started", room);
        console.log(`Session started for room: ${code}`);
      }
    });

    // Handle New Action (Brush stroke, Bucket Fill, Eraser)
    socket.on("draw-action", ({ roomCode, action }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (!room) return;

      // Add player ID to action for attribution
      const actionWithPlayer = { ...action, playerId: socket.id };
      room.actions.push(actionWithPlayer);

      // In Live mode, sync instantly to other player
      if (room.mode === "live") {
        socket.to(code).emit("draw-action-received", actionWithPlayer);
      } else {
        // In Split mode, do NOT broadcast immediately to keep work hidden.
        // We only save it on server. We can, however, broadcast to themselves if needed, but they already painted it.
      }
    });

    // Handle Undo Action
    socket.on("undo-action", ({ roomCode }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (!room) return;

      // Find last action drawn by this player and remove it
      let removedActionId: string | null = null;
      for (let i = room.actions.length - 1; i >= 0; i--) {
        if (room.actions[i].playerId === socket.id) {
          removedActionId = room.actions[i].id;
          room.actions.splice(i, 1);
          break;
        }
      }

      if (removedActionId) {
        // If live mode, broadcast to other player to undo too
        if (room.mode === "live") {
          io.to(code).emit("undo-action-received", { playerId: socket.id, actionId: removedActionId });
        } else {
          // If split mode, notify sender so their canvas can refresh correctly
          socket.emit("undo-action-received", { playerId: socket.id, actionId: removedActionId });
        }
      }
    });

    // Handle Clear Actions (Clear personal changes)
    socket.on("clear-canvas", ({ roomCode }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (!room) return;

      // Filter out all actions by this player
      room.actions = room.actions.filter(act => act.playerId !== socket.id);

      // Notify room
      if (room.mode === "live") {
        io.to(code).emit("canvas-cleared", { playerId: socket.id });
      } else {
        socket.emit("canvas-cleared", { playerId: socket.id });
      }
    });

    // Handle Finish Coloring
    socket.on("finish-coloring", ({ roomCode, finishedData }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (!room) return;

      const player = room.players.find(p => p.id === socket.id);
      if (player) {
        player.finished = true;
        player.finishedData = finishedData; // Base64 of finished paint/layer
        console.log(`Player ${player.name} finished in room: ${code}`);

        // Notify room about partner status
        io.to(code).emit("player-finished", { playerId: socket.id, name: player.name });

        // Check if both players are finished
        const allFinished = room.players.length === 2 && room.players.every(p => p.finished);
        if (allFinished) {
          // Send all players finished details so clients can merge and play animation
          const p1 = room.players[0];
          const p2 = room.players[1];

          io.to(code).emit("merge-complete", {
            player1: { name: p1.name, finishedData: p1.finishedData },
            player2: { name: p2.name, finishedData: p2.finishedData },
            mode: room.mode,
            originalImage: room.image
          });
          console.log(`Both players finished! Room merged: ${code}`);
        }
      }
    });

    // Handle Reset Room (Restart coloring / back to lobby)
    socket.on("restart-session", ({ roomCode }) => {
      const code = roomCode.toUpperCase();
      const room = rooms.get(code);

      if (room) {
        room.actions = [];
        room.sessionStarted = true;
        room.players.forEach(p => {
          p.finished = false;
          p.finishedData = null;
        });
        io.to(code).emit("session-restarted", room);
        console.log(`Session restarted for room: ${code}`);
      }
    });

    // Handle Disconnect
    socket.on("disconnect", () => {
      console.log(`Socket disconnected: ${socket.id}`);

      // Search rooms to clean up
      for (const [code, room] of rooms.entries()) {
        const playerIndex = room.players.findIndex(p => p.id === socket.id);
        if (playerIndex !== -1) {
          const disconnectedPlayer = room.players[playerIndex];
          
          // Remove player from list
          room.players.splice(playerIndex, 1);
          console.log(`Player ${disconnectedPlayer.name} removed from room: ${code}`);

          // If room is now empty, delete it
          if (room.players.length === 0) {
            rooms.delete(code);
            console.log(`Room ${code} is empty. Deleted.`);
          } else {
            // Re-assign host if host disconnected
            if (disconnectedPlayer.isHost && room.players.length > 0) {
              room.players[0].isHost = true;
            }
            // Mark remaining player as not finished to reset state if needed
            room.players.forEach(p => {
              p.finished = false;
              p.finishedData = null;
            });
            room.sessionStarted = false; // Reset session so they can wait in room lobby
            room.actions = [];

            // Notify remaining player
            io.to(code).emit("room-updated", room);
            io.to(code).emit("player-disconnected", disconnectedPlayer.name);
          }
          break;
        }
      }
    });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
});
