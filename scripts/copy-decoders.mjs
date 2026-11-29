// Copies three.js Draco / Basis(KTX2) decoders into public/ so they ship inside
// the app (works offline, always matches the installed three.js version).
import { cpSync, mkdirSync } from "node:fs";

const libs = "node_modules/three/examples/jsm/libs";
const copy = (from, to, files) => {
  mkdirSync(to, { recursive: true });
  for (const f of files) cpSync(`${from}/${f}`, `${to}/${f}`);
};
copy(`${libs}/draco/gltf`, "public/decoders/draco", ["draco_decoder.wasm", "draco_wasm_wrapper.js"] /* asm.js fallback not needed: WebView2 has wasm */);
copy(`${libs}/basis`, "public/decoders/basis", ["basis_transcoder.js", "basis_transcoder.wasm"]);
