(() => {
  const canvas = document.getElementById("neuronCanvas");
  const ctx = canvas.getContext("2d");

  let width = 0;
  let height = 0;
  let nodes = [];
  let sparks = [];
  const mouse = { x: -9999, y: -9999 };
  const MAX_DIST = 155;

  const PALETTE = [
    "0, 240, 255",    // cyan
    "168, 85, 247",   // violet
    "255, 79, 216",   // magenta
    "52, 211, 153",   // mint
    "253, 224, 71",   // gold
  ];

  window.neuronPaused = false;

  // Celebratory colourful spark burst (used on PIN match / Thank You!)
  window.triggerNeuronBurst = () => {
    const cx = width / 2;
    const cy = height / 2;
    for (let i = 0; i < 42; i++) {
      const ang = (Math.PI * 2 * i) / 42 + Math.random() * 0.25;
      const spd = 2.2 + Math.random() * 5.2;
      sparks.push({
        x: cx,
        y: cy,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        r: 2.5 + Math.random() * 3.5,
        life: 1,
        color: PALETTE[i % PALETTE.length],
      });
    }
  };

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const target = Math.min(72, Math.max(30, Math.floor((width * height) / 21000)));
    while (nodes.length < target) nodes.push(createNode());
    if (nodes.length > target) nodes = nodes.slice(0, target);
  }

  function createNode() {
    return {
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.48,
      vy: (Math.random() - 0.5) * 0.48,
      r: 1.8 + Math.random() * 2.2,
      color: PALETTE[Math.floor(Math.random() * PALETTE.length)],
    };
  }

  function step() {
    if (!document.hidden && !window.neuronPaused) {
      ctx.clearRect(0, 0, width, height);

      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n.x += n.vx;
        n.y += n.vy;

        if (n.x < 0 || n.x > width) n.vx *= -1;
        if (n.y < 0 || n.y > height) n.vy *= -1;

        for (let j = i + 1; j < nodes.length; j++) {
          const m = nodes[j];
          const dx = n.x - m.x;
          const dy = n.y - m.y;
          const d = Math.hypot(dx, dy);
          if (d < MAX_DIST) {
            const alpha = (1 - d / MAX_DIST) * 0.34;
            const grad = ctx.createLinearGradient(n.x, n.y, m.x, m.y);
            grad.addColorStop(0, `rgba(${n.color}, ${alpha})`);
            grad.addColorStop(1, `rgba(${m.color}, ${alpha})`);
            ctx.strokeStyle = grad;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(n.x, n.y);
            ctx.lineTo(m.x, m.y);
            ctx.stroke();
          }
        }

        const md = Math.hypot(n.x - mouse.x, n.y - mouse.y);
        if (md < 185) {
          const alpha = (1 - md / 185) * 0.52;
          ctx.strokeStyle = `rgba(${n.color}, ${alpha})`;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(n.x, n.y);
          ctx.lineTo(mouse.x, mouse.y);
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(${n.color}, 0.9)`;
        ctx.shadowColor = `rgba(${n.color}, 0.85)`;
        ctx.shadowBlur = 10;
        ctx.fill();
        ctx.shadowBlur = 0;
      }

      if (sparks.length) {
        sparks = sparks.filter((s) => s.life > 0.03);
        for (const s of sparks) {
          s.x += s.vx;
          s.y += s.vy;
          s.vx *= 0.96;
          s.vy *= 0.96;
          s.life *= 0.94;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r * s.life, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${s.color}, ${s.life})`;
          ctx.shadowColor = `rgba(${s.color}, 0.9)`;
          ctx.shadowBlur = 12;
          ctx.fill();
          ctx.shadowBlur = 0;
        }
      }
    }
    requestAnimationFrame(step);
  }

  window.addEventListener("resize", resize);
  window.addEventListener("mousemove", (e) => {
    mouse.x = e.clientX;
    mouse.y = e.clientY;
  });
  window.addEventListener("mouseleave", () => {
    mouse.x = -9999;
    mouse.y = -9999;
  });

  resize();
  step();
})();
