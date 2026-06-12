const express = require("express");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const cors = require("cors");
const { Server } = require("socket.io");
const { ALLOWED_ORIGINS, PORT } = require("./config");
const {
  createSession,
  deleteSession,
  getRawSession,
  getSession,
  updateSession
} = require("./sessionStore");

const app = express();
const server = http.createServer(app);

const rateLimitStore = new Map();
const RATE_LIMIT_WINDOW_MS = 60000;
const RATE_LIMIT_MAX = 30;

function rateLimitMiddleware(request, response, next) {
  const ip = request.ip || request.connection.remoteAddress || "unknown";
  const now = Date.now();

  if (!rateLimitStore.has(ip)) {
    rateLimitStore.set(ip, []);
  }

  const timestamps = rateLimitStore.get(ip).filter((time) => now - time < RATE_LIMIT_WINDOW_MS);

  if (timestamps.length >= RATE_LIMIT_MAX) {
    return response.status(429).json({
      message: "Too many requests. Please slow down."
    });
  }

  timestamps.push(now);
  rateLimitStore.set(ip, timestamps);
  next();
}

function isValidId(value, maxLength = 128) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function isValidRoomId(value) {
  return typeof value === "string" && /^ROOM-[A-Z0-9]{4}$/.test(value);
}

function isOriginAllowed(origin) {
  if (ALLOWED_ORIGINS === "*") {
    return true;
  }

  if (!origin) {
    return true;
  }

  return ALLOWED_ORIGINS.includes(origin);
}

function getLocalIpv4Address() {
  const interfaces = os.networkInterfaces();

  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses || []) {
      if (address.family === "IPv4" && !address.internal) {
        return address.address;
      }
    }
  }

  return null;
}

app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("Origin not allowed by CORS"));
    }
  })
);
app.use(express.json());
app.use((request, response, next) => {
  if (
    request.path.startsWith("/api") ||
    request.path.startsWith("/session") ||
    request.path.startsWith("/create-session")
  ) {
    response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    response.setHeader("Pragma", "no-cache");
    response.setHeader("Expires", "0");
    response.setHeader("Surrogate-Control", "no-store");
  }

  next();
});

app.get("/api", (_request, response) => {
  response.json({
    product: "TOGETHER",
    status: "running"
  });
});

app.get("/api/health", (_request, response) => {
  response.json({
    product: "TOGETHER",
    status: "ok"
  });
});

app.get("/api/runtime", (request, response) => {
  const forwardedProtocol = request.headers["x-forwarded-proto"];
  const protocol = forwardedProtocol || request.protocol || "http";
  const localIp = getLocalIpv4Address();
  const lanOrigin = localIp ? `${protocol}://${localIp}:${PORT}` : null;

  response.json({
    lanOrigin,
    currentOrigin: `${protocol}://${request.get("host")}`
  });
});

app.post("/create-session", rateLimitMiddleware, (request, response) => {
  const { hostId, hostName, audioSourceMode } = request.body || {};

  if (!isValidId(hostId)) {
    return response.status(400).json({
      message: "A valid hostId is required to create a session."
    });
  }

  const session = createSession({ hostId, hostName, audioSourceMode });
  return response.status(201).json(session);
});

app.get("/create-session", (_request, response) => {
  return response.status(405).json({
    message: "Use POST to create a session."
  });
});

app.get("/session/:id", (request, response) => {
  const session = getSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Session not found or expired."
    });
  }

  return response.json(session);
});

app.post("/session/:id/join", rateLimitMiddleware, (request, response) => {
  const { listenerId, username } = request.body || {};
  const session = getRawSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Invalid room or expired session."
    });
  }

  if (!isValidId(listenerId)) {
    return response.status(400).json({
      message: "A valid listenerId is required."
    });
  }

  const updated = updateSession(request.params.id, (draft) => {
    const alreadyPresent = draft.users.some((user) => user.id === listenerId);

    if (!alreadyPresent) {
      draft.users.push({
        id: listenerId,
        username: username || "Listener",
        joinedAt: Date.now()
      });
    }

    draft.events.push({
      id: draft.nextEventId++,
      type: "listener-joined-room",
      senderId: listenerId,
      targetId: draft.hostId,
      payload: {
        listenerId,
        username: username || "Listener"
      },
      createdAt: Date.now()
    });
  });

  return response.json(updated);
});

app.post("/session/:id/leave", rateLimitMiddleware, (request, response) => {
  const { listenerId } = request.body || {};
  const session = getRawSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Session not found or expired."
    });
  }

  if (!listenerId) {
    return response.status(400).json({
      message: "listenerId is required."
    });
  }

  updateSession(request.params.id, (draft) => {
    draft.users = draft.users.filter((user) => user.id !== listenerId);
    draft.events.push({
      id: draft.nextEventId++,
      type: "listener-disconnected",
      senderId: listenerId,
      targetId: draft.hostId,
      payload: {
        listenerId
      },
      createdAt: Date.now()
    });
  });

  return response.json({
    message: "Listener removed."
  });
});

app.post("/session/:id/events", rateLimitMiddleware, (request, response) => {
  const { senderId, targetId, type, payload } = request.body || {};
  const session = getRawSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Session not found or expired."
    });
  }

  if (!senderId || !type) {
    return response.status(400).json({
      message: "senderId and type are required."
    });
  }

  const updated = updateSession(request.params.id, (draft) => {
    draft.events.push({
      id: draft.nextEventId++,
      type,
      senderId,
      targetId: targetId || null,
      payload: payload || {},
      createdAt: Date.now()
    });
  });

  return response.status(201).json({
    latestEventId: updated ? getRawSession(request.params.id).nextEventId - 1 : null
  });
});

app.get("/session/:id/events", (request, response) => {
  const { clientId, since } = request.query;
  const session = getRawSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Session not found or expired."
    });
  }

  const sinceId = Number(since) || 0;
  const events = session.events.filter((event) => {
    if (event.id <= sinceId) {
      return false;
    }

    if (!event.targetId) {
      return true;
    }

    return event.targetId === clientId;
  });

  return response.json({
    events
  });
});

app.delete("/session/:id", (request, response) => {
  const { hostId } = request.body || {};
  const session = getRawSession(request.params.id);

  if (!session) {
    return response.status(404).json({
      message: "Session not found or already ended."
    });
  }

  if (!hostId || session.hostId !== hostId) {
    return response.status(403).json({
      message: "Only the host can end this session."
    });
  }

  deleteSession(request.params.id);
  io.to(session.roomId).emit("session-ended", {
    roomId: session.roomId
  });

  return response.json({
    message: "Session ended successfully.",
    session
  });
});

const clientDistPath = path.resolve(__dirname, "../../frontend/dist");
const clientIndexPath = path.join(clientDistPath, "index.html");
const hasBundledFrontend = fs.existsSync(clientIndexPath);

if (hasBundledFrontend) {
  app.use(express.static(clientDistPath));

  app.get("*", (request, response, next) => {
    if (
      request.path.startsWith("/api") ||
      request.path.startsWith("/session") ||
      request.path.startsWith("/create-session")
    ) {
      next();
      return;
    }

    response.sendFile(clientIndexPath);
  });
} else {
  app.get("/", (_request, response) => {
    response.json({
      product: "TOGETHER",
      status: "backend-only",
      message: "Frontend is deployed separately. Use the Vercel app URL for the web interface."
    });
  });
}

const io = new Server(server, {
  cors: {
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        callback(null, true);
        return;
      }

      callback(new Error("Origin not allowed by Socket.IO CORS"));
    },
    methods: ["GET", "POST", "DELETE"]
  }
});

function emitUserCount(roomId) {
  const session = getRawSession(roomId);

  if (!session) {
    return;
  }

  io.to(roomId).emit("user-count-updated", {
    roomId,
    count: session.users.length,
    users: session.users
  });
}

io.on("connection", (socket) => {
  socket.on("host-created-room", ({ roomId, hostId }) => {
    const session = getRawSession(roomId);

    if (!session) {
      socket.emit("room-error", {
        roomId,
        message: "The session does not exist."
      });
      return;
    }

    if (!isValidId(hostId)) {
      socket.emit("room-error", {
        roomId,
        message: "Invalid host identifier."
      });
      return;
    }

    socket.data.role = "host";
    socket.data.roomId = roomId;
    socket.data.peerId = hostId;
    socket.join(roomId);

    updateSession(roomId, (draft) => {
      draft.hostId = hostId;
      draft.status = "active";
    });

    const freshSession = getRawSession(roomId);
    if (freshSession) {
      for (const user of freshSession.users) {
        socket.emit("listener-joined-room", {
          roomId,
          listenerId: user.id,
          username: user.username || "Listener"
        });
      }
    }

    socket.emit("room-ready", {
      roomId
    });
    emitUserCount(roomId);
  });

  socket.on("listener-joined-room", ({ roomId, listenerId, username }) => {
    const session = getRawSession(roomId);

    if (!session) {
      socket.emit("room-error", {
        roomId,
        message: "Invalid room or expired session."
      });
      return;
    }

    if (!isValidId(listenerId)) {
      socket.emit("room-error", {
        roomId,
        message: "Invalid listener identifier."
      });
      return;
    }

    socket.data.role = "listener";
    socket.data.roomId = roomId;
    socket.data.peerId = listenerId;
    socket.join(roomId);

    updateSession(roomId, (draft) => {
      const alreadyPresent = draft.users.some((user) => user.id === listenerId);

      if (!alreadyPresent) {
        draft.users.push({
          id: listenerId,
          username: username || "Listener",
          joinedAt: Date.now()
        });
      }
    });

    io.to(roomId).emit("listener-joined-room", {
      roomId,
      listenerId,
      username: username || "Listener"
    });
    emitUserCount(roomId);
  });

  socket.on("signal:offer", ({ roomId, targetListenerId, offer, senderId }) => {
    socket.to(roomId).emit("signal:offer", {
      roomId,
      targetListenerId,
      offer,
      senderId
    });
  });

  socket.on("signal:answer", ({ roomId, targetHostId, answer, senderId }) => {
    socket.to(roomId).emit("signal:answer", {
      roomId,
      targetHostId,
      answer,
      senderId
    });
  });

  socket.on("signal:ice-candidate", ({ roomId, targetId, candidate, senderId }) => {
    socket.to(roomId).emit("signal:ice-candidate", {
      roomId,
      targetId,
      candidate,
      senderId
    });
  });

  socket.on("chat-message", ({ roomId, senderId, targetId, payload }) => {
    socket.to(roomId).emit("chat-message", {
      roomId,
      senderId,
      targetId: targetId || null,
      payload: {
        username: String(payload?.username || "Participant").slice(0, 32),
        message: String(payload?.message || "").replace(/\s+/g, " ").trim().slice(0, 220)
      }
    });
  });

  socket.on("host-ended-session", ({ roomId }) => {
    const session = deleteSession(roomId);

    if (!session) {
      return;
    }

    io.to(roomId).emit("session-ended", {
      roomId
    });
  });

  socket.on("disconnect", () => {
    const { roomId, role, peerId } = socket.data;

    if (!roomId || !peerId) {
      return;
    }

    if (role === "host") {
      const session = deleteSession(roomId);

      if (session) {
        io.to(roomId).emit("session-ended", {
          roomId,
          reason: "Host disconnected."
        });
      }

      return;
    }

    if (role === "listener") {
      const updated = updateSession(roomId, (draft) => {
        draft.users = draft.users.filter((user) => user.id !== peerId);
      });

      if (updated) {
        io.to(roomId).emit("listener-disconnected", {
          roomId,
          listenerId: peerId
        });
        emitUserCount(roomId);
      }
    }
  });
});

server.listen(PORT, "0.0.0.0", () => {
  const localIp = getLocalIpv4Address();
  console.log(`TOGETHER backend listening on port ${PORT}`);
  console.log(`Local app: http://localhost:${PORT}`);

  if (localIp) {
    console.log(`LAN app: http://${localIp}:${PORT}`);
  }
});
