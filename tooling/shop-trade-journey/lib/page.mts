// The page a report and a batch's index are drawn on: one HTML document with its own style and script, which loads nothing
// but the pictures and videos beside it.
export const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CSS = `
:root{color-scheme:light dark;--bg:light-dark(#f6f5f8,#141218);--card:light-dark(#fff,#1e1b24);--ink:light-dark(#1c1a22,#eeeaf4);--soft:light-dark(#625d6e,#a9a2b7);--line:light-dark(#dedae6,#37323f);--ok:light-dark(#17713c,#6fd598);--bad:light-dark(#b3261e,#ff9a92);--wait:light-dark(#8a5a00,#f0bf6a);--held:light-dark(#1f5fae,#8fc1ff)}
:root[data-theme=light]{color-scheme:light}:root[data-theme=dark]{color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,sans-serif}a{color:inherit}
main{max-width:1280px;margin:0 auto;padding:32px 24px 64px}h1{font-size:26px;margin:0 0 4px;text-wrap:balance}h2{font-size:18px;margin:0}h3{font-size:16px;margin:0}.earlier{margin-top:40px}
p{margin:4px 0}.soft{color:var(--soft)}.ok{color:var(--ok)}.bad{color:var(--bad)}.wait{color:var(--wait)}.held{color:var(--held)}
.facts{display:flex;flex-wrap:wrap;gap:6px 28px;margin:16px 0 8px}.facts b{display:block;font-size:12px;font-weight:500;color:var(--soft)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin-top:16px}
.card.no{border-color:var(--bad)}.head{display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}.head .t{margin-left:auto;color:var(--soft);font-variant-numeric:tabular-nums}
.shots{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:14px;margin-top:14px}figure{margin:0}.shot{display:block;cursor:zoom-in}
figcaption{font-size:13px;color:var(--soft);margin-bottom:4px}img,video{width:100%;display:block;border:1px solid var(--line);border-radius:6px}.shot img:not([src]){aspect-ratio:1.6}
.case{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px 20px;margin:12px 0 0}.case dt{font-weight:600}.case dd{margin:0}.case ul{list-style:none;margin:0;padding:0}.case li{display:grid;grid-template-columns:1.4em minmax(0,1fr)}
ul{margin:6px 0;padding-left:20px}table{border-collapse:collapse;margin:10px 0;width:100%}th,td{text-align:left;padding:6px 14px 6px 0;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:13px;font-weight:500;color:var(--soft)}td.n{font-variant-numeric:tabular-nums}.table{overflow-x:auto}
summary{cursor:pointer}.card>summary{list-style:none;position:relative;padding-left:24px}.card>summary::-webkit-details-marker{display:none}.card>summary::before{content:"";position:absolute;left:3px;top:6px;width:8px;height:8px;border:solid;border-width:0 2px 2px 0;transform:rotate(-45deg)}.card[open]>summary::before{transform:rotate(45deg)}details.steps{margin-top:14px}.folds{margin-top:16px}.idle{display:none}.both .idle{display:block}.group .card{background:none}.folds [aria-pressed=true]{background:var(--ink);color:var(--bg)}${["passed", "stopped-before-sending", "failed", "blocked", "not-finished"].map((r) => `[data-only=${r}] .uc:not([data-result=${r}]),[data-only=${r}] .group:not(:has(>[data-result=${r}]))`).join(",")}{display:none}.past{padding-top:12px;padding-bottom:12px}.past .card{background:none}.marks{display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13px}
.cues{columns:2 420px;padding:0;list-style:none}.cues li{break-inside:avoid;margin:3px 0}button{font:inherit;font-size:13px;color:inherit;background:none;border:1px solid var(--line);border-radius:6px;padding:1px 8px;cursor:pointer;font-variant-numeric:tabular-nums}
pre{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--bad);margin:8px 0 0}code{font-size:13px;overflow-wrap:anywhere}
#viewer{cursor:zoom-out;color-scheme:dark;width:100vw;height:100dvh;max-width:none;max-height:none;margin:0;border:0;padding:12px 16px;background:#0e0c12;color:#eeeaf4}#viewer[open]{display:grid;grid-template-rows:auto minmax(0,1fr);gap:12px}
#viewer .bar{display:flex;flex-wrap:wrap;gap:6px 24px;align-items:center}#viewer .bar p{margin:0;width:fit-content;cursor:auto}#viewer .said{flex:1 1 420px}#viewer .do{cursor:auto;display:flex;gap:8px;align-items:center}#viewer .do span{white-space:nowrap}
#viewer button{min-height:36px;min-width:36px;border-color:#5b5468;padding:4px 12px}#viewer button[aria-pressed=true]{background:#eeeaf4;color:#0e0c12}#viewer button:disabled{opacity:.4;cursor:default}
#viewer .pics{display:flex;gap:12px;min-height:0;justify-content:center;align-items:center}#viewer img{cursor:auto;flex:0 1 auto;width:auto;min-width:0;max-width:100%;max-height:100%;object-fit:contain}#viewer .pics.two img{max-width:calc(50% - 6px)}
`;

/** Opened by a click on any picture. It walks through the pictures of that run that the page shows, in its order, which is the run's. */
const VIEWER = `<dialog id="viewer" aria-label="Captures"><div class="bar"><div class="said" aria-live="polite"><p class="soft" data-is="case"></p><p><b data-is="step"></b> <b data-is="result"></b></p><p data-is="label"></p></div>
<div class="do"><button data-do="both" aria-pressed="false" title="B">A and B side by side</button><button data-do="back" aria-label="Previous capture" title="Left arrow">&larr;</button><span data-is="place"></span><button data-do="on" aria-label="Next capture" title="Right arrow">&rarr;</button><button data-do="close" title="Esc">Close</button></div></div><div class="pics"></div></dialog>`;

const SCRIPT = `
const viewer = document.getElementById("viewer");
const is = (name) => viewer.querySelector("[data-is=" + name + "]");
const press = (name) => viewer.querySelector("[data-do=" + name + "]");
let all = [], shots = [], at = 0, both = false;
// The two windows of one moment share its number, and the page can be showing one of them alone.
const moment = () => all.filter((s) => s.dataset.n === shots[at].dataset.n);
const together = () => (both ? moment() : [shots[at]]);
const next = (by) => {
  const now = together();
  for (let i = at + by; i >= 0 && i < shots.length; i += by) if (!now.includes(shots[i])) return i;
  return -1;
};
function draw() {
  const now = together(), step = shots[at].closest("[data-step]");
  is("case").textContent = shots[at].closest("[data-case]").dataset.case;
  is("step").textContent = "Step " + step.dataset.step;
  is("result").textContent = step.dataset.result;
  is("result").className = step.dataset.tone;
  is("label").textContent = "Window " + now.map((s) => s.dataset.window).join(" and ") + ": " + shots[at].dataset.label;
  is("place").textContent = at + 1 + " of " + shots.length;
  press("back").disabled = next(-1) < 0;
  press("on").disabled = next(1) < 0;
  press("both").setAttribute("aria-pressed", both);
  press("both").disabled = moment().length < 2;
  const pics = viewer.querySelector(".pics");
  pics.classList.toggle("two", now.length > 1);
  pics.replaceChildren(...now.map((s) => Object.assign(new Image(), { src: s.getAttribute("href"), alt: s.querySelector("img").alt })));
  if (next(1) >= 0) new Image().src = shots[next(1)].getAttribute("href");
}
const act = {
  back: () => next(-1) >= 0 && (at = next(-1), draw()),
  on: () => next(1) >= 0 && (at = next(1), draw()),
  both: () => (both = !both, draw()),
  close: () => viewer.close(),
};
viewer.addEventListener("keydown", (e) => {
  const what = { ArrowLeft: "back", ArrowRight: "on", b: "both", B: "both" }[e.key];
  if (!what || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  act[what]();
});
// Back on the page, reading goes on from the capture that was open.
viewer.addEventListener("close", () => { shots[at].scrollIntoView({ block: "center" }); shots[at].focus({ preventScroll: true }); });
document.addEventListener("click", (e) => {
  const button = e.target.closest("button"), shot = e.target.closest("a.shot");
  if (button?.dataset.do) act[button.dataset.do]();
  if (viewer.contains(e.target) && !e.target.closest("img, p, .do")) viewer.close();
  if (button?.dataset.fold) for (const c of document.querySelectorAll("details.uc")) c.open = button.dataset.fold === "open";
  if (button?.dataset.only !== undefined) {
    document.querySelector(".latest").dataset.only = button.dataset.only;
    for (const b of button.parentElement.children) b.setAttribute("aria-pressed", b === button);
  }
  if (button?.dataset.show) button.textContent = (button.closest("[data-step]").classList.toggle("both") ? "Hide " : "Show ") + button.dataset.show;
  if (button?.dataset.at) {
    const run = button.closest("[data-case]");
    for (const v of run.querySelectorAll("video")) { v.currentTime = Math.max(0, (button.dataset.at - v.dataset.from) / 1000); v.play().catch(() => {}); }
    run.querySelector(".videos").scrollIntoView({ block: "start" });
  }
  if (shot && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); all = [...shot.closest("[data-case]").querySelectorAll("a.shot")]; shots = all.filter((s) => s.offsetParent); at = shots.indexOf(shot); viewer.showModal(); draw(); }
});
// The pictures of a run with \`data-captures\` come in that one file, which calls \`captures\`: asked for once its steps show, as its videos are.
const asked = new Map();
window.captures = (run, files) => {
  for (const shot of asked.get(run).querySelectorAll("a[data-file]")) {
    const bytes = Uint8Array.from(atob(files[shot.dataset.file]), (c) => c.charCodeAt(0));
    shot.href = shot.querySelector("img").src = URL.createObjectURL(new Blob([bytes], { type: "image/webp" }));
  }
};
function ask() {
  for (const steps of document.querySelectorAll("details[data-captures][open]")) {
    const run = steps.dataset.captures;
    if (asked.has(run) || steps.parentElement.closest("details:not([open])")) continue;
    asked.set(run, steps);
    for (const v of steps.querySelectorAll("video")) v.preload = "metadata";
    const failed = Object.assign(document.createElement("p"), { className: "bad", textContent: "The captures did not load. Reload the page to try again." });
    document.head.append(Object.assign(document.createElement("script"), { src: run, onerror: () => steps.children[0].after(failed) }));
  }
}
document.addEventListener("toggle", ask, true);
ask();
// A link to a step opens what it is folded in.
function unfold() {
  const to = location.hash && document.getElementById(location.hash.slice(1));
  if (!to) return;
  for (let d = to.closest("details"); d; d = d.parentElement.closest("details")) d.open = true;
  to.scrollIntoView();
}
addEventListener("hashchange", unfold);
unfold();
`;

/** `title` and `body` as HTML already. `viewer`: the body has captures to walk through, or folded parts to link to.
 * `about`: what a host's search finds the page by. */
export const page = (title: string, body: string, { viewer = false, about = "" } = {}) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>${about ? `<meta name="claude:search" content="${escape(about)}">` : ""}<style>${CSS}</style></head>
<body><main>
${body}
</main>${viewer ? `${VIEWER}<script>{${SCRIPT}}</script>` : ""}</body></html>
`;
