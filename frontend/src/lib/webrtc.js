function getRtcConfig() {
  let extraIceServers = [];

  try {
    const raw = import.meta.env.VITE_TURN_SERVERS;
    if (raw) {
      extraIceServers = JSON.parse(raw);
    }
  } catch {
    // Invalid TURN config; fall through with STUN only.
  }

  return {
    iceServers: [
      {
        urls: ["stun:stun.l.google.com:19302"]
      },
      ...extraIceServers
    ]
  };
}

export function createPeerConnection({ onIceCandidate, onTrack }) {
  const peerConnection = new RTCPeerConnection(getRtcConfig());

  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      onIceCandidate(event.candidate);
    }
  };

  peerConnection.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      onTrack(event.streams[0]);
    }
  };

  return peerConnection;
}

export async function captureHostAudio(audioSourceMode) {
  if (audioSourceMode === "microphone") {
    return navigator.mediaDevices.getUserMedia({
      audio: true,
      video: false
    });
  }

  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error(
      "getDisplayMedia not supported. Use Chrome/Edge 107+ for device audio capture."
    );
  }

  const audioConstraints = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false
  };

  const tryGetDisplayMedia = (videoConstraint) =>
    navigator.mediaDevices.getDisplayMedia({
      video: videoConstraint,
      audio: audioConstraints
    });

  try {
    return await tryGetDisplayMedia(false);
  } catch (e1) {
    console.warn("getDisplayMedia(video:false) failed, trying minimal video:", e1);
    try {
      return await tryGetDisplayMedia({ width: { ideal: 1 }, height: { ideal: 1 } });
    } catch (e2) {
      console.error("getDisplayMedia(minimal video) also failed:", e2);
      throw new Error(
        "Could not capture device audio. Make sure you select a tab/window with audio playing in the picker."
      );
    }
  }
}
