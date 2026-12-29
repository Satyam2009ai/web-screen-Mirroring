(() => {
  const socket = io();
  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ],
    bundlePolicy: "max-bundle",
    iceCandidatePoolSize: 2,
  };

  const QUALITY_PRESETS = {
    "720p":  { width: 1280, height: 720,  fps: 60, bitrate: 4000000,  label: "720p" },
    "1080p": { width: 1920, height: 1080, fps: 60, bitrate: 8500000,  label: "1080p" },
    "4k":    { width: 3840, height: 2160, fps: 60, bitrate: 18000000, label: "4K" },
  };

  // Views
  const homeView = document.getElementById("homeView");
  const mirrorView = document.getElementById("mirrorView");
  const receiveView = document.getElementById("receiveView");
  const liveView = document.getElementById("liveView");

  // Mirror DOM
  const desktopOnlyMsg = document.getElementById("desktopOnlyMsg");
  const mirrorPinSection = document.getElementById("mirrorPinSection");
  const mirrorLiveSection = document.getElementById("mirrorLiveSection");
  const pinBoxesWrap = document.getElementById("pinBoxes");
  const pinInputs = Array.from(document.querySelectorAll(".pin-box"));
  const mirrorStatus = document.getElementById("mirrorStatus");
  const senderAudioBadge = document.getElementById("senderAudioBadge");
  const btnStartShare = document.getElementById("btnStartShare");
  const btnSenderStop = document.getElementById("btnSenderStop");

  // Receive DOM
  const boardPin = document.getElementById("boardPin");
  const boardTimer = document.getElementById("boardTimer");
  const ringProgress = document.getElementById("ringProgress");
  const btnRefreshPin = document.getElementById("btnRefreshPin");
  const qrBox = document.getElementById("qrBox");
  const boardWaitStatus = document.getElementById("boardWaitStatus");

  // Live Board DOM
  const zoomStage = document.getElementById("zoomStage");
  const remoteVideo = document.getElementById("remoteVideo");
  const freezeCanvas = document.getElementById("freezeCanvas");
  const drawCanvas = document.getElementById("drawCanvas");
  const laserCanvas = document.getElementById("laserCanvas");
  const blackoutLayer = document.getElementById("blackoutLayer");
  const statsHud = document.getElementById("statsHud");
  const statsText = document.getElementById("statsText");
  const signalDot = document.getElementById("signalDot");
  const unlockAudioBtn = document.getElementById("unlockAudioBtn");
  const boardToast = document.getElementById("boardToast");
  const boardControls = document.getElementById("boardControls");
  const btnQuickMute = document.getElementById("btnQuickMute");
  const fabToggle = document.getElementById("fabToggle");
  const fabMenu = document.getElementById("fabMenu");
  const drawBar = document.getElementById("drawBar");

  const RING_CIRCUMFERENCE = 2 * Math.PI * 114;

  // App state
  let currentRole = null; // "sender" | "receiver" | null
  let selectedQuality = "1080p";
  let senderStream = null;
  let senderHasAudio = false;
  let pc = null;
  let videoSender = null;
  let audioSender = null;
  let pendingCandidates = [];
  let pinAccepted = false;
  let cooldownTimer = null;

  // Receiver state
  let timerInterval = null;
  let statsInterval = null;
  let idleTimer = null;
  let toastTimer = null;
  let currentExpiresAt = 0;
  let currentTTL = 60;
  let clockOffset = 0;
  let timerPaused = false;
  let wakeLock = null;
  let userMuted = false; // Receiver audio ON by default

  // Board tools state
  let isFrozen = false;
  let isBlackout = false;
  let activeTool = "none"; // "none" | "laser" | "draw"
  let drawColor = "#22d3ee";
  let drawHistory = [];
  let isPointerDown = false;
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let lastDrawPoint = null;
  let laserTrail = [];
  let laserNeedsClear = false;

  const drawCtx = drawCanvas.getContext("2d");
  const laserCtx = laserCanvas.getContext("2d");

  function setView(name) {
    [homeView, mirrorView, receiveView].forEach((v) => v.classList.remove("active"));
    liveView.classList.add("hidden");
    window.neuronPaused = false;
    document.title = name === "live" ? "Live • PinMirror" : "PinMirror";

    if (name === "home") homeView.classList.add("active");
    if (name === "mirror") mirrorView.classList.add("active");
    if (name === "receive") receiveView.classList.add("active");
    if (name === "live") {
      liveView.classList.remove("hidden");
      window.neuronPaused = true;
      resizeOverlayCanvases();
      wakeBoardHUD();
    }
  }

  function supportsDesktopScreenShare() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  }

  function setMirrorStatus(text, type = "") {
    mirrorStatus.textContent = text;
    mirrorStatus.className = "status-text" + (type ? " " + type : "");
  }

  function showBoardToast(text, ms = 4500) {
    boardToast.textContent = text;
    boardToast.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      boardToast.classList.add("hidden");
    }, ms);
  }

  function resetPinBoxes() {
    pinInputs.forEach((inp) => (inp.value = ""));
    pinInputs[0].focus();
  }

  function getPinValue() {
    return pinInputs.map((i) => i.value.trim()).join("");
  }

  function shakePinBoxes() {
    pinBoxesWrap.classList.remove("shake");
    void pinBoxesWrap.offsetWidth;
    pinBoxesWrap.classList.add("shake");
  }

  function stopStatsMonitor() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  function cleanupPeer() {
    stopStatsMonitor();
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      try { pc.close(); } catch (_) {}
      pc = null;
    }
    videoSender = null;
    audioSender = null;
    pendingCandidates = [];
  }

  function cleanupSenderStream() {
    if (senderStream) {
      senderStream.getTracks().forEach((t) => {
        t.onended = null;
        try { t.stop(); } catch (_) {}
      });
      senderStream = null;
    }
    senderHasAudio = false;
  }

  async function requestWakeLock() {
    try {
      if ("wakeLock" in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => { wakeLock = null; });
      }
    } catch (_) {}
  }

  async function releaseWakeLock() {
    try {
      if (wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch (_) {}
  }

  function resetSenderUI() {
    cleanupPeer();
    cleanupSenderStream();
    pinAccepted = false;
    btnStartShare.classList.add("hidden");
    mirrorLiveSection.classList.add("hidden");
    mirrorPinSection.classList.remove("hidden");
    resetPinBoxes();
    setMirrorStatus("Type the 4-digit PIN shown on the board");
  }

  function updateMuteButton() {
    const effectivelyMuted = remoteVideo.muted;
    btnQuickMute.textContent = effectivelyMuted ? "🔇" : "🔊";
    btnQuickMute.classList.toggle("muted", effectivelyMuted);
    btnQuickMute.title = effectivelyMuted ? "Unmute (M)" : "Mute (M)";
  }

  function resetBoardLiveUI() {
    cleanupPeer();
    if (idleTimer) clearTimeout(idleTimer);
    if (toastTimer) clearTimeout(toastTimer);
    remoteVideo.srcObject = null;
    userMuted = false;
    remoteVideo.muted = false;
    senderHasAudio = false;
    unlockAudioBtn.classList.add("hidden");
    boardToast.classList.add("hidden");
    isFrozen = false;
    isBlackout = false;
    freezeCanvas.classList.add("hidden");
    remoteVideo.style.visibility = "visible";
    blackoutLayer.classList.add("hidden");
    activeTool = "none";
    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyZoomTransform();
    clearDrawCanvas();
    laserTrail = [];
    drawBar.classList.add("hidden");
    fabMenu.classList.add("hidden");
    boardControls.classList.remove("dimmed");
    statsHud.classList.remove("dimmed");
    statsText.textContent = "Connecting…";
    updateMuteButton();
    updateToolButtons();
    setSignal("green");
  }

  function setSignal(color) {
    signalDot.className = "signal-dot " + color;
  }

  function wakeBoardHUD() {
    boardControls.classList.remove("dimmed");
    statsHud.classList.remove("dimmed");
    if (idleTimer) clearTimeout(idleTimer);
    if (!liveView.classList.contains("hidden") && fabMenu.classList.contains("hidden") && activeTool === "none") {
      idleTimer = setTimeout(() => {
        if (!liveView.classList.contains("hidden") && fabMenu.classList.contains("hidden") && activeTool === "none") {
          boardControls.classList.add("dimmed");
          statsHud.classList.add("dimmed");
        }
      }, 5000);
    }
  }

  // Quality tuning (720p / 1080p / 4K @ smooth 60 FPS target)
  async function applySenderEncoding(mode) {
    const preset = QUALITY_PRESETS[mode] || QUALITY_PRESETS["1080p"];
    if (senderStream) {
      const vTrack = senderStream.getVideoTracks()[0];
      if (vTrack) {
        if ("contentHint" in vTrack) vTrack.contentHint = "motion";
        try {
          await vTrack.applyConstraints({
            width: { ideal: preset.width, max: preset.width },
            height: { ideal: preset.height, max: preset.height },
            frameRate: { ideal: preset.fps, max: 60 },
          });
        } catch (_) {}
      }
    }

    if (videoSender) {
      try {
        const params = videoSender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = preset.bitrate;
        params.encodings[0].maxFramerate = preset.fps;
        params.encodings[0].scaleResolutionDownBy = 1;
        if ("networkPriority" in params.encodings[0]) {
          params.encodings[0].networkPriority = "high";
        }
        params.degradationPreference = "maintain-framerate";
        await videoSender.setParameters(params);
      } catch (_) {}
    }

    if (audioSender) {
      try {
        const aParams = audioSender.getParameters();
        if (!aParams.encodings || !aParams.encodings.length) aParams.encodings = [{}];
        aParams.encodings[0].maxBitrate = 128000;
        await audioSender.setParameters(aParams);
      } catch (_) {}
    }
  }

  function selectQuality(mode) {
    selectedQuality = mode;
    document.querySelectorAll("[data-quality]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.quality === mode);
    });
    if (senderStream) {
      applySenderEncoding(mode);
      socket.emit("stream_meta", {
        has_audio: senderHasAudio,
        quality: QUALITY_PRESETS[mode].label,
      });
    }
  }

  document.querySelectorAll("[data-quality]").forEach((btn) => {
    btn.addEventListener("click", () => selectQuality(btn.dataset.quality));
  });

  // HOME NAVIGATION
  document.getElementById("btnMirror").addEventListener("click", () => {
    currentRole = "sender";
    setView("mirror");
    if (!supportsDesktopScreenShare()) {
      desktopOnlyMsg.classList.remove("hidden");
      mirrorPinSection.classList.add("hidden");
      return;
    }
    desktopOnlyMsg.classList.add("hidden");
    resetSenderUI();
  });

  document.getElementById("btnReceive").addEventListener("click", () => {
    currentRole = "receiver";
    setView("receive");
    boardWaitStatus.textContent = "Generating PIN…";
    requestWakeLock();
    socket.emit("receiver_create");
  });

  document.querySelectorAll("[data-back='home']").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (currentRole === "receiver") {
        stopTimer();
        resetBoardLiveUI();
        releaseWakeLock();
        socket.emit("receiver_close");
      } else if (currentRole === "sender") {
        if (senderStream) socket.emit("stop_session");
        else if (pinAccepted) socket.emit("sender_cancel");
        resetSenderUI();
      }
      currentRole = null;
      setView("home");
    });
  });

  // 4-DIGIT PIN INPUT (Auto-submit on 4th digit)
  pinInputs.forEach((input, idx) => {
    input.addEventListener("input", () => {
      input.value = input.value.replace(/\D/g, "").slice(0, 1);
      if (input.value && idx < 3) pinInputs[idx + 1].focus();
      const val = getPinValue();
      if (val.length === 4) submitPin(val);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !input.value && idx > 0) {
        pinInputs[idx - 1].value = "";
        pinInputs[idx - 1].focus();
      }
    });

    input.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = (e.clipboardData.getData("text") || "").replace(/\D/g, "").slice(0, 4);
      text.split("").forEach((ch, i) => { if (pinInputs[i]) pinInputs[i].value = ch; });
      if (text.length === 4) {
        pinInputs[3].focus();
        submitPin(text);
      }
    });
  });

  function submitPin(pin) {
    if (cooldownTimer) return;
    setMirrorStatus("Checking PIN…");
    socket.emit("sender_join_pin", { pin });
  }

  function startCooldown(sec) {
    if (cooldownTimer) clearInterval(cooldownTimer);
    let left = sec;
    pinInputs.forEach((i) => (i.disabled = true));
    setMirrorStatus(`Too many tries. Wait ${left}s.`, "error");
    cooldownTimer = setInterval(() => {
      left--;
      if (left <= 0) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
        pinInputs.forEach((i) => (i.disabled = false));
        resetPinBoxes();
        setMirrorStatus("Type the 4-digit PIN shown on the board");
      } else {
        setMirrorStatus(`Too many tries. Wait ${left}s.`, "error");
      }
    }, 1000);
  }

  // SCREEN + AUDIO CAPTURE (Sender)
  async function captureScreenWithAudio(preset) {
    const richConstraints = {
      video: {
        width: { ideal: preset.width, max: preset.width },
        height: { ideal: preset.height, max: preset.height },
        frameRate: { ideal: preset.fps, max: 60 },
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
      },
      systemAudio: "include",
      selfBrowserSurface: "exclude",
      surfaceSwitching: "include",
    };

    try {
      return await navigator.mediaDevices.getDisplayMedia(richConstraints);
    } catch (err) {
      // Do not retry if user denied permission or cancelled dialog
      if (err.name === "NotAllowedError" || err.name === "AbortError") {
        throw err;
      }
      // Fallback for browsers rejecting advanced audio/display hints
      return await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: preset.width },
          height: { ideal: preset.height },
          frameRate: { ideal: preset.fps },
        },
        audio: true,
      });
    }
  }

  async function tryStartShare(autoTriggered = false) {
    const startMs = Date.now();
    const preset = QUALITY_PRESETS[selectedQuality] || QUALITY_PRESETS["1080p"];
    try {
      senderStream = await captureScreenWithAudio(preset);
    } catch (err) {
      const elapsed = Date.now() - startMs;
      if (autoTriggered && err.name !== "AbortError" && elapsed < 600) {
        btnStartShare.classList.remove("hidden");
        setMirrorStatus("PIN matched! Click once to choose your screen.", "ok");
        return;
      }
      socket.emit("sender_cancel");
      resetSenderUI();
      setMirrorStatus("Screen sharing cancelled.", "error");
      return;
    }

    btnStartShare.classList.add("hidden");
    const vTrack = senderStream.getVideoTracks()[0];
    const audioTracks = senderStream.getAudioTracks();
    senderHasAudio = audioTracks.length > 0;

    if (senderHasAudio) {
      senderAudioBadge.textContent = "Audio On";
      senderAudioBadge.className = "audio-badge on";
    } else {
      senderAudioBadge.textContent = "No audio ticked in popup";
      senderAudioBadge.className = "audio-badge off";
    }

    if (vTrack) {
      if ("contentHint" in vTrack) vTrack.contentHint = "motion";
      vTrack.onended = () => {
        socket.emit("stop_session");
        resetSenderUI();
      };
    }

    cleanupPeer();
    pc = new RTCPeerConnection(ICE_CONFIG);

    senderStream.getTracks().forEach((track) => {
      const s = pc.addTrack(track, senderStream);
      if (track.kind === "video") videoSender = s;
      if (track.kind === "audio") audioSender = s;
    });

    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit("webrtc_ice", { candidate: e.candidate });
    };

    pc.oniceconnectionstatechange = () => {
      if (pc && (pc.iceConnectionState === "failed" || pc.iceConnectionState === "closed")) {
        socket.emit("stop_session");
        resetSenderUI();
        setMirrorStatus("Connection lost. Enter the new PIN.", "error");
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    socket.emit("stream_meta", {
      has_audio: senderHasAudio,
      quality: preset.label,
    });
    socket.emit("webrtc_offer", { sdp: pc.localDescription });

    mirrorPinSection.classList.add("hidden");
    mirrorLiveSection.classList.remove("hidden");
  }

  btnStartShare.addEventListener("click", () => tryStartShare(false));

  btnSenderStop.addEventListener("click", () => {
    socket.emit("stop_session");
    resetSenderUI();
  });

  // RECEIVER TIMER & QR
  function renderQR(pin) {
    qrBox.innerHTML = "";
    const url = `${window.location.origin}/?mode=mirror&pin=${pin}`;
    if (typeof QRCode !== "undefined") {
      new QRCode(qrBox, {
        text: url,
        width: 150,
        height: 150,
        colorDark: "#0f172a",
        colorLight: "#ffffff",
        correctLevel: QRCode.CorrectLevel.M,
      });
    } else {
      qrBox.textContent = pin;
    }
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function applyBoardPin(pin, expiresAt, serverNow, ttl) {
    clockOffset = serverNow - Date.now() / 1000;
    currentExpiresAt = expiresAt;
    currentTTL = ttl || 60;
    timerPaused = false;
    boardPin.textContent = pin;
    boardWaitStatus.textContent = "Waiting for presenter…";
    renderQR(pin);

    stopTimer();
    updateRing();
    timerInterval = setInterval(updateRing, 200);
  }

  function updateRing() {
    if (timerPaused) return;
    const nowServer = Date.now() / 1000 + clockOffset;
    const left = Math.max(0, currentExpiresAt - nowServer);
    const secs = Math.ceil(left);
    boardTimer.textContent = `${secs}s`;

    const fraction = Math.min(1, left / currentTTL);
    ringProgress.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));

    ringProgress.classList.remove("amber", "red");
    if (left <= 10) ringProgress.classList.add("red");
    else if (left <= 20) ringProgress.classList.add("amber");
  }

  btnRefreshPin.addEventListener("click", () => {
    socket.emit("receiver_refresh_pin");
  });

  // RECEIVER PLAYBACK & LIVE STATS
  async function startRemotePlayback() {
    remoteVideo.muted = userMuted;
    updateMuteButton();
    try {
      await remoteVideo.play();
      unlockAudioBtn.classList.add("hidden");
    } catch (_) {
      // Browser blocked unmuted autoplay -> keep video playing muted & show 1-tap audio pill
      remoteVideo.muted = true;
      updateMuteButton();
      try { await remoteVideo.play(); } catch (__) {}
      unlockAudioBtn.classList.remove("hidden");
    }
  }

  function toggleBoardMute() {
    userMuted = !remoteVideo.muted;
    remoteVideo.muted = userMuted;
    unlockAudioBtn.classList.add("hidden");
    if (!userMuted) {
      remoteVideo.play().catch(() => {});
    }
    updateMuteButton();
    wakeBoardHUD();
  }

  btnQuickMute.addEventListener("click", toggleBoardMute);

  unlockAudioBtn.addEventListener("click", () => {
    userMuted = false;
    remoteVideo.muted = false;
    remoteVideo.play().catch(() => {});
    unlockAudioBtn.classList.add("hidden");
    updateMuteButton();
    wakeBoardHUD();
  });

  function startStatsMonitor() {
    stopStatsMonitor();
    statsInterval = setInterval(async () => {
      if (!pc) return;
      try {
        const stats = await pc.getStats();
        let fps = null;
        let rttMs = null;

        stats.forEach((report) => {
          if (report.type === "inbound-rtp" && report.kind === "video") {
            if (typeof report.framesPerSecond === "number") fps = Math.round(report.framesPerSecond);
          }
          if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
            if (typeof report.currentRoundTripTime === "number") {
              rttMs = Math.round(report.currentRoundTripTime * 1000);
            }
          }
        });

        const w = remoteVideo.videoWidth;
        const h = remoteVideo.videoHeight;
        const parts = [];
        if (w && h) parts.push(`${h >= 2000 ? "4K" : h + "p"}`);
        if (fps !== null) parts.push(`${fps} fps`);
        if (rttMs !== null) parts.push(`${rttMs} ms`);
        statsText.textContent = parts.length ? parts.join(" • ") : "Live";

        if (rttMs !== null) {
          if (rttMs < 120) setSignal("green");
          else if (rttMs < 280) setSignal("yellow");
          else setSignal("red");
        }
      } catch (_) {}
    }, 2000);
  }

  // SOCKET EVENTS
  socket.on("room_created", (data) => {
    applyBoardPin(data.pin, data.expires_at, data.server_now, data.ttl);
  });

  socket.on("pin_updated", (data) => {
    if (currentRole !== "receiver") return;
    resetBoardLiveUI();
    setView("receive");
    applyBoardPin(data.pin, data.expires_at, data.server_now, data.ttl);
    if (data.reason === "cancelled") boardWaitStatus.textContent = "Presenter cancelled — new PIN ready";
    if (data.reason === "join_timeout") boardWaitStatus.textContent = "Join timed out — new PIN ready";
  });

  socket.on("sender_joining", () => {
    if (currentRole !== "receiver") return;
    timerPaused = true;
    boardWaitStatus.textContent = "Connecting presenter…";
  });

  socket.on("stream_meta", (data) => {
    if (currentRole !== "receiver" || !data) return;
    senderHasAudio = !!data.has_audio;
    if (!senderHasAudio) {
      showBoardToast("No audio shared — tick 'Share audio' on laptop", 6000);
    }
  });

  socket.on("pin_accepted", () => {
    if (currentRole !== "sender") return;
    pinAccepted = true;
    setMirrorStatus("PIN matched! Opening screen picker…", "ok");
    tryStartShare(true);
  });

  socket.on("pin_rejected", (data) => {
    if (currentRole !== "sender") return;
    shakePinBoxes();
    if (data.cooldown) {
      startCooldown(data.cooldown);
      return;
    }
    resetPinBoxes();
    setMirrorStatus(data.message || "Invalid PIN.", "error");
  });

  socket.on("join_timeout", (data) => {
    if (currentRole !== "sender") return;
    resetSenderUI();
    setMirrorStatus(data.message || "Timed out.", "error");
  });

  socket.on("session_ended", (data) => {
    if (currentRole === "sender") {
      resetSenderUI();
      setMirrorStatus(data.message || "Session ended.", "error");
    } else if (currentRole === "receiver") {
      resetBoardLiveUI();
      setView("receive");
    }
  });

  socket.on("webrtc_offer", async (data) => {
    if (currentRole !== "receiver" || !data.sdp) return;
    cleanupPeer();
    pc = new RTCPeerConnection(ICE_CONFIG);

    pc.onicecandidate = (e) => {
      if (e.candidate) socket.emit("webrtc_ice", { candidate: e.candidate });
    };

    pc.ontrack = (e) => {
      const stream = e.streams && e.streams[0] ? e.streams[0] : null;
      if (stream) {
        if (remoteVideo.srcObject !== stream) {
          remoteVideo.srcObject = stream;
          startRemotePlayback();
        }
      } else {
        if (!(remoteVideo.srcObject instanceof MediaStream)) {
          remoteVideo.srcObject = new MediaStream();
        }
        remoteVideo.srcObject.addTrack(e.track);
        startRemotePlayback();
      }

      if (e.track && e.track.kind === "audio") {
        senderHasAudio = true;
        boardToast.classList.add("hidden");
      }

      stopTimer();
      if (liveView.classList.contains("hidden")) {
        setView("live");
      }
      startStatsMonitor();
    };

    pc.oniceconnectionstatechange = () => {
      if (!pc) return;
      const st = pc.iceConnectionState;
      if (st === "connected" || st === "completed") setSignal("green");
      else if (st === "checking" || st === "disconnected") setSignal("yellow");
      else if (st === "failed" || st === "closed") {
        setSignal("red");
        socket.emit("stop_session");
      }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    for (const c of pendingCandidates) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
    pendingCandidates = [];

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit("webrtc_answer", { sdp: pc.localDescription });
  });

  socket.on("webrtc_answer", async (data) => {
    if (currentRole !== "sender" || !pc || !data.sdp) return;
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    for (const c of pendingCandidates) {
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
    pendingCandidates = [];
    // Apply bitrate & 60 FPS encoding AFTER answer is set
    applySenderEncoding(selectedQuality);
  });

  socket.on("webrtc_ice", async (data) => {
    if (!data || !data.candidate) return;
    if (!pc || !pc.remoteDescription) {
      pendingCandidates.push(data.candidate);
      return;
    }
    try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (_) {}
  });

  // BOARD PRESENTATION TOOLS
  function resizeOverlayCanvases() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (drawCanvas.width !== w || drawCanvas.height !== h) {
      drawCanvas.width = w;
      drawCanvas.height = h;
      laserCanvas.width = w;
      laserCanvas.height = h;
      drawHistory = [];
    }
  }

  function clearDrawCanvas() {
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    drawHistory = [];
  }

  function saveDrawSnapshot() {
    if (drawCanvas.width <= 0 || drawCanvas.height <= 0) return;
    try {
      drawHistory.push(drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height));
      if (drawHistory.length > 15) drawHistory.shift();
    } catch (_) {}
  }

  function undoDraw() {
    if (!drawHistory.length) {
      clearDrawCanvas();
      return;
    }
    const snap = drawHistory.pop();
    drawCtx.putImageData(snap, 0, 0);
  }

  function applyZoomTransform() {
    zoomStage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale}) translateZ(0)`;
  }

  function updateToolButtons() {
    document.getElementById("toolFreeze").classList.toggle("active", isFrozen);
    document.getElementById("toolLaser").classList.toggle("active", activeTool === "laser");
    document.getElementById("toolDraw").classList.toggle("active", activeTool === "draw");
    document.getElementById("toolBlackout").classList.toggle("active", isBlackout);
    drawBar.classList.toggle("hidden", activeTool !== "draw");
    drawCanvas.style.pointerEvents = (activeTool !== "none" || zoomScale > 1) ? "auto" : "none";
  }

  function toggleFreeze() {
    isFrozen = !isFrozen;
    if (isFrozen && remoteVideo.videoWidth > 0) {
      freezeCanvas.width = remoteVideo.videoWidth;
      freezeCanvas.height = remoteVideo.videoHeight;
      const fCtx = freezeCanvas.getContext("2d");
      fCtx.drawImage(remoteVideo, 0, 0, freezeCanvas.width, freezeCanvas.height);
      freezeCanvas.classList.remove("hidden");
      remoteVideo.style.visibility = "hidden";
    } else {
      isFrozen = false;
      freezeCanvas.classList.add("hidden");
      remoteVideo.style.visibility = "visible";
    }
    updateToolButtons();
    wakeBoardHUD();
  }

  function toggleBlackout() {
    isBlackout = !isBlackout;
    blackoutLayer.classList.toggle("hidden", !isBlackout);
    updateToolButtons();
    wakeBoardHUD();
  }

  function getCanvasCoords(e) {
    const rect = drawCanvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (drawCanvas.width / rect.width),
      y: (e.clientY - rect.top) * (drawCanvas.height / rect.height),
    };
  }

  fabToggle.addEventListener("click", () => {
    fabMenu.classList.toggle("hidden");
    wakeBoardHUD();
  });

  document.getElementById("toolFreeze").addEventListener("click", toggleFreeze);

  document.getElementById("toolLaser").addEventListener("click", () => {
    activeTool = activeTool === "laser" ? "none" : "laser";
    updateToolButtons();
    wakeBoardHUD();
  });

  document.getElementById("toolDraw").addEventListener("click", () => {
    activeTool = activeTool === "draw" ? "none" : "draw";
    updateToolButtons();
    wakeBoardHUD();
  });

  document.querySelectorAll(".color-dot").forEach((dot) => {
    dot.addEventListener("click", () => {
      drawColor = dot.dataset.color;
      document.querySelectorAll(".color-dot").forEach((d) => d.classList.remove("active"));
      dot.classList.add("active");
    });
  });

  document.getElementById("btnUndoDraw").addEventListener("click", undoDraw);
  document.getElementById("btnClearDraw").addEventListener("click", clearDrawCanvas);

  document.getElementById("toolZoomIn").addEventListener("click", () => {
    zoomScale = Math.min(3, +(zoomScale + 0.25).toFixed(2));
    applyZoomTransform();
    updateToolButtons();
    wakeBoardHUD();
  });

  document.getElementById("toolZoomOut").addEventListener("click", () => {
    zoomScale = Math.max(1, +(zoomScale - 0.25).toFixed(2));
    if (zoomScale === 1) { panX = 0; panY = 0; }
    applyZoomTransform();
    updateToolButtons();
    wakeBoardHUD();
  });

  document.getElementById("toolBlackout").addEventListener("click", toggleBlackout);
  blackoutLayer.addEventListener("click", toggleBlackout);

  document.getElementById("toolFullscreen").addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  });

  document.getElementById("toolStop").addEventListener("click", () => {
    socket.emit("stop_session");
    resetBoardLiveUI();
    setView("receive");
  });

  // Wake auto-dim HUD on activity
  liveView.addEventListener("pointermove", wakeBoardHUD, { passive: true });
  liveView.addEventListener("pointerdown", wakeBoardHUD, { passive: true });

  // Board keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (liveView.classList.contains("hidden")) return;
    const k = e.key.toLowerCase();
    if (k === "m") toggleBoardMute();
    else if (k === "f") toggleFreeze();
    else if (k === "b") toggleBlackout();
    else if (k === "l") { activeTool = activeTool === "laser" ? "none" : "laser"; updateToolButtons(); wakeBoardHUD(); }
    else if (k === "d") { activeTool = activeTool === "draw" ? "none" : "draw"; updateToolButtons(); wakeBoardHUD(); }
    else if (k === "c") clearDrawCanvas();
    else if (k === "escape") {
      if (isBlackout) toggleBlackout();
      else if (activeTool !== "none") { activeTool = "none"; updateToolButtons(); }
    }
  });

  // POINTER INTERACTIONS (Draw / Laser / Pan)
  drawCanvas.addEventListener("pointerdown", (e) => {
    isPointerDown = true;
    drawCanvas.setPointerCapture(e.pointerId);
    const p = getCanvasCoords(e);
    if (activeTool === "draw") {
      saveDrawSnapshot();
      lastDrawPoint = p;
    } else if (activeTool === "laser") {
      laserTrail.push({ x: p.x, y: p.y, life: 1 });
      laserNeedsClear = true;
    } else if (zoomScale > 1) {
      panStartX = e.clientX - panX;
      panStartY = e.clientY - panY;
    }
  });

  drawCanvas.addEventListener("pointermove", (e) => {
    if (!isPointerDown) return;
    const p = getCanvasCoords(e);
    if (activeTool === "draw" && lastDrawPoint) {
      drawCtx.strokeStyle = drawColor;
      drawCtx.lineWidth = 4;
      drawCtx.lineCap = "round";
      drawCtx.lineJoin = "round";
      drawCtx.beginPath();
      drawCtx.moveTo(lastDrawPoint.x, lastDrawPoint.y);
      drawCtx.lineTo(p.x, p.y);
      drawCtx.stroke();
      lastDrawPoint = p;
    } else if (activeTool === "laser") {
      laserTrail.push({ x: p.x, y: p.y, life: 1 });
      laserNeedsClear = true;
    } else if (zoomScale > 1) {
      panX = e.clientX - panStartX;
      panY = e.clientY - panStartY;
      applyZoomTransform();
    }
  });

  function endPointer() {
    isPointerDown = false;
    lastDrawPoint = null;
  }

  drawCanvas.addEventListener("pointerup", endPointer);
  drawCanvas.addEventListener("pointercancel", endPointer);

  // Laser animation loop (clears canvas only when needed to save GPU)
  function laserLoop() {
    if (!liveView.classList.contains("hidden") && (laserTrail.length > 0 || laserNeedsClear)) {
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);
      laserTrail = laserTrail.filter((pt) => pt.life > 0.04);
      for (const pt of laserTrail) {
        pt.life *= 0.86;
        laserCtx.beginPath();
        laserCtx.arc(pt.x, pt.y, 7 + (1 - pt.life) * 4, 0, Math.PI * 2);
        laserCtx.fillStyle = `rgba(251, 113, 133, ${pt.life})`;
        laserCtx.shadowColor = "rgba(239, 68, 68, 0.9)";
        laserCtx.shadowBlur = 18;
        laserCtx.fill();
        laserCtx.shadowBlur = 0;
      }
      if (laserTrail.length === 0) laserNeedsClear = false;
    }
    requestAnimationFrame(laserLoop);
  }
  laserLoop();

  window.addEventListener("resize", () => {
    if (!liveView.classList.contains("hidden")) resizeOverlayCanvases();
  });

  // Auto-open Mirror view if launched from QR URL (?mode=mirror&pin=1234)
  const params = new URLSearchParams(window.location.search);
  const urlMode = params.get("mode");
  const urlPin = (params.get("pin") || "").replace(/\D/g, "").slice(0, 4);
  if (urlMode === "mirror") {
    document.getElementById("btnMirror").click();
    if (urlPin.length === 4 && supportsDesktopScreenShare()) {
      urlPin.split("").forEach((d, i) => { pinInputs[i].value = d; });
      submitPin(urlPin);
    }
  }
})();
