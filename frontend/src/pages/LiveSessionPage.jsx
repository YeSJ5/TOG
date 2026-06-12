import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import AppShell from "../components/AppShell";
import StatusBadge from "../components/StatusBadge";
import { fetchSession } from "../lib/api";
import {
  disableNativeBackgroundPlayback,
  enableNativeBackgroundPlayback,
  isNativeAndroidApp
} from "../lib/nativeAudio";
import { sanitizeChatMessage } from "../lib/sanitize";
import { clearListenerSession, getListenerSession } from "../lib/storage";
import { createSocket } from "../lib/socket";
import { useNavigationLock } from "../lib/useNavigationLock";
import { createPeerConnection } from "../lib/webrtc";

export default function LiveSessionPage() {
  const { roomId } = useParams();
  const navigate = useNavigate();
  const audioRef = useRef(null);
  const peerConnectionRef = useRef(null);
  const socketRef = useRef(null);
  const wakeLockRef = useRef(null);
  const connectedRef = useRef(false);
  const awaitingGestureRef = useRef(false);
  const hiddenRef = useRef(false);
  const [status, setStatus] = useState("Connecting");
  const [error, setError] = useState("");
  const [volume, setVolume] = useState(100);
  const [connected, setConnected] = useState(false);
  const [diagnostics, setDiagnostics] = useState(["Opening listener session"]);
  const [awaitingGesture, setAwaitingGesture] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [roomSnapshot, setRoomSnapshot] = useState(null);
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const [chatAudience, setChatAudience] = useState("everyone");
  const [sessionNote, setSessionNote] = useState(
    "Stay on this page until the stream starts. On many phones, live browser audio is most reliable while the app stays visible."
  );
  const [isLeaving, setIsLeaving] = useState(false);

  if (!roomId) {
    return (
      <AppShell>
        <section className="center-card fade-in">
          <StatusBadge tone="danger">Invalid Room</StatusBadge>
          <h1>Missing Room ID</h1>
          <p className="hero-text compact">No room ID in URL. Please join from the join page.</p>
          <button className="button-primary large-button" onClick={() => navigate("/join")}>
            Go to Join Page
          </button>
        </section>
      </AppShell>
    );
  }

  useNavigationLock(
    !isLeaving && status !== "Session ended" && status !== "Unavailable",
    "Leave the current listening session before navigating away."
  );

  function pushDiagnostic(message) {
    setDiagnostics((current) => [...current, message].slice(-10));
  }

  function updateConnected(nextConnected) {
    connectedRef.current = nextConnected;
    setConnected(nextConnected);
  }

  function updateAwaitingGesture(nextAwaitingGesture) {
    awaitingGestureRef.current = nextAwaitingGesture;
    setAwaitingGesture(nextAwaitingGesture);
  }

  function pushChatMessage(message) {
    setChatMessages((current) => {
      if (current.some((item) => item.id === message.id)) {
        return current;
      }

      return [...current, message].slice(-20);
    });
  }

  async function attemptPlaybackResume(reason) {
    if (!audioRef.current?.srcObject || awaitingGestureRef.current) {
      return;
    }

    try {
      await audioRef.current.play();
      syncMediaSession("playing");
      pushDiagnostic(`Playback confirmed: ${reason}`);
    } catch (_error) {
      pushDiagnostic(`Playback resume blocked: ${reason}`);
    }
  }

  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || wakeLockRef.current) {
      return;
    }

    try {
      wakeLockRef.current = await navigator.wakeLock.request("screen");
      wakeLockRef.current.addEventListener("release", () => {
        wakeLockRef.current = null;
        pushDiagnostic("Wake lock released by system");
      });
      pushDiagnostic("Screen wake lock enabled");
    } catch (_error) {
      pushDiagnostic("Wake lock unavailable on this device");
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockRef.current) {
      return;
    }

    try {
      await wakeLockRef.current.release();
    } catch (_error) {}
    wakeLockRef.current = null;
    pushDiagnostic("Screen wake lock released");
  }

  function setupMediaSession() {
    if (!("mediaSession" in navigator)) {
      return;
    }

    if ("MediaMetadata" in window) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: "TOGETHER Live Audio",
        artist: `Room ${roomId}`,
        album: "Listen Together. Instantly.",
        artwork: [
          { src: "/icon-192.svg", sizes: "192x192", type: "image/svg+xml" },
          { src: "/icon-512.svg", sizes: "512x512", type: "image/svg+xml" }
        ]
      });
    }

    navigator.mediaSession.playbackState = "playing";

    const actionHandlers = {
      play: () => handleManualPlay(),
      pause: () => audioRef.current?.pause(),
      seekbackward: (details) => {
        if (audioRef.current) audioRef.current.currentTime -= details.seekOffset || 10;
      },
      seekforward: (details) => {
        if (audioRef.current) audioRef.current.currentTime += details.seekOffset || 10;
      },
      seekto: (details) => {
        if (audioRef.current && details.fastSeek) audioRef.current.currentTime = details.seekTime;
      }
    };

    Object.entries(actionHandlers).forEach(([action, handler]) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch (_error) {}
    });
  }

  function syncMediaSession(nextStatus) {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.playbackState = nextStatus === "playing" ? "playing" : "paused";
  }

  function keepAudioAlive() {
    if (!audioRef.current) return;
    const audio = audioRef.current;
    if (audio.paused && !awaitingGestureRef.current && connectedRef.current) {
      audio.play().catch(() => {});
    }
    if (audio.srcObject && audio.readyState < 2) {
      audio.play().catch(() => {});
    }
  }

  useEffect(() => {
    const listener = getListenerSession();
    console.log("[LiveSessionPage] listener session:", listener);

    if (!listener) {
      setError("No listener session found. Please join from the join page.");
      return undefined;
    }

    if (listener.roomId !== roomId) {
      setError(`Session mismatch: stored room ${listener.roomId}, current room ${roomId}. Please re-join.`);
      return undefined;
    }

    if (!listener.listenerId || !listener.username) {
      setError("Invalid listener session data. Please re-join.");
      return undefined;
    }

    if (!window.RTCPeerConnection) {
      setError("This browser does not support WebRTC audio streaming.");
      return undefined;
    }

    requestWakeLock();
    setupMediaSession();
    if (isNativeAndroidApp()) {
      enableNativeBackgroundPlayback().catch(() => {});
    }
    pushDiagnostic("Listener ready");

    const keepAliveInterval = setInterval(keepAudioAlive, 15000);

    let isCancelled = false;

    const peerConnection = createPeerConnection({
      onIceCandidate: (candidate) => {
        if (socketRef.current?.connected) {
          socketRef.current.emit("signal:ice-candidate", {
            roomId,
            targetId: listener.hostId,
            candidate,
            senderId: listener.listenerId
          });
        }
      },
      onTrack: async (stream) => {
        if (!audioRef.current) {
          return;
        }

        audioRef.current.srcObject = stream;
        pushDiagnostic("Audio track received on listener");
        setStatus("Ready to play");
        setSessionNote("The host audio reached your device. If playback does not start, tap the play button once.");

        try {
          await audioRef.current.play();
          updateConnected(true);
          setError("");
          setStatus("Live");
          updateAwaitingGesture(false);
          setSessionNote(
            "Connected. If playback pauses after app switching, return to this page and tap play once."
          );
          syncMediaSession("playing");
          pushDiagnostic("Playback started successfully");
        } catch (_playbackError) {
          setStatus("Tap play to start audio");
          updateAwaitingGesture(true);
          setSessionNote("Your phone wants a tap before live audio can start. Tap the button once to continue.");
          syncMediaSession("paused");
          pushDiagnostic("Playback blocked until user taps play");
        }
      }
    });

    peerConnectionRef.current = peerConnection;
    peerConnection.onconnectionstatechange = () => {
      const nextState = peerConnection.connectionState;
      pushDiagnostic(`Peer connection: ${nextState}`);

        if (nextState === "connected") {
          updateConnected(true);
          setError("");
          setStatus("Connected");
          setSessionNote(
            "Connected to the host. Waiting for the audio stream to begin."
          );
        }

      if (nextState === "failed") {
        setError("Peer connection failed on this device. Try rejoining the session.");
        setSessionNote("The connection could not be completed on this device.");
      }
    };

    peerConnection.oniceconnectionstatechange = () => {
      pushDiagnostic(`ICE state: ${peerConnection.iceConnectionState}`);
    };

    async function startListener() {
      setStatus("Joining room");
      setSessionNote("Joining the host room and waiting for the live audio stream.");
      pushDiagnostic("Joining room");

      const initialRoom = await fetchSession(roomId);
      if (isCancelled) return;
      setRoomSnapshot(initialRoom);

      const socket = createSocket();
      socketRef.current = socket;

      socket.on("connect", () => {
        socket.emit("listener-joined-room", {
          roomId,
          listenerId: listener.listenerId,
          username: listener.username
        });
        pushDiagnostic("Socket connected");
      });

      socket.on("signal:offer", async ({ targetListenerId, offer }) => {
        if (targetListenerId && targetListenerId !== listener.listenerId) {
          return;
        }

        pushDiagnostic("Offer received from host");
        await peerConnection.setRemoteDescription(offer);
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);
        setStatus("Negotiating audio");
        setSessionNote("Securely connecting your device to the host stream.");
        pushDiagnostic("Answer created and sent");

        socket.emit("signal:answer", {
          roomId,
          targetHostId: listener.hostId,
          answer,
          senderId: listener.listenerId
        });
      });

      socket.on("signal:ice-candidate", async ({ candidate, senderId }) => {
        if (candidate) {
          await peerConnection.addIceCandidate(candidate);
          pushDiagnostic("ICE candidate added");
        }
      });

      socket.on("chat-message", ({ senderId, targetId, payload }) => {
        pushChatMessage({
          id: `${Date.now()}-${senderId}`,
          senderName: payload.username || "Participant",
          audience: targetId ? "Host only" : "Everyone",
          message: payload.message
        });
      });

      socket.on("session-ended", () => {
        updateConnected(false);
        setStatus("Session ended");
        setError("The host ended the session.");
        setSessionNote("This room is no longer active.");
        clearListenerSession();
      });

      socket.on("user-count-updated", ({ users }) => {
        setRoomSnapshot((prev) => prev ? { ...prev, users: users || [] } : prev);
      });

      socket.on("room-error", ({ message }) => {
        updateConnected(false);
        setStatus("Unavailable");
        setError(message || "Room is no longer available.");
        setSessionNote("This device could not join the room.");
        clearListenerSession();
      });
    }

    startListener().catch((joinError) => {
      if (isCancelled) return;
      setError(joinError.message || "Unable to join the session.");
      setStatus("Unavailable");
      setSessionNote("This device could not join the room.");
      pushDiagnostic(`Join failed: ${joinError.message}`);
    });

    function handleVisibilityChange() {
      hiddenRef.current = document.visibilityState !== "visible";

      if (document.visibilityState === "hidden") {
        syncMediaSession("playing");
        attemptPlaybackResume("app moved to background");
        return;
      }

      if (document.visibilityState === "visible") {
        requestWakeLock();
        attemptPlaybackResume("app returned to foreground");
      }
    }

    function handlePageShow() {
      requestWakeLock();
      attemptPlaybackResume("page restored");
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pageshow", handlePageShow);

    return () => {
      isCancelled = true;
      clearInterval(keepAliveInterval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pageshow", handlePageShow);

      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }

      if (peerConnectionRef.current) {
        peerConnectionRef.current.close();
      }

      if (wakeLockRef.current) {
        releaseWakeLock().catch(() => {});
      }

      if (isNativeAndroidApp()) {
        disableNativeBackgroundPlayback().catch(() => {});
      }
    };
  }, [navigate, roomId]);

  function handleVolumeChange(event) {
    const nextVolume = Number(event.target.value);
    setVolume(nextVolume);

    if (audioRef.current) {
      audioRef.current.volume = nextVolume / 100;
    }
  }

  async function handleManualPlay() {
    if (!audioRef.current) {
      return;
    }

    try {
      await audioRef.current.play();
      updateConnected(true);
      setError("");
      setStatus("Live");
      updateAwaitingGesture(false);
      setSessionNote("Connected. Your device is now playing the host audio.");
      syncMediaSession("playing");
      pushDiagnostic("Manual play succeeded");
    } catch (_playError) {
      setError("Audio playback is blocked. Please allow media playback in your browser.");
      setSessionNote("Your browser is still blocking live audio playback.");
      syncMediaSession("paused");
      pushDiagnostic("Manual play failed");
    }
  }

  function handleLeaveRoom() {
    setIsLeaving(true);

    if (socketRef.current) {
      socketRef.current.disconnect();
    }

    clearListenerSession();
    navigate(`/join/${roomId}`);
  }

  function handleSendChat() {
    const listener = getListenerSession();

    if (!listener || !socketRef.current?.connected) {
      return;
    }

    const message = sanitizeChatMessage(chatInput);

    if (!message) {
      return;
    }
    const targetId = chatAudience === "host" ? roomSnapshot?.hostId || listener.hostId : null;

    socketRef.current.emit("chat-message", {
      roomId,
      senderId: listener.listenerId,
      targetId,
      payload: {
        username: listener.username || "Guest Listener",
        message
      }
    });

    pushChatMessage({
      id: `${Date.now()}-${listener.listenerId}`,
      senderName: listener.username || "Guest Listener",
      audience: targetId ? "Host only" : "Everyone",
      message
    });

    setChatInput("");
  }

  const participantList = roomSnapshot
    ? [
        {
          id: roomSnapshot.hostId,
          username: roomSnapshot.hostName || "Host",
          role: "Host"
        },
        ...(roomSnapshot.users || []).map((user) => ({
          ...user,
          role: "Listener"
        }))
      ]
    : [];

  return (
    <AppShell
      lockNavigation={!isLeaving && status !== "Session ended" && status !== "Unavailable"}
      lockLabel="Leave the room before navigating"
    >
      <section className="center-card fade-in">
        <StatusBadge tone={connected ? "success" : "warning"}>{status}</StatusBadge>
        <h1>Listening Live</h1>
        <p className="hero-text compact">
          Room <strong>{roomId}</strong> is connected to the shared audio session.
        </p>
        <p className="subtle-text listener-note">{sessionNote}</p>

        {error ? <p className="error-banner">{error}</p> : null}

        <audio
          ref={audioRef}
          autoPlay
          playsInline
          controls
          className="debug-audio-player"
          onPause={() => {
            if (connectedRef.current && !awaitingGestureRef.current && hiddenRef.current) {
              attemptPlaybackResume("audio paused in background");
            }
          }}
        />

        <div className="player-card">
          <button type="button" className="button-primary large-button" onClick={handleManualPlay}>
            {awaitingGesture ? "Tap To Enable Audio" : "Play Audio"}
          </button>
          <button
            type="button"
            className="button-secondary large-button"
            onClick={handleLeaveRoom}
          >
            Leave Session
          </button>
          <label className="volume-stack" htmlFor="volume">
            Volume
            <input
              id="volume"
              type="range"
              min="0"
              max="100"
              value={volume}
              onChange={handleVolumeChange}
            />
          </label>
          <button
            type="button"
            className="button-secondary diagnostics-toggle"
            onClick={() => setShowDiagnostics((current) => !current)}
          >
            {showDiagnostics ? "Hide Details" : "Connection Details"}
          </button>
          {showDiagnostics ? (
            <div className="diagnostic-card">
              <strong>Connection details</strong>
              {diagnostics.map((item, index) => (
                <p key={`${item}-${index}`} className="diagnostic-line">
                  {item}
                </p>
              ))}
            </div>
          ) : null}

          <div className="participant-section">
            <strong>People in this room</strong>
            <div className="listener-list">
              {participantList.length === 0 ? (
                <p className="empty-state">Room members will appear here.</p>
              ) : (
                participantList.map((user) => (
                  <div key={user.id} className="listener-pill participant-pill">
                    <span>{user.username}</span>
                    <strong>{user.role}</strong>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="participant-section">
            <strong>Room chat</strong>
            <div className="chat-feed">
              {chatMessages.length === 0 ? (
                <p className="empty-state">Messages shared in this room will appear here.</p>
              ) : (
                chatMessages.map((message) => (
                  <div key={message.id} className="chat-bubble">
                    <div className="chat-meta">
                      <strong>{message.senderName}</strong>
                      <span>{message.audience}</span>
                    </div>
                    <p>{message.message}</p>
                  </div>
                ))
              )}
            </div>
            <div className="chat-compose">
              <select
                className="text-input chat-select"
                value={chatAudience}
                onChange={(event) => setChatAudience(event.target.value)}
              >
                <option value="everyone">Message everyone</option>
                <option value="host">Message host only</option>
              </select>
              <input
                className="text-input"
                placeholder="Send a message"
                value={chatInput}
                maxLength={220}
                onChange={(event) => setChatInput(event.target.value)}
              />
              <button type="button" className="button-primary" onClick={handleSendChat}>
                Send
              </button>
            </div>
          </div>
        </div>
      </section>
    </AppShell>
  );
}
