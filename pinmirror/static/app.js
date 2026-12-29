(() => {
  const socket = io();
  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
    ],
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
  const btnAudioOpt = document.getElementById("btnAudioOpt");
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
  const signalDot = document.getElementById("signalDot");
  const fabToggle = document.getElementById("fabToggle");
  const fabMenu = document.getElementById("fabMenu");
  const drawBar = document.getElementById("drawBar");

  const RING_CIRCUMFERENCE = 2 * Math.PI * 114;

  // App state
  let currentRole = null; // "sender" | "receiver" | null
  let selectedQuality = "slides";
  let includeAudio = false;
  let senderStream = null;
  let pc = null;
  let videoSender = null;
  let pendingCandidates = [];
  let pinAccepted = false;
  let cooldownTimer = null;

  // Receiver timer state
  let timerInterval = null;
  let currentExpiresAt = 0;
  let currentTTL = 60;
  let clockOffset = 0; // server_now - local_now
  let timerPaused = false;
  let wakeLock = null;
  let qrInstance = null;

  // Board tools state
  let isFrozen = false;
  let isBlackout = false;
  let activeTool = "none"; // "none" | "laser" | "draw"
  let drawColor = "#22d3ee";
  let isPointerDown = false;
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let lastDrawPoint = null;
  let laserTrail = [];

  const drawCtx = drawCanvas.getContext("2d");
  const laserCtx = laserCanvas.getContext("2d");

  function setView(name) {
    [homeView, mirrorView, receiveView].forEach((v) => v.classList.remove("active"));
    liveView.classList.add("hidden");
    window.neuronPaused = false;

    if (name === "home") homeView.classList.add("active");
    if (name === "mirror") mirrorView.classList.add("active");
    if (name === "receive") receiveView.classList.add("active");
    if (name === "live") {
      liveView.classList.remove("hidden");
      window.neuronPaused = true;
      resizeOverlayCanvases();
    }
  }

  function supportsDesktopScreenShare() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  }

  function setMirrorStatus(text, type = "") {
    mirrorStatus.textContent = text;
    mirrorStatus.className = "status-text" + (type ? " " + type : "");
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

  function cleanupPeer() {
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      try { pc.close(); } catch (_) {}
      pc = null;
    }
    videoSender = null;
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

  function resetBoardLiveUI() {
    cleanupPeer();
    remoteVideo.srcObject = null;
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
    updateToolButtons();
    setSignal("green");
  }

  function setSignal(color) {
    signalDot.className = "signal-dot " + color;
  }

  function applyQualityPills(mode) {
    selectedQuality = mode;
    document.querySelectorAll("[data-quality]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.quality === mode);
    });
    if (videoSender) {
      const track = senderStream ? senderStream.getVideoTracks()[0] : null;
      if (track && "contentHint" in track) {
        track.contentHint = mode === "slides" ? "detail" : "motion";
      }
      try {
        const params = videoSender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxFramerate = mode === "slides" ? 15 : 30;
        params.degradationPreference = mode === "slides" ? "maintain-resolution" : "maintain-framerate";
        videoSender.setParameters(params).catch(() => {});
      } catch (_) {}
    }
  }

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
        cleanupPeer();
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

  // QUALITY & AUDIO TOGGLES
  document.querySelectorAll("[data-quality]").forEach((btn) => {
    btn.addEventListener("click", () => applyQualityPills(btn.dataset.quality));
  });

  btnAudioOpt.addEventListener("click", () => {
    includeAudio = !includeAudio;
    btnAudioOpt.classList.toggle("active", includeAudio);
    btnAudioOpt.textContent = includeAudio ? "Audio On" : "Audio Off";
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

  // SCREEN SHARE START
  async function tryStartShare(autoTriggered = false) {
    const startMs = Date.now();
    try {
      const fps = selectedQuality === "slides" ? 15 : 30;
      senderStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: fps, max: fps },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: includeAudio,
      });
    } catch (err) {
      const elapsed = Date.now() - startMs;
      // If auto-triggered failed almost immediately, browser blocked popup without direct click -> show 1-click button
      if (autoTriggered && elapsed < 400) {
        btnStartShare.classList.remove("hidden");
        setMirrorStatus("PIN matched! Click once to choose your screen.", "ok");
        return;
      }
      // User dismissed picker
      socket.emit("sender_cancel");
      resetSenderUI();
      setMirrorStatus("Screen sharing cancelled.", "error");
      return;
    }

    btnStartShare.classList.add("hidden");
    const vTrack = senderStream.getVideoTracks()[0];
    if (vTrack) {
      if ("contentHint" in vTrack) {
        vTrack.contentHint = selectedQuality === "slides" ? "detail" : "motion";
      }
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
      qrInstance = new QRCode(qrBox, {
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
      if (e.streams && e.streams[0]) {
        remoteVideo.srcObject = e.streams[0];
        remoteVideo.play().catch(() => {});
        stopTimer();
        setView("live");
        setSignal("green");
      }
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
    }
  }

  function clearDrawCanvas() {
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
  }

  function applyZoomTransform() {
    zoomStage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
  }

  function updateToolButtons() {
    document.getElementById("toolFreeze").classList.toggle("active", isFrozen);
    document.getElementById("toolLaser").classList.toggle("active", activeTool === "laser");
    document.getElementById("toolDraw").classList.toggle("active", activeTool === "draw");
    document.getElementById("toolBlackout").classList.toggle("active", isBlackout);
    drawBar.classList.toggle("hidden", activeTool !== "draw");
    drawCanvas.style.pointerEvents = (activeTool !== "none" || zoomScale > 1) ? "auto" : "none";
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
  });

  document.getElementById("toolFreeze").addEventListener("click", () => {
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
  });

  document.getElementById("toolLaser").addEventListener("click", () => {
    activeTool = activeTool === "laser" ? "none" : "laser";
    updateToolButtons();
  });

  document.getElementById("toolDraw").addEventListener("click", () => {
    activeTool = activeTool === "draw" ? "none" : "draw";
    updateToolButtons();
  });

  document.querySelectorAll(".color-dot").forEach((dot) => {
    dot.addEventListener("click", () => {
      drawColor = dot.dataset.color;
      document.querySelectorAll(".color-dot").forEach((d) => d.classList.remove("active"));
      dot.classList.add("active");
    });
  });

  document.getElementById("btnClearDraw").addEventListener("click", clearDrawCanvas);

  document.getElementById("toolZoomIn").addEventListener("click", () => {
    zoomScale = Math.min(3, +(zoomScale + 0.25).toFixed(2));
    applyZoomTransform();
    updateToolButtons();
  });

  document.getElementById("toolZoomOut").addEventListener("click", () => {
    zoomScale = Math.max(1, +(zoomScale - 0.25).toFixed(2));
    if (zoomScale === 1) { panX = 0; panY = 0; }
    applyZoomTransform();
    updateToolButtons();
  });

  document.getElementById("toolBlackout").addEventListener("click", () => {
    isBlackout = !isBlackout;
    blackoutLayer.classList.toggle("hidden", !isBlackout);
    updateToolButtons();
  });

  blackoutLayer.addEventListener("click", () => {
    isBlackout = false;
    blackoutLayer.classList.add("hidden");
    updateToolButtons();
  });

  document.getElementById("toolMute").addEventListener("click", (e) => {
    remoteVideo.muted = !remoteVideo.muted;
    e.currentTarget.textContent = remoteVideo.muted ? "🔇" : "🔊";
  });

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

  // POINTER INTERACTIONS (Draw / Laser / Pan)
  drawCanvas.addEventListener("pointerdown", (e) => {
    isPointerDown = true;
    drawCanvas.setPointerCapture(e.pointerId);
    const p = getCanvasCoords(e);
    if (activeTool === "draw") {
      lastDrawPoint = p;
    } else if (activeTool === "laser") {
      laserTrail.push({ x: p.x, y: p.y, life: 1 });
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

  // Laser animation fade loop
  function laserLoop() {
    if (!liveView.classList.contains("hidden") && laserTrail.length > 0) {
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
    } else if (laserCanvas.width) {
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);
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
