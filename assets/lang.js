// Language before the page paints: the visitor's choice (shared with the app), else the browser's.
// French is the default, as Québec's Charter of the French language asks.
(function () {
  var s = null;
  try { s = localStorage.getItem("paLang"); } catch (e) {}
  var l = s === "en" || s === "fr" ? s : (navigator.language || "fr").toLowerCase().indexOf("en") === 0 ? "en" : "fr";
  var h = document.documentElement;
  h.lang = l;
  h.className = h.className.replace(/\blang-(fr|en)\b/g, "") + " lang-" + l;
})();
