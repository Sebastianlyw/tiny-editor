// Zoomable image preview (bitmaps and SVG).
//   wheel            zoom around the cursor
//   left-drag        pan when the image is larger than the view
//   double-click     toggle Fit / 100%
//   + / - / 0 / 1    zoom in, zoom out, fit, 100% (also with Ctrl)

const MIN = 0.05, MAX = 32, STEP = 1.25;

/** Shows `src` in `container`. Returns a dispose() function. */
export function showImage(container, src, onError) {
  const scroller = document.createElement("div");
  scroller.className = "imgscroll";
  const img = document.createElement("img");
  img.draggable = false;
  img.src = src;
  scroller.appendChild(img);

  const bar = document.createElement("div");
  bar.className = "zoombar";
  const button = (label, title, run) => {
    const b = document.createElement("button");
    b.textContent = label;
    b.title = title;
    b.onclick = run;
    bar.appendChild(b);
    return b;
  };
  button("−", "Zoom out (-)", () => zoomBy(1 / STEP));
  const pct = button("", "Actual size (1)", () => setScale(1));
  button("+", "Zoom in (+)", () => zoomBy(STEP));
  const fitBtn = button("Fit", "Fit to window (0)", () => fit());
  const size = document.createElement("span");
  bar.appendChild(size);
  container.append(scroller, bar);

  let scale = 1, fitted = true;
  // SVG previews come as blob: URLs; free them once loaded, failed or closed.
  const release = () => src.startsWith("blob:") && URL.revokeObjectURL(src);
  // SVGs without width/height report 0; object-fit: contain keeps their aspect ratio.
  const natW = () => img.naturalWidth || 512;
  const natH = () => img.naturalHeight || 512;

  function apply() {
    img.style.width = natW() * scale + "px";
    img.style.height = natH() * scale + "px";
    img.style.imageRendering = scale >= 3 ? "pixelated" : "";
    pct.textContent = Math.round(scale * 100) + "%";
    fitBtn.classList.toggle("on", fitted);
    scroller.classList.toggle("pannable",
      scroller.scrollWidth > scroller.clientWidth || scroller.scrollHeight > scroller.clientHeight);
  }

  // Changes the scale, keeping the image point under (cx, cy) in place.
  function setScale(s, cx, cy, keepFit = false) {
    s = Math.min(MAX, Math.max(MIN, s));
    const view = scroller.getBoundingClientRect();
    cx ??= view.left + view.width / 2;
    cy ??= view.top + view.height / 2;
    const before = img.getBoundingClientRect();
    const fx = before.width ? (cx - before.left) / before.width : 0.5;
    const fy = before.height ? (cy - before.top) / before.height : 0.5;
    scale = s;
    fitted = keepFit;
    apply();
    const after = img.getBoundingClientRect();
    scroller.scrollLeft += after.left + fx * after.width - cx;
    scroller.scrollTop += after.top + fy * after.height - cy;
  }
  const zoomBy = (f, cx, cy) => setScale(scale * f, cx, cy);
  // Fit shrinks large images to the view; small images stay at 100%.
  function fit() {
    const pad = 32;
    const s = Math.min(1, (scroller.clientWidth - pad) / natW(), (scroller.clientHeight - pad) / natH());
    setScale(s > 0 ? s : 1, undefined, undefined, true);
  }

  img.onload = () => {
    release();
    size.textContent = img.naturalWidth ? `${img.naturalWidth} × ${img.naturalHeight}` : "";
    fit();
  };
  img.onerror = () => { release(); onError?.(); };

  scroller.addEventListener("wheel", (e) => {
    e.preventDefault();
    zoomBy(Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });

  scroller.addEventListener("dblclick", (e) => {
    if (fitted || scale !== 1) setScale(1, e.clientX, e.clientY);
    else fit();
  });

  scroller.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    scroller.setPointerCapture(e.pointerId);
    let x = e.clientX, y = e.clientY;
    scroller.classList.add("panning");
    const move = (ev) => {
      scroller.scrollLeft -= ev.clientX - x;
      scroller.scrollTop -= ev.clientY - y;
      x = ev.clientX; y = ev.clientY;
    };
    const up = () => {
      scroller.classList.remove("panning");
      scroller.removeEventListener("pointermove", move);
      scroller.removeEventListener("pointerup", up);
      scroller.removeEventListener("pointercancel", up);
    };
    scroller.addEventListener("pointermove", move);
    scroller.addEventListener("pointerup", up);
    scroller.addEventListener("pointercancel", up);
  });

  // Keys only apply when focus is not in a text field (search box, terminal).
  const onKey = (e) => {
    const t = document.activeElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (e.altKey || e.metaKey) return;
    const k = e.key;
    if (k === "+" || k === "=") zoomBy(STEP);
    else if (k === "-" || k === "_") zoomBy(1 / STEP);
    else if (k === "0") fit();
    else if (k === "1" && !e.ctrlKey) setScale(1);
    else return;
    e.preventDefault();
  };
  window.addEventListener("keydown", onKey);

  const ro = new ResizeObserver(() => (fitted ? fit() : apply()));
  ro.observe(scroller);

  return () => {
    release();
    window.removeEventListener("keydown", onKey);
    ro.disconnect();
  };
}
