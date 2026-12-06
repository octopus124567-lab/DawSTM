/* Prochain Arrêt website: language switch and download links. */

// Paste the Google Play address here once the app is published, e.g.
// "https://play.google.com/store/apps/details?id=io.github.octopus124567_lab.dawstm"
// Until then the Android button leads to the install-from-Chrome instructions.
const PLAY_URL = "";
const APP_URL = "https://octopus124567-lab.github.io/DawSTM/DawSTM-site/";

const html = document.documentElement;
function setLang(l) {
  html.classList.remove("lang-fr", "lang-en");
  html.classList.add("lang-" + l);
  html.lang = l;
  const t = html.dataset["title" + (l === "fr" ? "Fr" : "En")];
  if (t) document.title = t;
  try { localStorage.setItem("paLang", l); } catch (e) {}
}
setLang(html.lang === "en" ? "en" : "fr");
document.querySelectorAll(".lang-btn").forEach((b) =>
  b.addEventListener("click", () => setLang(html.lang === "fr" ? "en" : "fr")));

if (PLAY_URL) {
  html.classList.add("play-live");
  document.querySelectorAll("[data-play]").forEach((a) => { a.href = PLAY_URL; a.rel = "noopener"; });
}
document.querySelectorAll("[data-app]").forEach((a) => (a.href = APP_URL));

// copy the app address (iPhone instructions)
document.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(APP_URL);
    b.classList.add("done");
    setTimeout(() => b.classList.remove("done"), 1800);
  } catch (e) {}
}));
document.querySelectorAll("[data-year]").forEach((e) => (e.textContent = new Date().getFullYear()));
