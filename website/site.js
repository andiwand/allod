// The website's motion: a living contour map, reveals on scroll, the Takeout sort, the typed
// terminal, and the drifting plots in the hero. Everything respects prefers-reduced-motion.

const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

/* ---------- Contour lines: marching squares over slowly drifting noise ---------- */

function makeNoise(seed) {
  // Value noise on a hashed lattice, smoothly interpolated, in 3D (x, y, time).
  const hash = (x, y, z) => {
    let h = (x * 374761393 + y * 668265263 + z * 2147483647 + seed * 144269504) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a, b, t) => a + (b - a) * t;
  return (x, y, z) => {
    const xi = Math.floor(x),
      yi = Math.floor(y),
      zi = Math.floor(z);
    const xf = fade(x - xi),
      yf = fade(y - yi),
      zf = fade(z - zi);
    const c = (dx, dy, dz) => hash(xi + dx, yi + dy, zi + dz);
    return lerp(
      lerp(lerp(c(0, 0, 0), c(1, 0, 0), xf), lerp(c(0, 1, 0), c(1, 1, 0), xf), yf),
      lerp(lerp(c(0, 0, 1), c(1, 0, 1), xf), lerp(c(0, 1, 1), c(1, 1, 1), xf), yf),
      zf,
    );
  };
}

function contourMap(canvas, { seed = 7, scale = 0.0042, levels = 14, speed = 0.018 } = {}) {
  const ctx = canvas.getContext("2d");
  const noise = makeNoise(seed);
  const cell = 9;
  let w = 0,
    h = 0,
    cols = 0,
    rows = 0,
    field = new Float32Array(0),
    dpr = 1;
  let visible = true,
    t = Math.random() * 10,
    last = 0,
    raf = 0;

  const height = (x, y, z) =>
    noise(x * scale, y * scale, z) * 0.62 +
    noise(x * scale * 2.1, y * scale * 2.1, z * 1.3 + 5) * 0.28 +
    noise(x * scale * 4.3, y * scale * 4.3, z * 1.7 + 9) * 0.1;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = rect.width;
    h = rect.height;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    cols = Math.ceil(w / cell) + 1;
    rows = Math.ceil(h / cell) + 1;
    field = new Float32Array(cols * rows);
    draw();
  }

  function draw() {
    const style = getComputedStyle(document.documentElement);
    const rgb = style.getPropertyValue("--topo").trim().split(/\s+/).join(",");
    const alpha = parseFloat(style.getPropertyValue("--topo-alpha")) || 0.1;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) field[j * cols + i] = height(i * cell, j * cell, t);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.lineJoin = "round";
    for (let l = 1; l < levels; l++) {
      const iso = 0.18 + (l / levels) * 0.66;
      const index = l % 4 === 0; // every fourth line is an index contour, drawn heavier
      ctx.beginPath();
      for (let j = 0; j < rows - 1; j++) {
        for (let i = 0; i < cols - 1; i++) {
          const a = field[j * cols + i],
            b = field[j * cols + i + 1];
          const c = field[(j + 1) * cols + i + 1],
            d = field[(j + 1) * cols + i];
          const k = (a > iso ? 8 : 0) | (b > iso ? 4 : 0) | (c > iso ? 2 : 0) | (d > iso ? 1 : 0);
          if (k === 0 || k === 15) continue;
          const x = i * cell,
            y = j * cell;
          const top = [x + cell * ((iso - a) / (b - a)), y];
          const right = [x + cell, y + cell * ((iso - b) / (c - b))];
          const bottom = [x + cell * ((iso - d) / (c - d)), y + cell];
          const left = [x, y + cell * ((iso - a) / (d - a))];
          const seg = (p, q) => {
            ctx.moveTo(p[0], p[1]);
            ctx.lineTo(q[0], q[1]);
          };
          switch (k) {
            case 1:
            case 14:
              seg(left, bottom);
              break;
            case 2:
            case 13:
              seg(bottom, right);
              break;
            case 3:
            case 12:
              seg(left, right);
              break;
            case 4:
            case 11:
              seg(top, right);
              break;
            case 5:
              seg(left, top);
              seg(bottom, right);
              break;
            case 6:
            case 9:
              seg(top, bottom);
              break;
            case 7:
            case 8:
              seg(left, top);
              break;
            case 10:
              seg(left, bottom);
              seg(top, right);
              break;
          }
        }
      }
      ctx.strokeStyle = `rgba(${rgb},${index ? alpha * 1.9 : alpha})`;
      ctx.lineWidth = index ? 1.25 : 0.8;
      ctx.stroke();
    }
  }

  function frame(now) {
    raf = 0;
    if (!visible) return;
    if (now - last > 50) {
      // about 20 frames a second is plenty for drifting land
      t += ((speed * Math.min(now - last, 200)) / 1000) * 4;
      last = now;
      draw();
    }
    raf = requestAnimationFrame(frame);
  }

  new ResizeObserver(resize).observe(canvas);
  if (!reduced) {
    new IntersectionObserver(([e]) => {
      visible = e.isIntersecting;
      if (visible && !raf) raf = requestAnimationFrame(frame);
    }).observe(canvas);
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
}

document.querySelectorAll("canvas.topo").forEach((c, i) => {
  contourMap(c, i === 0 ? {} : { seed: 31, scale: 0.0036, levels: 12 });
});

/* ---------- Navigation border on scroll ---------- */

const nav = document.querySelector(".nav");
const onScroll = () => nav.classList.toggle("scrolled", scrollY > 8);
addEventListener("scroll", onScroll, { passive: true });
onScroll();

/* ---------- Reveal on scroll, staggered within a group ---------- */

const revealer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.add("in");
      revealer.unobserve(e.target);
    }
  },
  { rootMargin: "0px 0px -8% 0px" },
);
document.querySelectorAll(".reveal").forEach((el) => {
  const siblings = [...el.parentElement.children].filter((c) => c.classList.contains("reveal"));
  el.style.setProperty("--delay", `${Math.min(siblings.indexOf(el), 6) * 70}ms`);
  revealer.observe(el);
});

/* ---------- The Takeout sort (FLIP animation) ---------- */

const win = document.querySelector(".window[data-state]");
const toggle = document.querySelector(".sort-toggle");
if (win && toggle) {
  const list = win.querySelector(".files");
  const original = [...list.children];

  function setState(sorted) {
    const before = new Map(original.map((li) => [li, li.getBoundingClientRect()]));
    win.dataset.state = sorted ? "sorted" : "messy";
    toggle.setAttribute("aria-pressed", String(sorted));
    const order = sorted ? [...original].sort((a, b) => rank(a) - rank(b)) : original;
    for (const li of order) list.appendChild(li);
    if (reduced) return;
    for (const li of original) {
      const a = before.get(li),
        b = li.getBoundingClientRect();
      const dy = a.top - b.top;
      if (!dy || li.dataset.sorted === "x") continue;
      li.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
        duration: 700,
        easing: "cubic-bezier(.2,.8,.2,1)",
      });
    }
  }
  const rank = (li) => (li.dataset.sorted === "x" ? 99 : Number(li.dataset.sorted));

  toggle.addEventListener("click", () => setState(win.dataset.state !== "sorted"));
  // Sort once by itself, when the window has been in view for a moment.
  let auto = true;
  toggle.addEventListener(
    "click",
    () => {
      auto = false;
    },
    { once: true },
  );
  new IntersectionObserver(
    ([e], obs) => {
      if (!e.isIntersecting) return;
      obs.disconnect();
      setTimeout(() => {
        if (auto && win.dataset.state === "messy") setState(true);
      }, 1600);
    },
    { threshold: 0.6 },
  ).observe(win);
}

/* ---------- The terminal types itself ---------- */

const term = document.querySelector(".terminal code");
if (term && !reduced) {
  const lines = term.innerHTML.split("\n");
  term.innerHTML = lines.map((l) => `<span class="line">${l || " "}</span>`).join("\n");
  const spans = [...term.querySelectorAll(".line")];
  new IntersectionObserver(
    ([e], obs) => {
      if (!e.isIntersecting) return;
      obs.disconnect();
      spans.forEach((s, i) => {
        const pause = i === 0 ? 0 : i < 4 ? 500 + i * 160 : 1500 + i * 90;
        setTimeout(() => s.classList.add("on"), pause);
      });
    },
    { threshold: 0.5 },
  ).observe(term);
}

/* ---------- The plots lean towards the pointer ---------- */

const plots = document.querySelector(".plots");
if (plots && !reduced && matchMedia("(pointer: fine)").matches) {
  const items = [...plots.querySelectorAll(".plot")];
  addEventListener(
    "pointermove",
    (e) => {
      const x = e.clientX / innerWidth - 0.5,
        y = e.clientY / innerHeight - 0.5;
      items.forEach((p, i) => {
        const depth = 6 + (i % 4) * 5;
        p.style.setProperty("--px", `${(-x * depth).toFixed(1)}px`);
        p.style.setProperty("--py", `${(-y * depth).toFixed(1)}px`);
      });
    },
    { passive: true },
  );
}
