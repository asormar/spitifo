/* The record's journey. Each piece is a list of [scroll in px, style]: a scroll
   timeline plays it in the compositor, and without one the same animations, paused,
   follow the scroll. With reduced motion none of this runs and the CSS scene stays. */
(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const root = document.documentElement;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const timeline = "ScrollTimeline" in window ? new ScrollTimeline({ source: root, axis: "block" }) : null;
  const SWING = getComputedStyle(root).getPropertyValue("--swing").trim();
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

  /* Offsets, not client rects: transforms must not move them. */
  const box = (el) => {
    let x = 0, y = 0;
    for (let node = el; node; node = node.offsetParent) { x += node.offsetLeft; y += node.offsetTop; }
    const width = el.offsetWidth, height = el.offsetHeight;
    return { x, y, width, height, right: x + width, bottom: y + height, cx: x + width / 2, cy: y + height / 2 };
  };
  const at = (x, y, scale) => ({ transform: `translate(${x}px,${y}px) scale(${scale})` });
  const tilt = (x, y) => ({ transform: `rotateX(${x}deg) rotateY(${y}deg)` });
  const spin = (deg) => ({ transform: `rotate(${deg}deg)` });

  function choreography() {
    const vw = root.clientWidth, vh = innerHeight;
    const max = Math.max(1, root.scrollHeight - vh);
    const hero = $(".hero").offsetHeight;
    const spot = box($(".spot")), d = spot.width;
    const a = box($("#cara-a")), b = box($("#cara-b"));
    const phone = vw <= 860;
    // The turn: halfway, side B shows and main.js changes the track list.
    const edge = b.y - vh * Number(getComputedStyle($("#cara-b")).getPropertyValue("--turn"));
    const s0 = edge - vh * (phone ? .22 : .2), s1 = edge + vh * (phone ? .22 : .2);
    const turn = (t) => s0 + (s1 - s0) * t;
    const start = a.y - vh / 2, end = b.bottom - vh / 2;
    const pieces = [];
    let path;

    const doc = (scroll, px, py, scale, ease) => [scroll, at(px, py - scroll, scale), ease]; // a place on the page
    // The end: it comes back rolling from the right and goes into the sleeve that waits there.
    const shelf = box($(".shelf"));
    const slot = { x: shelf.x + shelf.width * .92, y: shelf.y + shelf.height * .5, scale: .95 * shelf.width / d };
    const home = Math.min(max, shelf.y + shelf.height + 48 - vh * .55), comes = Math.min(shelf.y + shelf.height * .2 - vh, home - 200);
    const outside = vw + d * slot.scale;
    const rolls = (outside - slot.x) / (Math.PI * d * slot.scale) * 360;
    const back = Array.from({ length: 9 }, (_, i) => { // it slows down as it goes in, and never leaves its floor
      const t = i / 8;
      return doc(comes + (home - comes) * t, outside + (slot.x - outside) * (1 - (1 - t) ** 2), slot.y, slot.scale);
    });
    if (home < max) back.push(doc(home + vh, slot.x, slot.y, slot.scale)); // the page may go on a little

    if (phone) {
      // It rolls out along its own floor, and rolls back in with the bar.
      const bar = $(".bar");
      const y = vh - (parseFloat(getComputedStyle(bar).bottom) || 8) - 32, small = 48 / d, x = 42;
      const away = vw + d * .6, gone = hero * .5, down = vh + 60;
      path = [[0, at(spot.cx, spot.cy, 1)], [hero * .06, at(spot.cx, spot.cy - hero * .06, 1), "ease-in"], [gone, at(away, spot.cy - gone, 1)],
        [gone, at(-60, down, small)], [start, at(-60, y + 80, small)], [start + vh * .14, at(x, y, small)],
        [s0, at(x, y, small), SWING], [turn(.5), at(x + 4, y - 6, small * 1.2), SWING], [s1, at(x, y, small)],
        [end - vh * .12, at(x, y, small)], [end, at(x, down, small)]];
      path.push(...back);
      pieces.push([bar, [[start, { transform: "translateY(88px)" }], [start + vh * .14, { transform: "none" }], [end - vh * .12, { transform: "none" }], [end, { transform: "translateY(88px)" }]]]);
    } else {
      // Down beside the title, behind both captures, out below them and into the column.
      const title = document.createRange();
      title.selectNodeContents($("#screens-title"));
      const titleRight = title.getBoundingClientRect().right;
      const desktop = box($(".screen--desktop")), mobile = box($(".screen--phone"));
      const sleeve = $(".sleeve"), column = box(sleeve.parentElement), space = getComputedStyle(sleeve.parentElement);
      const stage = box($(".stage")), top = parseFloat(getComputedStyle(sleeve).top) || 0;
      // Where the column puts it, and not where sticky has it now: the page may open halfway down.
      const stuck = box(sleeve).y - column.y - parseFloat(space.paddingTop);
      stage.cy -= stuck;
      const lane = .5, r = d * lane / 2, side = stage.width * .96 / d;
      const x = Math.max(titleRight + 28 + r, mobile.cx);
      const cy = top + stage.cy - column.y - parseFloat(space.paddingTop);
      const docks = stage.cy - cy;
      const leaves = column.bottom - parseFloat(space.paddingBottom) - sleeve.offsetHeight - top;
      const behind = Math.max(hero * .98, desktop.bottom - vh * .6);
      const middle = at(vw / 2, vh / 2, Math.min(vh * .62, vw * .42, 560) / d);
      path = [doc(0, spot.cx, spot.cy, 1), doc(hero * .08, spot.cx, spot.cy, 1, "cubic-bezier(.4,0,.7,.8)"),
        doc(hero * .58, x, mobile.y - r * .9, lane), doc(hero * .84, mobile.cx, mobile.cy, lane, SWING),
        doc(behind, stage.cx, desktop.bottom - stage.width * .48 - 8, side * .94), doc(docks, stage.cx, stage.cy, side),
        [s0, at(stage.cx, cy, side), SWING], [turn(.5), middle, SWING], [s1, at(stage.cx, cy, side)],
        [leaves, at(stage.cx, cy, side)], [leaves + vh, at(stage.cx, cy - vh, side)],
        ...back];
      pieces.push([$(".sleeve .tracklist"), [[s0, { opacity: 1 }], [turn(.2), { opacity: 0 }], [turn(.8), { opacity: 0 }], [s1, { opacity: 1 }]]]);
      // Its shadow on the page gets as thin as the record looks, and falls lower as it lifts.
      const cast = (opacity, tilted = 0) => {
        const flat = Math.max(.2, Math.abs(Math.cos(tilted * Math.PI / 180)));
        return { opacity, transform: `translate(2%,${18 - 12 * flat}%) scale(1.02,${1.02 * flat})` };
      };
      const lifted = Array.from({ length: 11 }, (_, i) => {
        const half = (i % 5) / 5 || (i ? 1 : 0), swing = half * half * (3 - 2 * half);
        return [turn(i / 10), cast(1, i <= 5 ? 9 + 99 * swing : 108 + 83 * swing)];
      });
      pieces.push([$(".trip__cast"), [[behind, cast(0)], [docks, cast(1)], ...lifted]]);
    }
    pieces.push([$(".trip__at"), path]);
    // Its shadow on the sleeve leaves with it.
    const away = path.findIndex(([y]) => y >= hero * .5);
    const [leave, , leaving] = path[away - 1], [there, target] = path[away];
    const reach = new DOMMatrix(target.transform);
    pieces.push([$(".jacket__shade"), [[leave, { transform: "none", opacity: 1 }, leaving], [there, { transform: `translate(${reach.e - spot.cx}px,${reach.f + there - spot.cy}px)`, opacity: 0 }]]]);
    const turns = [[0, tilt(4, -32)], [hero * .58, tilt(8, -8)], [start, tilt(12, 24)], [s0, tilt(9, -20), SWING], [turn(.5), tilt(108, -14), SWING], [s1, tilt(191, 20)], [end, tilt(186, -22)], [comes, tilt(182, 34)], [comes + (home - comes) * .45, tilt(182, 34), SWING], [home, tilt(182, -17)]];
    for (const el of $$(".trip .vinyl__turn")) pieces.push([el, turns]);
    pieces.push([$(".trip__mirror"), [[hero * .04, { opacity: .28 }], [hero * .16, { opacity: 0 }]]], [$(".trip__floor"), [[hero * .04, { opacity: 1 }], [hero * .16, { opacity: 0 }]]]);
    for (const el of $$(".trip .vinyl__side img")) pieces.push([el, [[0, spin(0)], [comes, spin(comes / 4)], [home, spin(comes / 4 + rolls)], [max + 1, spin(comes / 4 + rolls)]]]);
    // The light belongs to the room: as the record tilts, the beams move over it.
    for (const el of $$(".trip .vinyl__side i")) pieces.push([el, [[0, spin(0)], [start, spin(60)], [s0, spin(-40)], [s1, spin(50)], [max, spin(-40)]]]);
    return { max, pieces };
  }

  let running = [], max = 1, size = "";
  const follow = () => running.forEach((animation) => { animation.currentTime = 1000 * clamp(scrollY / max, 0, 1); });
  function mount() {
    const now = `${still.matches} ${innerWidth} ${innerHeight} ${root.scrollHeight}`;
    if (now === size) return;
    size = now;
    root.classList.toggle("live", !still.matches);
    // The same animation gets its new places: a fresh one would play over the entrance.
    const before = new Map(running.map((animation) => [animation.effect.target, animation]));
    running = [];
    if (still.matches) return before.forEach((animation) => animation.cancel());
    const plan = choreography();
    max = plan.max;
    for (const [el, steps] of plan.pieces) {
      let last = 0;
      const frames = steps.map(([y, style, easing = "linear"]) => ({ ...style, easing, offset: last = Math.max(last, clamp(y / max, 0, 1)) }));
      if (frames[0].offset > 0) frames.unshift({ ...frames[0], offset: 0, easing: "linear" });
      if (frames.at(-1).offset < 1) frames.push({ ...frames.at(-1), offset: 1 });
      const known = before.get(el);
      if (known) {
        before.delete(el);
        known.effect.setKeyframes(frames);
        running.push(known);
        continue;
      }
      const animation = el.animate(frames, { fill: "both", ...(timeline ? { timeline } : { duration: 1000 }) });
      if (!timeline) animation.pause();
      running.push(animation);
    }
    before.forEach((animation) => animation.cancel());
    if (!timeline) follow();
  }

  /* Out of the sleeve, once. Two moves overlap, so the record never stops halfway: it is
     pulled out while it swings edge-on, and a spring brings it round to lean on the sleeve.
     It rolls as far as it travels, like a wheel, and passes its resting place a little
     before it settles. It goes in front of the sleeve at `clear`, when they do not touch. */
  const smooth = (t) => { const u = clamp(t, 0, 1); return u * u * u * (u * (6 * u - 15) + 10); };
  const spring = (t, pace, damping) => {
    if (t <= 0) return 0;
    const wave = pace * Math.sqrt(1 - damping * damping);
    return 1 - Math.exp(-damping * pace * t) * (Math.cos(wave * t) + damping * pace / wave * Math.sin(wave * t));
  };
  function entrance() {
    if (still.matches || scrollY > innerHeight / 3) return Promise.resolve();
    const f = $(".stand").offsetWidth, d = $(".spot").offsetWidth;
    const delay = 200, total = 2000, clear = 800, inside = -.55, far = .19;
    const frame = (ms) => {
      const pull = smooth(ms / 850), back = spring((ms - 690) / 1000, 7.4, .62);
      return {
        x: inside + (far - inside) * pull - far * back,
        yaw: 49 - 87 * pull + 38 * back,
        scale: 1 - (1 - .95 * f / d) * (1 - back),
        low: -.015 * f * (1 - back),
        near: clamp(back, 0, 1),
        tug: smooth(ms / 480) - spring((ms - 420) / 1000, 11, .42),
      };
    };
    const last = 60;
    const frames = Array.from({ length: last + 1 }, (_, i) => frame(total * i / last));
    const play = (el, style, options) => el.animate(frames.map((now, i) => (i === last ? {} : style(now, total * i / last))), { duration: total, delay, fill: "backwards", ...options });
    $(".trip").animate([{ zIndex: 1 }, { zIndex: 1 }], { duration: delay + clear, fill: "backwards" });
    const main = play($(".trip__in"), ({ x, scale, low }) => ({ transform: `translate(${x * f}px,${low}px) scale(${scale})` }));
    $$(".trip .vinyl__entry").forEach((el) => play(el, ({ yaw }) => ({ transform: `rotateY(${yaw}deg)` })));
    $$(".trip .vinyl__side--a img").forEach((el) => play(el, ({ x }) => ({ transform: `rotate(${x * f / d * 360 / Math.PI}deg)` }), { composite: "add" }));
    // The card gives way while the record drags against it, and springs back when it is out.
    $$(".stand .jacket__sway").forEach((el) => play(el, ({ tug }) => ({ transform: `translateX(${tug * .012 * f}px) rotateY(${tug * -5}deg)` })));
    play($(".jacket__shade"), ({ x, near }, ms) => ({ transform: `translateX(${x * f * 1.6}px) scale(${1.12 - near * .12})`, opacity: ms < clear ? 0 : near }));
    play($(".trip__mirror"), ({ x }) => ({ opacity: .28 * smooth((x - inside) / .5) }));
    play($(".trip__floor"), ({ x }) => ({ opacity: smooth((x - inside) / .5) }));
    return main.finished;
  }

  /* The scene leans a little towards the mouse. It eases after it and rests when it gets there. */
  function lean() {
    const hero = $(".hero");
    const parts = [...$$(".trip .vinyl__entry").map((el) => [el, 6, 4]), ...$$(".jacket__sway").map((el) => [el, 3, 2])];
    const lights = $$(".trip .vinyl__side i");
    const now = { x: 0, y: 0 }, goal = { x: 0, y: 0 };
    let asked = 0, before = 0;
    const step = (time) => {
      const pull = 1 - Math.exp(-clamp(time - before, 0, 50) / 140);
      before = time;
      for (const axis of ["x", "y"]) now[axis] += (goal[axis] - now[axis]) * pull;
      for (const [el, yaw, pitch] of parts) el.style.transform = `rotateX(${-now.y * pitch}deg) rotateY(${now.x * yaw}deg)`;
      for (const el of lights) el.style.rotate = `${now.x * 14}deg`;
      asked = Math.abs(goal.x - now.x) + Math.abs(goal.y - now.y) > .002 ? requestAnimationFrame(step) : 0;
    };
    const aim = (x, y) => {
      goal.x = x;
      goal.y = y;
      if (asked) return;
      before = performance.now();
      asked = requestAnimationFrame(step);
    };
    hero.addEventListener("pointermove", (event) => {
      if (event.pointerType !== "mouse" || still.matches) return;
      aim(event.clientX / innerWidth * 2 - 1, event.clientY / innerHeight * 2 - 1);
    }, { passive: true });
    hero.addEventListener("pointerleave", () => aim(0, 0));
  }

  mount();
  root.classList.add("ready");
  entrance().then(lean, () => {});

  if (!timeline) {
    let asked = 0;
    addEventListener("scroll", () => { asked ||= requestAnimationFrame(() => { asked = 0; follow(); }); }, { passive: true });
  }
  let wait;
  const later = () => { clearTimeout(wait); wait = setTimeout(mount, 80); };
  new ResizeObserver(later).observe(document.body);
  addEventListener("resize", later);
  still.addEventListener("change", mount);
})();
