// Save the page a signed-in browser tab is showing, as one static HTML file.
//
// Run it in the page (the browser tool's JavaScript action), then call
//   window.__keptSavePage("kept-refresh-<site>-<what>.html")
// The file arrives through the browser's own download, in whatever folder
// Chrome last used for that site; find it by creation time.
//
// The copy is static: scripts, frames and remote stylesheet links are
// removed, and the rules of every stylesheet the page could read are inlined,
// so html-to-pdf.sh can render it later with the network unreachable. It
// returns the size written and how many stylesheets could not be read
// (a cross-origin sheet refuses, and the copy then renders without it).
//
// It reads the page; it clicks nothing and submits nothing.
window.__keptSavePage = (name) => {
  let css = "";
  let unreadableSheets = 0;
  for (const sheet of [...document.styleSheets]) {
    try {
      css += [...sheet.cssRules].map((rule) => rule.cssText).join("\n");
    } catch {
      // A cross-origin stylesheet throws on cssRules. Counted, not hidden.
      unreadableSheets++;
    }
  }
  const copy = document.documentElement.cloneNode(true);
  copy.querySelectorAll("script,iframe,noscript,link").forEach((node) => node.remove());
  const style = document.createElement("style");
  style.textContent = css;
  copy.querySelector("head").appendChild(style);
  const html =
    '<!doctype html><meta charset="utf-8"><!-- saved from ' +
    location.origin +
    location.pathname +
    " on " +
    new Date().toISOString() +
    " -->" +
    copy.outerHTML;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  return { bytes: html.length, unreadableSheets };
};
