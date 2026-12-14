/* One small moment per track, played once when it comes into view. The page is finished
   without them: each one starts from an earlier state and ends in what the CSS draws. */
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const tokens = getComputedStyle(document.documentElement);
  const OUT = tokens.getPropertyValue("--ease"), SPRING = tokens.getPropertyValue("--spring"), SWING = tokens.getPropertyValue("--swing");
  const ms = (name) => parseFloat(tokens.getPropertyValue(name));
  const ENTER = ms("--t-enter"), MOVE = ms("--t-move"), SCENE = ms("--t-scene");

  /* It gets ready while only its edge shows, so nothing visible is taken away, and plays
     when there is something to see, or soon after if the reader stops there. */
  function moment(el, build) {
    let ready;
    const play = () => { eye.disconnect(); ready.forEach((animation) => animation.play()); };
    const eye = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      if (!ready) {
        if (still.matches || entry.boundingClientRect.top < innerHeight * .4) return eye.disconnect();
        ready = build(el).map(([part, frames, options]) => part.animate(frames, { fill: "backwards", easing: OUT, ...options }));
        ready.forEach((animation) => animation.pause());
        setTimeout(play, 900);
      }
      if (entry.intersectionRatio >= .6) play();
    }, { threshold: [0, .6] });
    eye.observe(el);
  }
  const pop = { transform: "scale(.6)", opacity: 0 };

  // The headline says «pulsa el botón rosa»: a ripple shows which one, in both captures.
  $$(".screen").forEach((screen) => moment(screen, () => [
    [screen, [{ opacity: 0, transform: "scale(.9)" }, { opacity: .9, offset: .15 }, { opacity: 0, transform: "scale(2.6)" }], { pseudoElement: "::after", duration: 1100, delay: 300, iterations: 2 }],
  ]));

  // A1: every source is asked at the same time, and each one answers when it can.
  moment($(".sources"), (list) => $$("li", list).flatMap((row, i) => {
    const answers = [760, 1240, 980][i];
    return [
      [$(".ask__ring", row), [{ opacity: 1, transform: "none" }, { opacity: 1, offset: .9 }, { opacity: 0, transform: `rotate(${answers * .55}deg)` }], { duration: answers, easing: "linear" }],
      [$(".i", row), [pop, {}], { duration: MOVE, delay: answers - 60, easing: SPRING }],
    ];
  }));

  // A2: the check reads each row and then gives its verdict.
  moment($(".check"), (list) => $$(".song", list).flatMap((song, i) => {
    const start = 120 + i * 420, reads = 620;
    return [
      [song, [{ opacity: 1, transform: "translateX(-100%)" }, { opacity: 1, transform: "translateX(250%)" }], { pseudoElement: "::before", duration: reads, delay: start, easing: SWING }],
      [$(".verdict", song), [pop, {}], { duration: MOVE, delay: start + reads - 80, easing: SPRING }],
      ...($(".verdict--bad", song) ? [[song, ["none", "translateX(-4px)", "translateX(3px)", "translateX(-2px)", "none"].map((transform) => ({ transform })), { duration: MOVE, delay: start + reads, easing: "ease-out" }]] : []),
    ];
  }));

  // A3: the songs it saved turn up; the rest of the Drive stays locked.
  moment($(".drive"), (drive) => [
    ...$$(".drive__song", drive).map((tile, i) => [tile, [{ transform: "translateY(-14px) scale(.9)", opacity: 0 }, {}], { duration: SCENE, delay: 100 + i * 90, easing: SPRING }]),
    ...$$(".drive__other .i", drive).map((lock, i) => [lock, [{ transform: "translateY(-5px)", opacity: 0 }, {}], { duration: ENTER, delay: 420 + i * 40 }]),
  ]);

  /* A4: the genre map, one dot per genre. Big genres float a little in front of small ones,
     and the family of the genre you point at or tap lights up. */
  const map = $(".map");
  const dots = [];
  const read = () => {
    const bytes = Uint8Array.from(atob(window.SPITIFO_GENRES), (char) => char.charCodeAt(0));
    for (let at = 0; at < bytes.length; at += 6) {
      dots.push({ x: ((bytes[at] << 8) | bytes[at + 1]) / 65535, y: ((bytes[at + 2] << 8) | bytes[at + 3]) / 65535, family: bytes[at + 4], size: bytes[at + 5] });
    }
  };
  const sheets = Array.from({ length: 4 }, () => map.appendChild(document.createElement("canvas")));
  const layers = sheets.slice(0, 3), light = sheets[3];
  const PAD = 18;
  let width = 0, height = 0, inks = [], lit = -1;
  const paint = (canvas, some, grow = 0) => {
    const scale = Math.min(devicePixelRatio || 1, 2);
    canvas.width = width * scale;
    canvas.height = height * scale;
    const pen = canvas.getContext("2d");
    pen.scale(scale, scale);
    for (const { x, y, family, size } of some) {
      pen.fillStyle = inks[family];
      pen.beginPath();
      pen.arc(PAD + x * (width - PAD * 2), PAD + y * (height - PAD * 2), 1.1 + size / 24 + grow, 0, 7);
      pen.fill();
    }
  };
  const draw = () => {
    width = map.clientWidth;
    height = map.clientHeight;
    const probe = map.appendChild(document.createElement("i")); // resolves light-dark() to a real colour
    inks = Array.from({ length: 16 }, (_, i) => {
      probe.style.color = `var(--genre-${i})`;
      return getComputedStyle(probe).color;
    });
    probe.remove();
    [[0, 16], [16, 27], [27, 256]].forEach(([from, to], i) => paint(layers[i], dots.filter(({ size }) => size >= from && size < to)));
    show(-1);
  };
  function show(family) {
    if (family === lit) return;
    lit = family;
    if (family >= 0) paint(light, dots.filter((dot) => dot.family === family), .9);
    map.classList.toggle("map--lit", family >= 0);
  }
  const nearest = (event) => {
    const { left, top } = map.getBoundingClientRect();
    let best = 36 ** 2, family = -1;
    for (const dot of dots) {
      const dx = PAD + dot.x * (width - PAD * 2) - event.clientX + left, dy = PAD + dot.y * (height - PAD * 2) - event.clientY + top;
      const far = dx * dx + dy * dy;
      if (far < best) { best = far; family = dot.family; }
    }
    return family;
  };
  map.addEventListener("pointermove", (event) => { if (event.pointerType === "mouse") show(nearest(event)); });
  map.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") show(-1); });
  map.addEventListener("click", (event) => {
    if (event.pointerType === "mouse") return;
    const family = nearest(event);
    show(family === lit ? -1 : family);
  });
  // Its data arrives and is drawn when the reader gets close, not while the page loads.
  new IntersectionObserver(([entry], eye) => {
    if (!entry.isIntersecting) return;
    eye.disconnect();
    const data = document.createElement("script");
    data.src = "js/genre-dots.js";
    data.onload = () => {
      read();
      new ResizeObserver(draw).observe(map);
      document.addEventListener("themechange", draw);
    };
    document.head.append(data);
  }, { rootMargin: "1000px 0px" }).observe(map);

  moment(map, () => layers.map((layer, i) => [layer, [{ opacity: 0, scale: .86 - i * .05 }, {}], { duration: 900, delay: (2 - i) * 140 }]));
  if ("ViewTimeline" in window && !still.matches) {
    const timeline = new ViewTimeline({ subject: map, axis: "block" });
    sheets.forEach((sheet, i) => {
      const drift = [0, 8, 18, 18][i];
      sheet.animate([{ transform: `translateY(${drift}px)` }, { transform: `translateY(${-drift}px)` }], { timeline, fill: "both" });
    });
  }
})();
