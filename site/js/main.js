(() => {
  const RELEASE = window.SPITIFO_RELEASE ?? {}; // without it the buttons open the latest release
  const REPO = "https://github.com/asormar/spitifo";
  const LATEST = `${REPO}/releases/latest`;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const root = document.documentElement;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  // The same few curves and durations as the CSS.
  const tokens = getComputedStyle(root);
  const EASE = tokens.getPropertyValue("--ease"), SPRING = tokens.getPropertyValue("--spring");
  const [PRESS, QUICK, ENTER, MOVE] = ["press", "quick", "enter", "move"].map((name) => parseFloat(tokens.getPropertyValue(`--t-${name}`)));

  /* --- System ---------------------------------------------------------------- */
  const NAMES = { windows: "Windows", android: "Android", iphone: "iPhone", ipad: "iPad", mac: "Mac", linux: "Linux", other: "este sistema" };
  function detect(ua, touchPoints) {
    if (/android/i.test(ua)) return "android"; // before Linux: Android says Linux too
    if (/iphone|ipod/i.test(ua)) return "iphone";
    if (/ipad/i.test(ua) || (/macintosh/i.test(ua) && touchPoints > 1)) return "ipad"; // an iPad claims to be a Mac
    if (/windows nt/i.test(ua)) return "windows";
    if (/macintosh/i.test(ua)) return "mac";
    if (/linux|cros/i.test(ua)) return "linux";
    return "other";
  }
  const os = detect(navigator.userAgent, navigator.maxTouchPoints);
  root.dataset.os = os;
  const computer = !["android", "iphone", "ipad"].includes(os);

  /* --- Release data ----------------------------------------------------------- */
  const read = (path) => path.split(".").reduce((value, key) => value?.[key], RELEASE);
  $$("[data-text]").forEach((el) => {
    const value = read(el.dataset.text);
    if (value) el.textContent = value;
    else el.closest(".needs-js")?.remove(); // the rest of the sentence still reads well
  });
  $$("[data-link]").forEach((el) => {
    const url = read(el.dataset.link);
    if (url) el.href = url;
    else delete el.dataset.download; // it opens a page: no download starts
  });

  const pointTo = (link, name) => {
    const url = RELEASE[name]?.url;
    link.href = url ?? LATEST;
    if (url) link.dataset.download = name;
  };
  // A size never splits from its unit.
  const details = (...parts) => parts.filter(Boolean).map((part) => part.replace(/ MB$/, "\u00a0MB")).join(" · ");
  const otherLink = (name) => {
    const link = document.createElement("a");
    const icon = document.createElement("span");
    icon.className = `i i-${name === "windows" ? "desktop" : "device-mobile"}`;
    icon.ariaHidden = "true";
    const size = RELEASE[name]?.size;
    if (name === "android" && computer) { // the file is no use here: the guide shows the code for the phone
      link.href = "#b1";
      link.dataset.guide = "android";
      link.append(icon, "Instalar en un móvil Android");
    } else {
      pointTo(link, name);
      link.append(icon, `Descargar para ${NAMES[name]}${size ? ` (${size})` : ""}`);
    }
    return link;
  };
  const supported = os === "windows" || os === "android";
  $$(".download").forEach((block) => {
    const button = $("[data-main]", block);
    const meta = $(".download__meta", block);
    const others = $(".download__others", block);
    if (supported) {
      pointTo(button, os);
      $("[data-label]", button).textContent = `Descargar para ${NAMES[os]}`;
      meta.textContent = details("Gratis", RELEASE.version && `versión ${RELEASE.version}`, RELEASE[os]?.size) + (os === "android" ? "\u00a0· Android 11 o posterior" : "");
      others.replaceChildren(otherLink(os === "windows" ? "android" : "windows"));
    } else {
      button.href = REPO;
      $(".i", button).className = "i i-code";
      $("[data-label]", button).textContent = "Ver el código";
      meta.textContent = `No hay versión para ${NAMES[os]}. spitifo funciona en Windows y en Android 11 o posterior.`;
      others.replaceChildren(otherLink("windows"), otherLink("android"));
    }
  });

  /* --- Theme: the system's, or the opposite if you ask for it ------------------ */
  const scheme = $('meta[name="color-scheme"]');
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const current = () => (scheme.content === "light dark" ? (dark.matches ? "dark" : "light") : scheme.content);
  const themeChanged = () => document.dispatchEvent(new Event("themechange"));
  $(".theme").addEventListener("click", () => {
    const next = current() === "dark" ? "light" : "dark";
    const followsSystem = next === (dark.matches ? "dark" : "light");
    scheme.content = followsSystem ? "light dark" : next;
    try {
      if (followsSystem) localStorage.removeItem("spitifo-site-theme");
      else localStorage.setItem("spitifo-site-theme", next);
    } catch { /* no storage: the choice lasts for this visit */ }
    themeChanged();
  });
  dark.addEventListener("change", themeChanged);

  /* --- Side and track on screen: the last track to cross the reading line, also after a jump.
     Side B starts a little before, when the record shows it (--turn in record.css). --- */
  const tracks = $$("[data-track]");
  const sheet = $(".tracks-sheet");
  const opener = $(".bar");
  sheet.append($(".sleeve .tracklist ol").cloneNode(true));
  sheet.addEventListener("click", (event) => { if (event.target.closest("a")) sheet.hidePopover(); });
  // It opens on the track you are in, and closes when the focus goes on with the page.
  sheet.addEventListener("toggle", () => {
    const here = $("[aria-current]", sheet);
    if (here) sheet.scrollTop = here.offsetTop + here.offsetHeight / 2 - sheet.clientHeight / 2;
  });
  [opener, sheet].forEach((el) => el.addEventListener("focusout", ({ relatedTarget: next }) => {
    if (next && !sheet.contains(next) && !opener.contains(next)) sheet.hidePopover();
  }));
  const links = $$(".tracklist a, .tracks-sheet a");
  const sideB = $("#cara-b");
  const phone = matchMedia("(max-width: 860px)");
  const firstOfB = $("[data-track]", sideB);
  const turn = () => Number(getComputedStyle(sideB).getPropertyValue("--turn"));
  // High enough to mark the track a link takes you to, and not the next one when it is short.
  const line = () => Math.min(innerHeight * .3, 220);
  let onScreen;
  const look = () => {
    const middle = innerHeight / 2;
    const { top, bottom } = $(".sides").getBoundingClientRect();
    const played = tracks.findLastIndex((el) => el.getBoundingClientRect().top <= line());
    const turned = sideB.getBoundingClientRect().top <= innerHeight * turn() ? tracks.indexOf(firstOfB) : 0;
    const id = top > middle || bottom < (phone.matches ? middle : line()) ? "" : tracks[Math.max(played, turned)].id;
    if (id === onScreen) return;
    const forward = tracks.findIndex((el) => el.id === id) >= tracks.findIndex((el) => el.id === onScreen);
    const changes = Boolean(id && onScreen);
    onScreen = id;
    if (id) root.dataset.side = id[0].toUpperCase();
    else delete root.dataset.side;
    if (id) $$(".tracklist ol, .tracks-sheet ol").forEach((list) => list.style.setProperty("--row", tracks.findIndex((el) => el.id === id)));
    links.forEach((link) => {
      if (link.hash !== `#${id}`) return link.removeAttribute("aria-current");
      link.setAttribute("aria-current", "location");
      const title = document.createElement("span");
      title.textContent = link.lastChild.textContent;
      const bar = $(".bar__text");
      if (bar.textContent === link.textContent) return;
      bar.replaceChildren(link.firstChild.cloneNode(true), title);
      if (changes && !still.matches) bar.animate([{ opacity: 0, transform: `translateY(${forward ? 10 : -10}px)` }, {}], { duration: ENTER, easing: EASE });
    });
  };
  const crossing = new IntersectionObserver(look, { rootMargin: "-50% 0px -50% 0px" });
  $$(".hero, .screens, .sides, .side, [data-track], .credits").forEach((el) => crossing.observe(el));
  let watching = [];
  const watch = () => {
    watching.forEach((observer) => observer.disconnect());
    const reading = new IntersectionObserver(look, { rootMargin: `${-Math.floor(line())}px 0px ${Math.floor(line()) - innerHeight}px 0px` });
    [...tracks, $(".sides"), $(".credits")].forEach((el) => reading.observe(el));
    const turning = new IntersectionObserver(look, { rootMargin: `0px 0px ${(turn() - 1) * 100}% 0px` });
    turning.observe(sideB);
    watching = [reading, turning];
  };
  watch();
  addEventListener("resize", watch);

  /* --- Installation guide ------------------------------------------------------- */
  const guide = $(".guide");
  const position = { windows: 1, android: 1 }; // each system remembers its step
  const downloaded = { windows: false, android: false };
  let system = supported ? os : "other";
  const ORDER = ["windows", "android", "other"];
  const panels = { windows: $("[data-system=windows]"), android: $("[data-system=android]"), other: $(".unsupported") };
  let shown; // what is on screen: a system's panel and, inside it, a step
  let moving = [];
  if (!supported && os !== "other") $("[data-unsupported]").textContent = `No hay versión para ${NAMES[os]}`;

  /* What leaves goes out quickly the way you came from, and what arrives comes from the other side. */
  function slide(before, after, direction) {
    moving.forEach((animation) => animation.cancel());
    moving = [];
    if (!before || before === after || still.matches) return;
    moving = [
      before.animate([{ visibility: "visible", opacity: 1, transform: "none" }, { visibility: "visible", opacity: 0, transform: `translateX(${direction * -24}px)` }], { duration: PRESS, easing: EASE }),
      after.animate([{ opacity: 0, transform: `translateX(${direction * 24}px)` }, { opacity: 1, transform: "none" }], { duration: MOVE, delay: 60, easing: EASE, fill: "backwards" }),
    ];
  }
  function paint(focus = false) {
    $(`[name=system][value=${system}]`).checked = true;
    const panel = panels[system];
    const before = shown;
    for (const name of ORDER) panels[name].classList.toggle("off", name !== system);
    $(".controls").classList.toggle("off", system === "other");
    if (system === "other") {
      shown = { system, number: 0, active: panel };
      return slide(before && panels[before.system], panel, 1);
    }

    const number = position[system];
    const steps = $$(".step", panel);
    steps.forEach((el, i) => el.classList.toggle("off", i + 1 !== number));
    const index = $(".index", panel).style;
    index.setProperty("--step", number - 1);
    index.setProperty("--across", (number - 1) % 2); // the same place, when the names go two and two
    index.setProperty("--down", Math.floor((number - 1) / 2));
    $$(".index button", panel).forEach((button, i) => {
      button.classList.toggle("done", i + 1 < number);
      if (i + 1 === number) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    });
    $("[data-count]").textContent = `Paso ${number} de ${steps.length}`;
    $("[data-back]").hidden = number === 1;
    $("[data-next]").classList.toggle("off", number === steps.length); // its place stays, so Atrás does not move under the pointer
    $("[data-next]").classList.toggle("btn--soft", number === 1 && !downloaded[system]); // on step 1 the download leads, until you press it
    $(".btn--main", panel).classList.toggle("btn--soft", downloaded[system]);

    const active = steps[number - 1];
    if (focus) $("h4", active).focus({ preventScroll: true });
    if (focus && guide.getBoundingClientRect().top < 0) guide.scrollIntoView({ block: "start" });
    shown = { system, number, active };
    if (before && before.system !== system) slide(panels[before.system], panel, Math.sign(ORDER.indexOf(system) - ORDER.indexOf(before.system)));
    else slide(before?.active, active, Math.sign(number - (before?.number ?? number)));
    // The file to open shows how many times to press it.
    const file = $(".file--on", active);
    if (file && before && before.active !== active && !still.matches) {
      moving.push(file.animate([{ transform: "none" }, { transform: "scale(.97)" }, { transform: "none" }], { duration: ENTER, delay: MOVE * 1.5, easing: EASE, iterations: system === "windows" ? 2 : 1 }));
    }
  }
  const go = (number) => {
    position[system] = number;
    paint(true);
  };
  $$("[name=system]").forEach((radio) => radio.addEventListener("change", () => { system = radio.value; paint(); }));
  $$(".index").forEach((index) => $$("button", index).forEach((button, i) => button.addEventListener("click", () => go(i + 1))));
  $("[data-back]").addEventListener("click", () => go(position[system] - 1));
  $("[data-next]").addEventListener("click", () => go(position[system] + 1));

  // Practice drawings. The page ships them solved, so they also explain without JavaScript.
  const warning = $(".warning");
  const warningNote = $("figcaption", warning.closest("figure"));
  const more = $("[data-more]", warning);
  const runAnyway = $("[data-run]", warning);
  const stop = $("[data-stop]", warning);
  more.disabled = runAnyway.disabled = stop.disabled = false;
  runAnyway.classList.add("off"); // its place stays, so "No ejecutar" does not move
  warningNote.textContent = "Dibujo para practicar: pulsa «Más información». No instala nada.";
  more.addEventListener("click", () => {
    runAnyway.classList.remove("off");
    runAnyway.focus();
    more.classList.add("off");
    if (!still.matches) runAnyway.animate([{ opacity: 0, transform: "translateY(12px)" }, {}], { duration: ENTER, easing: EASE });
    warningNote.textContent = "Muy bien. Ahora pulsa «Ejecutar de todas formas».";
  });
  runAnyway.addEventListener("click", () => {
    warningNote.textContent = "Eso es. En tu equipo, con esto empieza la instalación.";
    if (runAnyway.classList.contains("done")) return;
    runAnyway.classList.add("done");
    if (!still.matches) $(".i", runAnyway).animate([{ opacity: 0, transform: "scale(.5)" }, {}], { duration: MOVE, easing: SPRING });
  });
  stop.addEventListener("click", () => {
    const next = more.classList.contains("off") ? "Ejecutar de todas formas" : "Más información";
    runAnyway.classList.remove("done");
    warningNote.textContent = `Con ese botón la ventana se cierra y no se instala nada. Si te pasa, vuelve a abrir el archivo. Aquí, sigue con «${next}».`;
  });

  const permission = $("[data-permission]");
  const permissionNote = $("figcaption", permission.closest("figure"));
  const permissionHint = "Dibujo para practicar: activa el permiso. El nombre cambia según el móvil.";
  permission.disabled = false;
  permission.checked = false;
  permissionNote.textContent = permissionHint;
  permission.addEventListener("change", () => {
    permissionNote.textContent = permission.checked ? "Eso es. En tu móvil, vuelve atrás y sigue." : permissionHint;
  });

  paint();

  /* --- Questions: the ones below make room by sliding, not by jumping ------------------ */
  const below = [".faq details", ".credits", ".closing", ".foot"].flatMap((selector) => $$(selector));
  let sliding = [];
  $$(".faq summary").forEach((summary) => summary.addEventListener("click", () => {
    if (still.matches) return;
    const question = summary.parentElement;
    const rest = below.slice(below.indexOf(question) + 1).filter((el) => el.getBoundingClientRect().top < innerHeight * 1.5);
    const tops = rest.map((el) => el.getBoundingClientRect().top);
    requestAnimationFrame(() => { // the answer is already open or closed, and not painted yet
      sliding.forEach((animation) => animation.cancel());
      const duration = question.open ? MOVE : QUICK;
      sliding = rest.map((el, i) => el.animate([{ transform: `translateY(${tops[i] - el.getBoundingClientRect().top}px)` }, { transform: "none" }], { duration, easing: EASE }));
      if (question.open) sliding.push($("div", question).animate([{ opacity: 0, transform: "translateY(-8px)" }, {}], { duration, easing: EASE }));
    });
  }));

  /* --- After a download, the next step shows up next to the button you pressed ------ */
  const answers = $$(".said").map((el) => ({ el, atFirst: [...el.childNodes] }));
  function answer(link, name) {
    const said = $(".said", link.closest(".here, .step__text, .download"));
    const icon = document.createElement("span");
    icon.className = "i i-check-circle-fill";
    icon.ariaHidden = "true";
    const next = document.createElement(link.closest(".guide") ? "b" : "a");
    if (next.localName === "a") next.href = "#b1";
    next.textContent = next.localName === "a" ? "Ver cómo se instala" : "Siguiente";
    const before = next.localName === "a" ? "La descarga ha empezado. "
      : name === "android" && computer ? "La descarga ha empezado. Cuando termine, pasa el archivo a tu móvil y pulsa " : "La descarga ha empezado. Cuando termine, pulsa ";
    for (const { el, atFirst } of answers) if (el !== said) el.replaceChildren(...atFirst);
    said.replaceChildren(icon, before, next, next.localName === "b" ? "." : "");
    if (!still.matches) said.animate([{ opacity: 0, transform: "translateY(8px)" }, {}], { duration: ENTER, easing: EASE });
  }
  document.addEventListener("click", (event) => {
    const link = event.target.closest("[data-download], [data-guide]");
    if (!link) return;
    const name = link.dataset.download;
    if (name) {
      system = name;
      downloaded[name] = true;
      position[name] = Math.max(position[name], link.closest(".guide") ? 1 : 2);
      answer(link, name);
    } else if (link.dataset.guide) {
      system = link.dataset.guide;
      position[system] = 1; // the code to open this page on the phone
    } else if (supported) {
      system = os;
      position[os] = Math.max(position[os], 2); // the file is already there
    }
    paint();
  });
})();
