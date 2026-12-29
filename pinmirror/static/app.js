(() => {
  const SESSION_KEY = "pinmirror_session_v3";
  const socket = io({ reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 1000, reconnectionDelayMax: 4000 });

  const ICE_CONFIG = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
    ],
    bundlePolicy: "max-bundle",
    iceCandidatePoolSize: 2,
  };

  // Adaptive quality ladder (prefers >= 720p; 480p only for rare severe network drops)
  const ABR_TIERS = [
    { name: "480p", targetH: 480,  fps: 24, maxBitrate: 1100000 },
    { name: "720p", targetH: 720,  fps: 45, maxBitrate: 2800000 },
    { name: "1080p", targetH: 1080, fps: 60, maxBitrate: 6000000 },
    { name: "4K",   targetH: 2160, fps: 60, maxBitrate: 14000000 },
  ];

  // Views
  const homeView = document.getElementById("homeView");
  const mirrorView = document.getElementById("mirrorView");
  const receiveView = document.getElementById("receiveView");
  const liveView = document.getElementById("liveView");
  const thankYouView = document.getElementById("thankYouView");

  // Mirror DOM
  const mirrorBackBtn = document.getElementById("mirrorBackBtn");
  const mirrorLogoutBtn = document.getElementById("mirrorLogoutBtn");
  const desktopOnlyMsg = document.getElementById("desktopOnlyMsg");
  const mirrorPinControls = document.getElementById("mirrorPinControls");
  const mirrorPinSection = document.getElementById("mirrorPinSection");
  const mirrorLiveSection = document.getElementById("mirrorLiveSection");
  const pinBoxesWrap = document.getElementById("pinBoxes");
  const pinInputs = Array.from(document.querySelectorAll(".pin-box"));
  const mirrorStatus = document.getElementById("mirrorStatus");
  const senderLiveMsg = document.getElementById("senderLiveMsg");
  const senderAutoBadge = document.getElementById("senderAutoBadge");
  const senderAudioBadge = document.getElementById("senderAudioBadge");
  const btnStartShare = document.getElementById("btnStartShare");
  const btnResumeShare = document.getElementById("btnResumeShare");

  // Receive DOM
  const boardPin = document.getElementById("boardPin");
  const boardTimer = document.getElementById("boardTimer");
  const ringProgress = document.getElementById("ringProgress");
  const btnRefreshPin = document.getElementById("btnRefreshPin");
  const qrBox = document.getElementById("qrBox");
  const boardWaitStatus = document.getElementById("boardWaitStatus");

  // Live Board DOM
  const boardLogoutBtn = document.getElementById("boardLogoutBtn");
  const zoomStage = document.getElementById("zoomStage");
  const remoteVideo = document.getElementById("remoteVideo");
  const freezeCanvas = document.getElementById("freezeCanvas");
  const drawCanvas = document.getElementById("drawCanvas");
  const laserCanvas = document.getElementById("laserCanvas");
  const eraserCursor = document.getElementById("eraserCursor");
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

  // Tool Drawers DOM
  const penDrawer = document.getElementById("penDrawer");
  const eraserDrawer = document.getElementById("eraserDrawer");
  const laserDrawer = document.getElementById("laserDrawer");
  const penSizeSlider = document.getElementById("penSizeSlider");
  const penPreviewDot = document.getElementById("penPreviewDot");
  const penSizeVal = document.getElementById("penSizeVal");
  const penCustomColor = document.getElementById("penCustomColor");
  const btnHighlighter = document.getElementById("btnHighlighter");
  const eraserSizeSlider = document.getElementById("eraserSizeSlider");
  const eraserPreviewDot = document.getElementById("eraserPreviewDot");
  const eraserSizeVal = document.getElementById("eraserSizeVal");

  // Modal & Thank You DOM
  const logoutModal = document.getElementById("logoutModal");
  const btnLogoutCancel = document.getElementById("btnLogoutCancel");
  const btnLogoutConfirm = document.getElementById("btnLogoutConfirm");
  const btnBackHome = document.getElementById("btnBackHome");

  const RING_CIRCUMFERENCE = 2 * Math.PI * 114;

  // App state
  let currentRole = null; // "sender" | "receiver" | null
  let activeSession = null; // { room_id, role, token }
  let senderStream = null;
  let senderHasAudio = false;
  let pc = null;
  let videoSender = null;
  let audioSender = null;
  let pendingCandidates = [];
  let pinAccepted = false;
  let cooldownTimer = null;

  // ABR state (sender)
  let abrInterval = null;
  let currentTierIdx = 1; // start smoothly at 720p (fast visible first frame!)
  let goodStreak = 0;
  let badStreak = 0;
  let severeBadStreak = 0;
  let prevPacketsLost = null;
  let prevPacketsSent = null;

  // Receiver state
  let timerInterval = null;
  let statsInterval = null;
  let blankWatchdog = null;
  let blankRetries = 0;
  let idleTimer = null;
  let toastTimer = null;
  let currentExpiresAt = 0;
  let currentTTL = 60;
  let clockOffset = 0;
  let timerPaused = false;
  let wakeLock = null;
  let userMuted = false;

  // Board tools state
  let isFrozen = false;
  let isBlackout = false;
  let activeTool = "none"; // "none" | "laser" | "draw" | "eraser"
  let penColor = "#22d3ee";
  let penSize = 4;
  let isHighlighter = false;
  let eraserSize = 28;
  let laserColor = "#ff3b5c";
  let laserRadius = 48;
  let drawHistory = [];
  let isPointerDown = false;
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let lastDrawPoint = null;
  let lastLaserPoint = null;
  let laserDotPos = null;
  let laserDotLife = 0;
  let focusPulses = []; // { x, y, r, color, age, duration }
  let laserNeedsClear = false;

  const drawCtx = drawCanvas.getContext("2d");
  const laserCtx = laserCanvas.getContext("2d");

  // ---------- SESSION PERSISTENCE (Screen sleep safe, per-tab isolated) ----------
  function saveSession(obj) {
    activeSession = obj;
    try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(obj)); } catch (_) {}
  }

  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function clearSession() {
    activeSession = null;
    try { sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
  }

  // ---------- VIEWS & HELPERS ----------
  function setView(name) {
    [homeView, mirrorView, receiveView, thankYouView].forEach((v) => v.classList.remove("active"));
    liveView.classList.add("hidden");
    window.neuronPaused = false;
    document.title = name === "live" ? "Live • PinMirror" : "PinMirror";

    if (name === "home") homeView.classList.add("active");
    if (name === "mirror") mirrorView.classList.add("active");
    if (name === "receive") receiveView.classList.add("active");
    if (name === "thanks") {
      thankYouView.classList.add("active");
      setTimeout(() => window.triggerNeuronBurst?.(), 80);
    }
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
    toastTimer = setTimeout(() => boardToast.classList.add("hidden"), ms);
  }

  function resetPinBoxes() {
    pinInputs.forEach((inp) => {
      inp.value = "";
      inp.classList.remove("filled");
    });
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

  function stopABR() {
    if (abrInterval) {
      clearInterval(abrInterval);
      abrInterval = null;
    }
    prevPacketsLost = null;
    prevPacketsSent = null;
    goodStreak = 0;
    badStreak = 0;
    severeBadStreak = 0;
  }

  function stopStatsMonitor() {
    if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
    }
  }

  function clearBlankWatchdog() {
    if (blankWatchdog) {
      clearTimeout(blankWatchdog);
      blankWatchdog = null;
    }
  }

  function cleanupPeer(clearQueue = true) {
    stopABR();
    stopStatsMonitor();
    clearBlankWatchdog();
    if (pc) {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.oniceconnectionstatechange = null;
      try { pc.close(); } catch (_) {}
      pc = null;
    }
    videoSender = null;
    audioSender = null;
    if (clearQueue) pendingCandidates = [];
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

  // Re-acquire WakeLock & recover dropped links right after screen wakes up
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (currentRole === "receiver" || (currentRole === "sender" && activeSession)) {
      requestWakeLock();
    }
    if (!socket.connected) socket.connect();

    // Sender awake recovery: if stream died during sleep but session still paired -> show Resume Share (NO PIN!)
    if (currentRole === "sender" && activeSession) {
      const vTrack = senderStream ? senderStream.getVideoTracks()[0] : null;
      if (!vTrack || vTrack.readyState === "ended") {
        btnResumeShare.classList.remove("hidden");
        senderLiveMsg.textContent = "Screen woke up — tap Resume Share (no PIN needed)";
        senderLiveMsg.className = "status-text warn";
      } else if (pc && (pc.iceConnectionState === "disconnected" || pc.iceConnectionState === "failed")) {
        renegotiateOffer(true);
      }
    }
  });

  function resetSenderUI() {
    cleanupPeer(true);
    cleanupSenderStream();
    pinAccepted = false;
    btnStartShare.classList.add("hidden");
    btnResumeShare.classList.add("hidden");
    mirrorLiveSection.classList.add("hidden");
    mirrorPinSection.classList.remove("hidden");
    mirrorBackBtn.classList.remove("hidden");
    mirrorLogoutBtn.classList.add("hidden");
    resetPinBoxes();
    setMirrorStatus("Type the 4-digit PIN shown on the board");
  }

  function updateMuteButton() {
    const muted = remoteVideo.muted;
    btnQuickMute.textContent = muted ? "🔇" : "🔊";
    btnQuickMute.classList.toggle("muted", muted);
    btnQuickMute.title = muted ? "Unmute (M)" : "Mute (M)";
  }

  function resetBoardLiveUI() {
    cleanupPeer(true);
    if (idleTimer) clearTimeout(idleTimer);
    if (toastTimer) clearTimeout(toastTimer);
    remoteVideo.srcObject = null;
    userMuted = false;
    remoteVideo.muted = false;
    senderHasAudio = false;
    blankRetries = 0;
    unlockAudioBtn.classList.add("hidden");
    boardToast.classList.add("hidden");
    isFrozen = false;
    isBlackout = false;
    freezeCanvas.classList.add("hidden");
    remoteVideo.style.visibility = "visible";
    blackoutLayer.classList.add("hidden");
    eraserCursor.classList.add("hidden");
    activeTool = "none";
    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyZoomTransform();
    clearDrawCanvas();
    focusPulses = [];
    laserDotPos = null;
    laserDotLife = 0;
    fabMenu.classList.add("hidden");
    boardControls.classList.remove("dimmed");
    statsHud.classList.remove("dimmed");
    boardLogoutBtn.classList.remove("dimmed");
    statsText.textContent = "Auto • Connecting…";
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
    boardLogoutBtn.classList.remove("dimmed");
    if (idleTimer) clearTimeout(idleTimer);
    if (!liveView.classList.contains("hidden") && fabMenu.classList.contains("hidden") && activeTool === "none") {
      idleTimer = setTimeout(() => {
        if (!liveView.classList.contains("hidden") && fabMenu.classList.contains("hidden") && activeTool === "none") {
          boardControls.classList.add("dimmed");
          statsHud.classList.add("dimmed");
          boardLogoutBtn.classList.add("dimmed");
        }
      }, 5000);
    }
  }

  // ---------- ADAPTIVE QUALITY ENGINE (480p / 720p / 1080p / 4K) ----------
  function getMaxTierForSource() {
    const vTrack = senderStream ? senderStream.getVideoTracks()[0] : null;
    const h = vTrack?.getSettings?.().height || 1080;
    if (h >= 1500) return 3; // 4K allowed on Retina / QHD+ / 4K displays
    if (h >= 900) return 2;  // 1080p max
    return 1;                // 720p max (no upscaling)
  }

  async function applyTierEncoding(tierIdx) {
    const tier = ABR_TIERS[tierIdx] || ABR_TIERS[1];
    const vTrack = senderStream ? senderStream.getVideoTracks()[0] : null;
    const srcH = vTrack?.getSettings?.().height || 1080;
    const scaleDown = Math.max(1, srcH / tier.targetH);

    if (videoSender) {
      try {
        const params = videoSender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxBitrate = tier.maxBitrate;
        params.encodings[0].maxFramerate = tier.fps;
        params.encodings[0].scaleResolutionDownBy = +scaleDown.toFixed(2);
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

    senderAutoBadge.textContent = `Auto • ${tier.name}`;
    socket.emit("stream_meta", { has_audio: senderHasAudio, quality: `Auto ${tier.name}` });
  }

  function startABR() {
    stopABR();
    // Safe crisp bootstrap at 720p so first frame ALWAYS appears fast (no black 4K stall!)
    currentTierIdx = Math.min(1, getMaxTierForSource());
    applyTierEncoding(currentTierIdx);

    abrInterval = setInterval(async () => {
      if (!pc || !videoSender || pc.iceConnectionState === "closed") return;
      try {
        const stats = await pc.getStats();
        let rttMs = null;
        let outBitrate = null;
        let packetsLost = null;
        let packetsSent = null;

        stats.forEach((r) => {
          if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated) {
            if (typeof r.currentRoundTripTime === "number") rttMs = r.currentRoundTripTime * 1000;
            if (typeof r.availableOutgoingBitrate === "number") outBitrate = r.availableOutgoingBitrate;
          }
          if (r.type === "outbound-rtp" && r.kind === "video") {
            if (typeof r.packetsSent === "number") packetsSent = r.packetsSent;
          }
          if (r.type === "remote-inbound-rtp" && r.kind === "video") {
            if (typeof r.roundTripTime === "number" && rttMs === null) rttMs = r.roundTripTime * 1000;
            if (typeof r.packetsLost === "number") packetsLost = r.packetsLost;
          }
        });

        let lossPct = 0;
        if (packetsLost !== null && packetsSent !== null && prevPacketsLost !== null && prevPacketsSent !== null) {
          const dSent = packetsSent - prevPacketsSent;
          const dLost = Math.max(0, packetsLost - prevPacketsLost);
          if (dSent > 0) lossPct = (dLost / dSent) * 100;
        }
        prevPacketsLost = packetsLost;
        prevPacketsSent = packetsSent;

        const maxTier = getMaxTierForSource();
        const curr = ABR_TIERS[currentTierIdx];

        const severeBad =
          (rttMs !== null && rttMs > 360) ||
          lossPct > 10 ||
          (outBitrate !== null && outBitrate < 1100000);

        const mildBad =
          (rttMs !== null && rttMs > 190) ||
          lossPct > 4 ||
          (outBitrate !== null && outBitrate < curr.maxBitrate * 0.68);

        const nextTier = ABR_TIERS[Math.min(maxTier, currentTierIdx + 1)];
        const strongGood =
          (rttMs === null || rttMs < (nextTier.name === "4K" ? 65 : 105)) &&
          lossPct < 1.5 &&
          (outBitrate === null || outBitrate > nextTier.maxBitrate * 1.15);

        if (severeBad && currentTierIdx === 1) {
          // Only drop from 720p -> 480p after ~10s of rare severe network issues
          severeBadStreak++;
          goodStreak = 0;
          if (severeBadStreak >= 4) {
            currentTierIdx = 0;
            severeBadStreak = 0;
            applyTierEncoding(currentTierIdx);
          }
        } else if (mildBad && currentTierIdx > 1) {
          // Step down smoothly from 4K -> 1080p -> 720p
          badStreak++;
          goodStreak = 0;
          severeBadStreak = 0;
          if (badStreak >= 2) {
            currentTierIdx--;
            badStreak = 0;
            applyTierEncoding(currentTierIdx);
          }
        } else if (strongGood && currentTierIdx < maxTier) {
          goodStreak++;
          badStreak = 0;
          severeBadStreak = 0;
          // Jump back quickly from 480p -> 720p; climb 720p -> 1080p -> 4K smoothly
          const needed = currentTierIdx === 0 ? 2 : 2;
          if (goodStreak >= needed) {
            currentTierIdx++;
            goodStreak = 0;
            applyTierEncoding(currentTierIdx);
          }
        } else {
          goodStreak = 0;
          badStreak = 0;
          severeBadStreak = 0;
        }
      } catch (_) {}
    }, 2500);
  }

  // ---------- HOME NAVIGATION ----------
  document.getElementById("btnMirror").addEventListener("click", () => {
    currentRole = "sender";
    setView("mirror");
    if (!supportsDesktopScreenShare()) {
      desktopOnlyMsg.classList.remove("hidden");
      mirrorPinControls.classList.add("hidden");
      return;
    }
    desktopOnlyMsg.classList.add("hidden");
    mirrorPinControls.classList.remove("hidden");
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
        clearSession();
        socket.emit("receiver_close");
      } else if (currentRole === "sender") {
        if (senderStream) socket.emit("stop_session");
        else if (pinAccepted) socket.emit("sender_cancel");
        clearSession();
        resetSenderUI();
      }
      currentRole = null;
      setView("home");
    });
  });

  // ---------- LOGOUT CONFIRMATION POPUP + THANK YOU SCREEN ----------
  function openLogoutModal() {
    logoutModal.classList.remove("hidden");
  }

  function closeLogoutModal() {
    logoutModal.classList.add("hidden");
  }

  boardLogoutBtn.addEventListener("click", openLogoutModal);
  mirrorLogoutBtn.addEventListener("click", openLogoutModal);
  btnLogoutCancel.addEventListener("click", closeLogoutModal);
  logoutModal.addEventListener("click", (e) => {
    if (e.target === logoutModal) closeLogoutModal();
  });

  btnLogoutConfirm.addEventListener("click", () => {
    closeLogoutModal();
    socket.emit("stop_session");
    if (currentRole === "receiver") {
      stopTimer();
      resetBoardLiveUI();
      socket.emit("receiver_close");
    } else if (currentRole === "sender") {
      resetSenderUI();
    }
    releaseWakeLock();
    clearSession();
    currentRole = null;
    setView("thanks");
  });

  btnBackHome.addEventListener("click", () => {
    setView("home");
  });

  // ---------- 4-DIGIT PIN INPUT ----------
  pinInputs.forEach((input, idx) => {
    input.addEventListener("input", () => {
      input.value = input.value.replace(/\D/g, "").slice(0, 1);
      input.classList.toggle("filled", !!input.value);
      if (input.value && idx < 3) pinInputs[idx + 1].focus();
      const val = getPinValue();
      if (val.length === 4) submitPin(val);
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !input.value && idx > 0) {
        pinInputs[idx - 1].value = "";
        pinInputs[idx - 1].classList.remove("filled");
        pinInputs[idx - 1].focus();
      }
    });

    input.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = (e.clipboardData.getData("text") || "").replace(/\D/g, "").slice(0, 4);
      text.split("").forEach((ch, i) => {
        if (pinInputs[i]) {
          pinInputs[i].value = ch;
          pinInputs[i].classList.add("filled");
        }
      });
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

  // ---------- SCREEN + AUDIO CAPTURE (Fixed for Entire Screen!) ----------
  async function captureScreenWithAudio() {
    // No rigid max width/height so macOS Retina "Entire Screen" never stalls or turns black
    const richConstraints = {
      video: {
        frameRate: { ideal: 60 },
        cursor: "always",
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 2 },
        sampleRate: { ideal: 48000 },
      },
      systemAudio: "include",
      surfaceSwitching: "include",
    };

    try {
      return await navigator.mediaDevices.getDisplayMedia(richConstraints);
    } catch (err) {
      if (err.name === "NotAllowedError" || err.name === "AbortError") throw err;
      return await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: true,
      });
    }
  }

  async function buildAndSendOffer(iceRestart = false) {
    if (!senderStream) return;
    const keepQueue = pendingCandidates.slice();
    cleanupPeer(false);
    pendingCandidates = iceRestart ? [] : keepQueue;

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
      if (!pc) return;
      const st = pc.iceConnectionState;
      if (st === "connected" || st === "completed") {
        senderLiveMsg.textContent = "Streaming smoothly to the board";
        senderLiveMsg.className = "status-text ok";
      } else if (st === "disconnected") {
        senderLiveMsg.textContent = "Network blip — holding connection…";
        senderLiveMsg.className = "status-text warn";
      } else if (st === "failed") {
        senderLiveMsg.textContent = "Reconnecting stream…";
        senderLiveMsg.className = "status-text warn";
        renegotiateOffer(true);
      }
    };

    const offer = await pc.createOffer({ iceRestart });
    await pc.setLocalDescription(offer);
    socket.emit("stream_meta", { has_audio: senderHasAudio, quality: `Auto ${ABR_TIERS[currentTierIdx].name}` });
    socket.emit("webrtc_offer", { sdp: pc.localDescription });
  }

  async function renegotiateOffer(iceRestart = true) {
    if (!senderStream) {
      btnResumeShare.classList.remove("hidden");
      senderLiveMsg.textContent = "Tap Resume Share (no PIN needed)";
      senderLiveMsg.className = "status-text warn";
      return;
    }
    try {
      await buildAndSendOffer(iceRestart);
    } catch (_) {}
  }

  async function tryStartShare(autoTriggered = false, isResume = false) {
    const startMs = Date.now();
    try {
      senderStream = await captureScreenWithAudio();
    } catch (err) {
      const elapsed = Date.now() - startMs;
      if (autoTriggered && err.name !== "AbortError" && elapsed < 600) {
        btnStartShare.classList.remove("hidden");
        setMirrorStatus("PIN matched! Click once to choose your screen.", "ok");
        return;
      }
      if (!isResume) {
        socket.emit("sender_cancel");
        clearSession();
        resetSenderUI();
        setMirrorStatus("Screen sharing cancelled.", "error");
      }
      return;
    }

    btnStartShare.classList.add("hidden");
    btnResumeShare.classList.add("hidden");
    requestWakeLock();

    const vTrack = senderStream.getVideoTracks()[0];
    senderHasAudio = senderStream.getAudioTracks().length > 0;

    senderAudioBadge.textContent = senderHasAudio ? "Audio On" : "No Audio";
    senderAudioBadge.className = senderHasAudio ? "info-chip chip-green" : "info-chip chip-amber";

    if (vTrack) {
      if ("contentHint" in vTrack) vTrack.contentHint = "motion";
      vTrack.onended = () => {
        // If user clicked browser "Stop sharing" while tab is visible, end session; if screen slept, allow resume
        if (document.hidden) {
          btnResumeShare.classList.remove("hidden");
          senderLiveMsg.textContent = "Screen paused — tap Resume Share";
          senderLiveMsg.className = "status-text warn";
        } else {
          socket.emit("stop_session");
          clearSession();
          releaseWakeLock();
          resetSenderUI();
        }
      };
    }

    mirrorPinSection.classList.add("hidden");
    mirrorLiveSection.classList.remove("hidden");
    mirrorBackBtn.classList.add("hidden");
    mirrorLogoutBtn.classList.remove("hidden");
    senderLiveMsg.textContent = "Connecting to board…";
    senderLiveMsg.className = "status-text";

    await buildAndSendOffer(false);
  }

  btnStartShare.addEventListener("click", () => tryStartShare(false, false));
  btnResumeShare.addEventListener("click", () => tryStartShare(false, true));

  // ---------- RECEIVER TIMER & QR ----------
  function renderQR(pin) {
    qrBox.innerHTML = "";
    const url = `${window.location.origin}/?mode=mirror&pin=${pin}`;
    if (typeof QRCode !== "undefined") {
      new QRCode(qrBox, {
        text: url,
        width: 152,
        height: 152,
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
    boardTimer.textContent = `${Math.ceil(left)}s`;

    const fraction = Math.min(1, left / currentTTL);
    ringProgress.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));

    ringProgress.classList.remove("amber", "red");
    if (left <= 10) ringProgress.classList.add("red");
    else if (left <= 20) ringProgress.classList.add("amber");
  }

  btnRefreshPin.addEventListener("click", () => {
    socket.emit("receiver_refresh_pin");
  });

  // ---------- RECEIVER PLAYBACK, BLANK WATCHDOG & STATS ----------
  async function startRemotePlayback() {
    remoteVideo.muted = userMuted;
    updateMuteButton();
    try {
      await remoteVideo.play();
      unlockAudioBtn.classList.add("hidden");
    } catch (_) {
      remoteVideo.muted = true;
      updateMuteButton();
      try { await remoteVideo.play(); } catch (__) {}
      unlockAudioBtn.classList.remove("hidden");
    }
  }

  remoteVideo.addEventListener("loadedmetadata", () => {
    if (remoteVideo.videoWidth > 0) {
      clearBlankWatchdog();
      blankRetries = 0;
    }
    remoteVideo.play().catch(() => {});
  });

  function startBlankWatchdog() {
    clearBlankWatchdog();
    blankWatchdog = setTimeout(() => {
      if (currentRole !== "receiver" || liveView.classList.contains("hidden")) return;
      if (remoteVideo.videoWidth === 0) {
        if (blankRetries < 2) {
          blankRetries++;
          showBoardToast("Refreshing video stream…", 2800);
          socket.emit("request_reoffer");
          startBlankWatchdog();
        } else {
          showBoardToast("Blank screen? Check Mac Screen Recording permission.", 7000);
        }
      }
    }, 5000);
  }

  function toggleBoardMute() {
    userMuted = !remoteVideo.muted;
    remoteVideo.muted = userMuted;
    unlockAudioBtn.classList.add("hidden");
    if (!userMuted) remoteVideo.play().catch(() => {});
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

        stats.forEach((r) => {
          if (r.type === "inbound-rtp" && r.kind === "video" && typeof r.framesPerSecond === "number") {
            fps = Math.round(r.framesPerSecond);
          }
          if (r.type === "candidate-pair" && r.state === "succeeded" && r.nominated && typeof r.currentRoundTripTime === "number") {
            rttMs = Math.round(r.currentRoundTripTime * 1000);
          }
        });

        const h = remoteVideo.videoHeight;
        const parts = ["Auto"];
        if (h > 0) parts.push(h >= 1900 ? "4K" : h >= 950 ? "1080p" : h >= 650 ? "720p" : "480p");
        if (fps !== null) parts.push(`${fps} fps`);
        if (rttMs !== null) parts.push(`${rttMs} ms`);
        statsText.textContent = parts.join(" • ");

        if (rttMs !== null) {
          if (rttMs < 130) setSignal("green");
          else if (rttMs < 290) setSignal("yellow");
          else setSignal("red");
        }
      } catch (_) {}
    }, 2000);
  }

  // ---------- SOCKET EVENTS ----------
  socket.on("connect", () => {
    const saved = loadSession();
    if (saved && saved.room_id && saved.role && saved.token && !currentRole) {
      socket.emit("resume_session", saved);
    } else if (saved && activeSession && saved.room_id === activeSession.room_id) {
      socket.emit("resume_session", saved);
    }
  });

  socket.on("room_created", (data) => {
    saveSession({ room_id: data.room_id, role: "receiver", token: data.token });
    applyBoardPin(data.pin, data.expires_at, data.server_now, data.ttl);
  });

  socket.on("pin_updated", (data) => {
    if (currentRole !== "receiver") return;
    resetBoardLiveUI();
    setView("receive");
    applyBoardPin(data.pin, data.expires_at, data.server_now, data.ttl);
    if (data.reason === "cancelled") boardWaitStatus.textContent = "Presenter cancelled — new PIN ready";
    if (data.reason === "join_timeout") boardWaitStatus.textContent = "Join timed out — new PIN ready";
    if (data.reason === "sender_left") boardWaitStatus.textContent = "Presenter disconnected — new PIN ready";
  });

  socket.on("sender_joining", () => {
    if (currentRole !== "receiver") return;
    timerPaused = true;
    boardWaitStatus.textContent = "Connecting presenter…";
  });

  socket.on("pin_accepted", (data) => {
    if (currentRole !== "sender") return;
    pinAccepted = true;
    saveSession({ room_id: data.room_id, role: "sender", token: data.token });
    window.triggerNeuronBurst?.();
    setMirrorStatus("PIN matched! Opening screen picker…", "ok");
    tryStartShare(true, false);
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

  socket.on("session_resumed", (data) => {
    currentRole = data.role;
    if (data.role === "receiver") {
      requestWakeLock();
      if (data.status === "connected") {
        setView("live");
        statsText.textContent = data.peer_online ? "Reconnecting…" : "Presenter away…";
        setSignal("yellow");
      } else {
        setView("receive");
        applyBoardPin(data.pin, data.expires_at, data.server_now, data.ttl);
      }
    } else if (data.role === "sender") {
      requestWakeLock();
      setView("mirror");
      mirrorPinSection.classList.add("hidden");
      mirrorLiveSection.classList.remove("hidden");
      mirrorBackBtn.classList.add("hidden");
      mirrorLogoutBtn.classList.remove("hidden");
      const vTrack = senderStream ? senderStream.getVideoTracks()[0] : null;
      if (vTrack && vTrack.readyState === "live" && data.renegotiate) {
        senderLiveMsg.textContent = "Reconnected automatically!";
        senderLiveMsg.className = "status-text ok";
        renegotiateOffer(true);
      } else if (!vTrack || vTrack.readyState === "ended") {
        btnResumeShare.classList.remove("hidden");
        senderLiveMsg.textContent = "Still paired — tap Resume Share (no PIN needed)";
        senderLiveMsg.className = "status-text warn";
      } else {
        senderLiveMsg.textContent = "Waiting for board to wake up…";
        senderLiveMsg.className = "status-text warn";
      }
    }
  });

  socket.on("resume_failed", () => {
    clearSession();
    if (currentRole === "receiver") resetBoardLiveUI();
    if (currentRole === "sender") resetSenderUI();
    currentRole = null;
    setView("home");
  });

  socket.on("peer_temporarily_away", (data) => {
    if (currentRole === "receiver") {
      setSignal("yellow");
      showBoardToast(data.message || "Presenter screen off — holding session…", 6000);
    } else if (currentRole === "sender") {
      senderLiveMsg.textContent = data.message || "Board screen off — holding session…";
      senderLiveMsg.className = "status-text warn";
    }
  });

  socket.on("peer_reconnected", () => {
    if (currentRole === "sender" && senderStream) {
      senderLiveMsg.textContent = "Board is back — resuming stream…";
      senderLiveMsg.className = "status-text ok";
      renegotiateOffer(true);
    } else if (currentRole === "receiver") {
      setSignal("green");
      showBoardToast("Presenter reconnected!", 2500);
    }
  });

  socket.on("request_reoffer", () => {
    if (currentRole === "sender" && senderStream) {
      renegotiateOffer(true);
    }
  });

  socket.on("stream_meta", (data) => {
    if (currentRole !== "receiver" || !data) return;
    senderHasAudio = !!data.has_audio;
    if (!senderHasAudio) {
      showBoardToast("No audio ticked on laptop share popup", 5000);
    }
  });

  socket.on("join_timeout", (data) => {
    if (currentRole !== "sender") return;
    clearSession();
    resetSenderUI();
    setMirrorStatus(data.message || "Timed out.", "error");
  });

  socket.on("session_ended", (data) => {
    clearSession();
    releaseWakeLock();
    if (currentRole === "sender") {
      resetSenderUI();
      setMirrorStatus(data.message || "Session ended.", "error");
    } else if (currentRole === "receiver") {
      resetBoardLiveUI();
      setView("receive");
      socket.emit("receiver_create");
    }
  });

  socket.on("webrtc_offer", async (data) => {
    if (currentRole !== "receiver" || !data.sdp) return;
    // IMPORTANT: preserve queued ICE candidates when creating/replacing peer!
    const queued = pendingCandidates.slice();
    cleanupPeer(false);
    pendingCandidates = queued;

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
      if (liveView.classList.contains("hidden")) setView("live");
      startStatsMonitor();
      startBlankWatchdog();
    };

    pc.oniceconnectionstatechange = () => {
      if (!pc) return;
      const st = pc.iceConnectionState;
      if (st === "connected" || st === "completed") setSignal("green");
      else if (st === "checking" || st === "disconnected") setSignal("yellow");
      else if (st === "failed") {
        setSignal("red");
        socket.emit("request_reoffer");
      }
    };

    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    while (pendingCandidates.length) {
      const c = pendingCandidates.shift();
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }

    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit("webrtc_answer", { sdp: pc.localDescription });
  });

  socket.on("webrtc_answer", async (data) => {
    if (currentRole !== "sender" || !pc || !data.sdp) return;
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    while (pendingCandidates.length) {
      const c = pendingCandidates.shift();
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) {}
    }
    senderLiveMsg.textContent = "Streaming smoothly to the board";
    senderLiveMsg.className = "status-text ok";
    startABR();
  });

  socket.on("webrtc_ice", async (data) => {
    if (!data || !data.candidate) return;
    if (!pc || !pc.remoteDescription) {
      pendingCandidates.push(data.candidate);
      return;
    }
    try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch (_) {}
  });

  // ---------- BOARD TOOLS (PEN, PARTIAL ERASER, PULSING FOCUS LASER) ----------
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
    drawCtx.save();
    drawCtx.globalCompositeOperation = "source-over";
    drawCtx.globalAlpha = 1;
    drawCtx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    drawCtx.restore();
    drawHistory = [];
  }

  function saveDrawSnapshot() {
    if (drawCanvas.width <= 0 || drawCanvas.height <= 0) return;
    try {
      drawHistory.push(drawCtx.getImageData(0, 0, drawCanvas.width, drawCanvas.height));
      if (drawHistory.length > 20) drawHistory.shift();
    } catch (_) {}
  }

  function undoDraw() {
    if (!drawHistory.length) {
      clearDrawCanvas();
      return;
    }
    const snap = drawHistory.pop();
    drawCtx.save();
    drawCtx.globalCompositeOperation = "source-over";
    drawCtx.globalAlpha = 1;
    drawCtx.putImageData(snap, 0, 0);
    drawCtx.restore();
  }

  function applyZoomTransform() {
    zoomStage.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale}) translateZ(0)`;
  }

  function updatePenPreview() {
    const displaySize = Math.max(6, Math.min(26, penSize));
    penPreviewDot.style.width = `${displaySize}px`;
    penPreviewDot.style.height = `${displaySize}px`;
    penPreviewDot.style.background = penColor;
    penPreviewDot.style.opacity = isHighlighter ? "0.45" : "1";
    penSizeVal.textContent = `${penSize}px`;
  }

  function updateEraserPreview() {
    const displaySize = Math.max(10, Math.min(34, eraserSize * 0.45));
    eraserPreviewDot.style.width = `${displaySize}px`;
    eraserPreviewDot.style.height = `${displaySize}px`;
    eraserSizeVal.textContent = `${eraserSize}px`;
    eraserCursor.style.width = `${eraserSize * zoomScale}px`;
    eraserCursor.style.height = `${eraserSize * zoomScale}px`;
  }

  function updateToolButtons() {
    document.getElementById("toolFreeze").classList.toggle("active", isFrozen);
    document.getElementById("toolLaser").classList.toggle("active", activeTool === "laser");
    document.getElementById("toolDraw").classList.toggle("active", activeTool === "draw");
    document.getElementById("toolEraser").classList.toggle("active", activeTool === "eraser");
    document.getElementById("toolBlackout").classList.toggle("active", isBlackout);

    penDrawer.classList.toggle("hidden", activeTool !== "draw");
    eraserDrawer.classList.toggle("hidden", activeTool !== "eraser");
    laserDrawer.classList.toggle("hidden", activeTool !== "laser");

    drawCanvas.style.pointerEvents = (activeTool !== "none" || zoomScale > 1) ? "auto" : "none";
    drawCanvas.style.cursor = activeTool === "eraser" ? "none" : activeTool === "draw" ? "crosshair" : activeTool === "laser" ? "pointer" : "grab";
    if (activeTool !== "eraser") eraserCursor.classList.add("hidden");
  }

  function toggleFreeze() {
    isFrozen = !isFrozen;
    if (isFrozen && remoteVideo.videoWidth > 0) {
      freezeCanvas.width = remoteVideo.videoWidth;
      freezeCanvas.height = remoteVideo.videoHeight;
      freezeCanvas.getContext("2d").drawImage(remoteVideo, 0, 0, freezeCanvas.width, freezeCanvas.height);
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

  function setTool(name) {
    activeTool = activeTool === name ? "none" : name;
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
  document.getElementById("toolLaser").addEventListener("click", () => setTool("laser"));
  document.getElementById("toolDraw").addEventListener("click", () => setTool("draw"));
  document.getElementById("toolEraser").addEventListener("click", () => setTool("eraser"));
  document.getElementById("toolBlackout").addEventListener("click", toggleBlackout);
  blackoutLayer.addEventListener("click", toggleBlackout);

  document.getElementById("toolZoomIn").addEventListener("click", () => {
    zoomScale = Math.min(3, +(zoomScale + 0.25).toFixed(2));
    applyZoomTransform();
    updateEraserPreview();
    updateToolButtons();
    wakeBoardHUD();
  });

  document.getElementById("toolZoomOut").addEventListener("click", () => {
    zoomScale = Math.max(1, +(zoomScale - 0.25).toFixed(2));
    if (zoomScale === 1) { panX = 0; panY = 0; }
    applyZoomTransform();
    updateEraserPreview();
    updateToolButtons();
    wakeBoardHUD();
  });

  document.getElementById("toolFullscreen").addEventListener("click", () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
    else document.exitFullscreen?.().catch(() => {});
  });

  // Pen Controls
  document.querySelectorAll("#penColorRow .swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      penColor = sw.dataset.color;
      penCustomColor.value = penColor;
      document.querySelectorAll("#penColorRow .swatch").forEach((s) => s.classList.remove("active"));
      sw.classList.add("active");
      updatePenPreview();
    });
  });

  penCustomColor.addEventListener("input", () => {
    penColor = penCustomColor.value;
    document.querySelectorAll("#penColorRow .swatch").forEach((s) => s.classList.remove("active"));
    updatePenPreview();
  });

  penSizeSlider.addEventListener("input", () => {
    penSize = Number(penSizeSlider.value);
    updatePenPreview();
  });

  btnHighlighter.addEventListener("click", () => {
    isHighlighter = !isHighlighter;
    btnHighlighter.classList.toggle("active", isHighlighter);
    updatePenPreview();
  });

  document.getElementById("btnUndoPen").addEventListener("click", undoDraw);
  document.getElementById("btnClearPen").addEventListener("click", clearDrawCanvas);

  // Eraser Controls
  eraserSizeSlider.addEventListener("input", () => {
    eraserSize = Number(eraserSizeSlider.value);
    updateEraserPreview();
  });

  document.getElementById("btnUndoEraser").addEventListener("click", undoDraw);
  document.getElementById("btnClearAllEraser").addEventListener("click", clearDrawCanvas);

  // Laser Controls
  document.querySelectorAll("#laserColorRow .laser-swatch").forEach((sw) => {
    sw.addEventListener("click", () => {
      laserColor = sw.dataset.laser;
      document.querySelectorAll("#laserColorRow .laser-swatch").forEach((s) => s.classList.remove("active"));
      sw.classList.add("active");
    });
  });

  document.querySelectorAll("[data-laser-size]").forEach((btn) => {
    btn.addEventListener("click", () => {
      laserRadius = Number(btn.dataset.laserSize);
      document.querySelectorAll("[data-laser-size]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  updatePenPreview();
  updateEraserPreview();

  // Wake auto-dim HUD on activity
  liveView.addEventListener("pointermove", wakeBoardHUD, { passive: true });
  liveView.addEventListener("pointerdown", wakeBoardHUD, { passive: true });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (liveView.classList.contains("hidden") || !logoutModal.classList.contains("hidden")) return;
    const k = e.key.toLowerCase();
    if (k === "m") toggleBoardMute();
    else if (k === "f") toggleFreeze();
    else if (k === "b") toggleBlackout();
    else if (k === "l") setTool("laser");
    else if (k === "d") setTool("draw");
    else if (k === "e") setTool("eraser");
    else if (k === "c") clearDrawCanvas();
    else if (k === "escape") {
      if (isBlackout) toggleBlackout();
      else if (activeTool !== "none") { activeTool = "none"; updateToolButtons(); }
    }
  });

  function spawnFocusPulse(x, y) {
    focusPulses.push({
      x,
      y,
      r: laserRadius,
      color: laserColor,
      start: performance.now(),
      duration: 1850, // appear -> double blink/pulse -> cleanly disappear!
    });
    laserNeedsClear = true;
  }

  function applyEraseAt(x, y, prev) {
    drawCtx.save();
    drawCtx.globalCompositeOperation = "destination-out";
    drawCtx.globalAlpha = 1;
    drawCtx.lineCap = "round";
    drawCtx.lineJoin = "round";
    drawCtx.lineWidth = eraserSize;
    drawCtx.beginPath();
    if (prev) {
      drawCtx.moveTo(prev.x, prev.y);
      drawCtx.lineTo(x, y);
    } else {
      drawCtx.moveTo(x, y);
      drawCtx.lineTo(x + 0.1, y + 0.1);
    }
    drawCtx.stroke();
    drawCtx.restore();
  }

  // Pointer drawing, partial erasing, laser focus beacon, & panning
  drawCanvas.addEventListener("pointerdown", (e) => {
    isPointerDown = true;
    drawCanvas.setPointerCapture(e.pointerId);
    const p = getCanvasCoords(e);

    if (activeTool === "draw") {
      saveDrawSnapshot();
      lastDrawPoint = p;
      drawCtx.save();
      drawCtx.globalCompositeOperation = "source-over";
      drawCtx.globalAlpha = isHighlighter ? 0.36 : 1;
      drawCtx.fillStyle = penColor;
      drawCtx.beginPath();
      drawCtx.arc(p.x, p.y, penSize / 2, 0, Math.PI * 2);
      drawCtx.fill();
      drawCtx.restore();
    } else if (activeTool === "eraser") {
      saveDrawSnapshot();
      eraserCursor.classList.remove("hidden");
      eraserCursor.style.left = `${e.clientX}px`;
      eraserCursor.style.top = `${e.clientY}px`;
      lastDrawPoint = p;
      applyEraseAt(p.x, p.y, null);
    } else if (activeTool === "laser") {
      lastLaserPoint = p;
      laserDotPos = p;
      laserDotLife = 1;
      spawnFocusPulse(p.x, p.y);
    } else if (zoomScale > 1) {
      panStartX = e.clientX - panX;
      panStartY = e.clientY - panY;
    }
  });

  drawCanvas.addEventListener("pointermove", (e) => {
    if (activeTool === "eraser") {
      eraserCursor.classList.remove("hidden");
      eraserCursor.style.left = `${e.clientX}px`;
      eraserCursor.style.top = `${e.clientY}px`;
    }
    if (!isPointerDown) return;
    const p = getCanvasCoords(e);

    if (activeTool === "draw" && lastDrawPoint) {
      drawCtx.save();
      drawCtx.globalCompositeOperation = "source-over";
      drawCtx.globalAlpha = isHighlighter ? 0.36 : 1;
      drawCtx.strokeStyle = penColor;
      drawCtx.lineWidth = isHighlighter ? penSize * 2.2 : penSize;
      drawCtx.lineCap = "round";
      drawCtx.lineJoin = "round";
      drawCtx.beginPath();
      drawCtx.moveTo(lastDrawPoint.x, lastDrawPoint.y);
      drawCtx.lineTo(p.x, p.y);
      drawCtx.stroke();
      drawCtx.restore();
      lastDrawPoint = p;
    } else if (activeTool === "eraser" && lastDrawPoint) {
      applyEraseAt(p.x, p.y, lastDrawPoint);
      lastDrawPoint = p;
    } else if (activeTool === "laser") {
      lastLaserPoint = p;
      laserDotPos = p;
      laserDotLife = 1;
      laserNeedsClear = true;
    } else if (zoomScale > 1) {
      panX = e.clientX - panStartX;
      panY = e.clientY - panStartY;
      applyZoomTransform();
    }
  });

  function endPointer() {
    if (activeTool === "laser" && lastLaserPoint) {
      spawnFocusPulse(lastLaserPoint.x, lastLaserPoint.y);
    }
    isPointerDown = false;
    lastDrawPoint = null;
    lastLaserPoint = null;
  }

  drawCanvas.addEventListener("pointerup", endPointer);
  drawCanvas.addEventListener("pointercancel", endPointer);
  drawCanvas.addEventListener("pointerleave", () => {
    if (activeTool === "eraser") eraserCursor.classList.add("hidden");
  });

  // Pulsing Appear-and-Disappear Laser Focus Loop
  function hexToRgba(hex, alpha) {
    const clean = hex.replace("#", "");
    const num = parseInt(clean, 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function laserLoop(now) {
    const liveOpen = !liveView.classList.contains("hidden");
    const hasWork = focusPulses.length > 0 || laserDotLife > 0.03;

    if (liveOpen && (hasWork || laserNeedsClear)) {
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);

      // Live pointer dot while moving
      if (laserDotPos && laserDotLife > 0.03) {
        laserCtx.beginPath();
        laserCtx.arc(laserDotPos.x, laserDotPos.y, 8, 0, Math.PI * 2);
        laserCtx.fillStyle = hexToRgba(laserColor, laserDotLife);
        laserCtx.shadowColor = laserColor;
        laserCtx.shadowBlur = 22;
        laserCtx.fill();
        laserCtx.shadowBlur = 0;
        if (!isPointerDown) laserDotLife *= 0.88;
      }

      // Focus pulses: appear -> double blink/pulse -> disappear cleanly
      focusPulses = focusPulses.filter((p) => now - p.start < p.duration);
      for (const p of focusPulses) {
        const t = (now - p.start) / p.duration; // 0..1
        // Smooth appear & disappear wave (2 crisp focus blinks)
        const envelope = Math.sin(Math.PI * t);
        const blink = 0.35 + 0.65 * Math.abs(Math.sin(Math.PI * 2.5 * t));
        const alpha = Math.max(0, envelope * blink);

        const outerR = p.r * (0.55 + 0.65 * t);
        const innerR = p.r * (0.3 + 0.28 * Math.sin(Math.PI * 2 * t));

        // Soft spotlight halo
        laserCtx.beginPath();
        laserCtx.arc(p.x, p.y, outerR, 0, Math.PI * 2);
        laserCtx.fillStyle = hexToRgba(p.color, alpha * 0.22);
        laserCtx.fill();

        // Outer pulsing ring
        laserCtx.beginPath();
        laserCtx.arc(p.x, p.y, outerR, 0, Math.PI * 2);
        laserCtx.strokeStyle = hexToRgba(p.color, alpha * 0.95);
        laserCtx.lineWidth = 3.5;
        laserCtx.shadowColor = p.color;
        laserCtx.shadowBlur = 20;
        laserCtx.stroke();

        // Inner crisp ring
        laserCtx.beginPath();
        laserCtx.arc(p.x, p.y, Math.max(6, innerR), 0, Math.PI * 2);
        laserCtx.strokeStyle = `rgba(255, 255, 255, ${alpha * 0.9})`;
        laserCtx.lineWidth = 2;
        laserCtx.stroke();

        // Glowing centre dot
        laserCtx.beginPath();
        laserCtx.arc(p.x, p.y, 7, 0, Math.PI * 2);
        laserCtx.fillStyle = hexToRgba(p.color, alpha);
        laserCtx.fill();
        laserCtx.shadowBlur = 0;
      }

      if (focusPulses.length === 0 && laserDotLife <= 0.03) {
        laserNeedsClear = false;
      }
    }
    requestAnimationFrame(laserLoop);
  }
  requestAnimationFrame(laserLoop);

  window.addEventListener("resize", () => {
    if (!liveView.classList.contains("hidden")) resizeOverlayCanvases();
  });

  // Launch via QR URL (?mode=mirror&pin=1234)
  const params = new URLSearchParams(window.location.search);
  const urlMode = params.get("mode");
  const urlPin = (params.get("pin") || "").replace(/\D/g, "").slice(0, 4);
  if (urlMode === "mirror") {
    document.getElementById("btnMirror").click();
    if (urlPin.length === 4 && supportsDesktopScreenShare()) {
      urlPin.split("").forEach((d, i) => {
        pinInputs[i].value = d;
        pinInputs[i].classList.add("filled");
      });
      submitPin(urlPin);
    }
  }
})();
