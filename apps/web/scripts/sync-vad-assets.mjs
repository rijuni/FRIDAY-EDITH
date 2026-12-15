import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WEB_ROOT = path.resolve(__dirname, '..');
const PUBLIC_VAD_DIR = path.join(WEB_ROOT, 'public', 'vad');

function syncVadAssets() {
  const vadEntry = require.resolve('@ricky0123/vad-web');
  const ortWasmEntry = require.resolve('onnxruntime-web/wasm');
  const vadDistDir = path.dirname(vadEntry);
  const ortDistDir = path.dirname(ortWasmEntry);

  fs.mkdirSync(PUBLIC_VAD_DIR, { recursive: true });

  const filesToCopy = [
    { src: path.join(vadDistDir, 'silero_vad_v5.onnx'), dest: path.join(PUBLIC_VAD_DIR, 'silero_vad_v5.onnx') }
  ];

  for (const name of fs.readdirSync(ortDistDir)) {
    if (/^ort-wasm-simd-threaded.*\.(wasm|mjs)$/.test(name)) {
      filesToCopy.push({
        src: path.join(ortDistDir, name),
        dest: path.join(PUBLIC_VAD_DIR, name)
      });
    }
  }

  for (const { src, dest } of filesToCopy) {
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required VAD asset: ${src}`);
    }
    fs.copyFileSync(src, dest);
  }

  console.log(`Synced ${filesToCopy.length} Silero VAD & ORT WASM assets into ${PUBLIC_VAD_DIR}`);
}

syncVadAssets();
