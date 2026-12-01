// glTF / GLB preview. Loaded with dynamic import() only when a model is opened.
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/examples/jsm/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { convertFileSrc } from "@tauri-apps/api/core";

// Decoders are bundled in public/decoders (see scripts/copy-decoders.mjs).
const draco = new DRACOLoader().setDecoderPath("/decoders/draco/").setDecoderConfig({ type: "wasm" });
let ktx2 = null; // needs a renderer for format detection; created on first use

function normalize(p) {
  const out = [];
  for (const part of p.split(/[\\/]+/)) {
    if (part === "..") out.pop();
    else if (part !== ".") out.push(part);
  }
  return out.join("\\");
}

/**
 * Renders the model at `path` into `container`. Returns a dispose() function.
 * `onError` receives a message if loading fails.
 */
export function showModel(container, path, onError) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;

  ktx2 ??= new KTX2Loader().setTranscoderPath("/decoders/basis/");
  ktx2.detectSupport(renderer);

  // .gltf side files (.bin, textures incl. KTX2) resolve to Windows paths relative to
  // the model's folder; map them to asset-protocol URLs. The KTX2 loader uses the
  // default manager, so the modifier goes there. "/decoders/..." and http/data/blob pass through.
  const manager = THREE.DefaultLoadingManager;
  manager.setURLModifier((url) => {
    if (/^(https?:|data:|blob:|\/)/i.test(url)) return url;
    let p = url;
    try { p = decodeURI(url); } catch {}
    return convertFileSrc(normalize(p));
  });
  const loader = new GLTFLoader(manager)
    .setDRACOLoader(draco)
    .setKTX2Loader(ktx2)
    .setMeshoptDecoder(MeshoptDecoder);

  let disposed = false, raf = 0, mixer = null;
  const clock = new THREE.Clock();

  const resize = () => {
    const w = container.clientWidth, h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  // Render on demand: a static model draws only while the camera moves (including
  // the damping that follows a drag). An animated model draws every frame.
  const requestRender = () => {
    if (!raf && !disposed) raf = requestAnimationFrame(frame);
  };
  function frame() {
    raf = 0;
    mixer?.update(clock.getDelta());
    const moving = controls.update(); // true while damping is still moving the camera
    renderer.render(scene, camera);
    if (mixer || moving) requestRender();
  }
  controls.addEventListener("change", requestRender);

  const ro = new ResizeObserver(() => { resize(); requestRender(); });
  ro.observe(container);
  resize();

  const resourceDir = path.replace(/[\\/][^\\/]*$/, "") + "\\";
  const abort = new AbortController();
  fetch(convertFileSrc(path), { signal: abort.signal })
    .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.arrayBuffer(); })
    .then((buf) => loader.parseAsync(buf, resourceDir))
    .then((gltf) => {
      if (disposed) return disposeTree(gltf.scene);
      const model = gltf.scene;
      scene.add(model);
      // Frame the model.
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3()).length() || 1;
      const center = box.getCenter(new THREE.Vector3());
      controls.target.copy(center);
      camera.near = size / 1000;
      camera.far = size * 100;
      camera.position.copy(center).add(new THREE.Vector3(0.5, 0.35, 0.8).normalize().multiplyScalar(size * 1.1));
      camera.updateProjectionMatrix();
      controls.update();
      if (gltf.animations.length) {
        mixer = new THREE.AnimationMixer(model);
        mixer.clipAction(gltf.animations[0]).play();
        clock.getDelta(); // don't jump by the loading time
      }
      requestRender();
    })
    .catch((e) => !disposed && onError?.(String(e?.message ?? e)));
  requestRender();

  return function dispose() {
    disposed = true;
    abort.abort();
    cancelAnimationFrame(raf);
    ro.disconnect();
    controls.dispose();
    disposeTree(scene);
    envTex.dispose();
    pmrem.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
    renderer.domElement.remove();
  };
}

function disposeTree(root) {
  root.traverse((o) => {
    o.geometry?.dispose();
    for (const m of [].concat(o.material ?? [])) {
      for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
      m.dispose();
    }
  });
}
