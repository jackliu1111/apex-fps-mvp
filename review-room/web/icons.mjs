const paths = {
  sidebar:"M3 4h18v16H3zM15 4v16",
  compact:"M4 5h16M4 10h16M4 15h16M4 20h16",
  more:"M5 12h.01M12 12h.01M19 12h.01",
  chevron:"M6 9l6 6 6-6",
  grip:"M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01",
  groups:"M3 4h7v6H3zM14 4h7v6h-7zM3 14h7v6H3zM14 14h7v6h-7z",
  list:"M8 6h13M8 12h13M8 18h13M3 6h.4M3 12h.4M3 18h.4",
  strip:"M3 4h18v16H3zM3 8h18M3 16h18M8 4v4m8-4v4M8 16v4m8-4v4M12 8v8",
  trash:"M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15M10 10v7m4-7v7",
  external:"M5 19 19 5M6 5h13v13",
  users:"M2 20v-2a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M16 4a3.5 3.5 0 0 1 0 7m2 3q4 1 4 5",
  invite:"M2 20v-2a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4v2M12 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0M19 6v7m-3.5-3.5h7",
  leave:"M10 3H4v18h6m-1-9h13m-5-5 5 5-5 5",
  film:"M4 3h16q2 0 2 2v14q0 2-2 2H4q-2 0-2-2V5q0-2 2-2M7 3v18M17 3v18M2 8h5m-5 8h5m10-8h5m-5 8h5",
  shield:"M12 2Q8 5 3 5v6q0 7 9 11 9-4 9-11V5q-5 0-9-3m-4 10 3 3 5-6",
  keyboard:"M3 5h18q1 0 1 1v12q0 1-1 1H3q-1 0-1-1V6q0-1 1-1M6 9h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M6 12h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M8 15.5h8",
  play:"M6 4v16l14-8z", pause:"M7 4h3v16H7zM14 4h3v16h-3z",
  next:"M5 5l11 7-11 7zM19 5v14",prev:"M19 5 8 12l11 7zM5 5v14",
  stepBack:"M16 5l-7 7 7 7M5 5v14",stepNext:"M8 5l7 7-7 7M19 5v14",
  volume:"M3 9h4l5-4v14l-5-4H3zM16 8q4 4 0 8m3-11q7 7 0 14",
  muted:"M3 9h4l5-4v14l-5-4H3zM16 9l6 6m-6 0 6-6",
  brush:"M9 13 18 3q3-3 4 1 0 1-1 2L11 16M7 13q-3 0-3 4 0 3-2 3 8 2 9-3 0-4-4-4Z",
  laser:"M20 20 11.5 11.5M8.5 7a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0M7 2v1.8M2 7h1.8M3.5 3.5l1.3 1.3M10.5 3.5l-1.3 1.3M3.5 10.5l1.3-1.3",
  undo:"M3 10l5-5m-5 5 5 5m-5-5h11a6 6 0 0 1 6 6v3",
  eraser:"M10 20H6l-4-4L14 3l7 7-10 10M7 11l7 6m-4 3h12",
  cinema:"M2 5h20v14H2z",expand:"M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5",
  shrink:"M4 9h5V4m11 5h-5V4M4 15h5v5m11-5h-5v5",
  plus:"M12 5v14M5 12h14",x:"M6 6l12 12M6 18 18 6",signal:"M4 20v-3m5 3v-7m5 7V9m5 11V4",
  upload:"M12 16V3m-5 5 5-5 5 5M3 15v6h18v-6",copy:"M8 8h13v13H8zM16 5V3H3v13h2",
};
export function icon(parent, name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("class","icon");
  svg.setAttribute("viewBox","0 0 24 24");
  svg.setAttribute("aria-hidden","true");
  const path = document.createElementNS(svg.namespaceURI,"path");
  path.setAttribute("d", paths[name]);
  if (name === "play" || name === "pause") path.setAttribute("fill","currentColor");
  svg.append(path);
  parent.replaceChildren(svg);
}
for (const el of document.querySelectorAll("[data-icon]")) icon(el,el.dataset.icon);
