import { spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function getPythonPath(serviceDir) {
  const isWindows = process.platform === 'win32';
  const venvPythonWin = path.join(serviceDir, '.venv', 'Scripts', 'python.exe');
  const venvPythonPosix = path.join(serviceDir, '.venv', 'bin', 'python');

  if (isWindows && fs.existsSync(venvPythonWin)) return venvPythonWin;
  if (!isWindows && fs.existsSync(venvPythonPosix)) return venvPythonPosix;

  return isWindows ? 'python.exe' : 'python3';
}

function runFridayAi() {
  const serviceDir = path.join(repoRoot, 'services', 'friday-ai');
  const pythonBin = getPythonPath(serviceDir);
  const testScript = path.join(serviceDir, 'app', 'tests', 'test_friday_ai.py');

  console.log(`\n================================================================================`);
  console.log(`  Running F.R.I.D.A.Y. AI Python Test Suite`);
  console.log(`  Interpreter: ${pythonBin}`);
  console.log(`================================================================================`);

  const result = spawnSync(pythonBin, [testScript], {
    cwd: serviceDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      PYTHONPATH: serviceDir,
      FRIDAY_AI_PROVIDER: 'mock',
      OPENAI_API_KEY: '',
      ANTHROPIC_API_KEY: '',
      GEMINI_API_KEY: ''
    }
  });

  if (result.status !== 0) {
    console.error(`❌ F.R.I.D.A.Y. AI test suite failed with exit code ${result.status}`);
    return false;
  }
  return true;
}

const ok = runFridayAi();
if (!ok) {
  process.exit(1);
} else {
  console.log(`\n✅ F.R.I.D.A.Y. AI Python test suite completed successfully.`);
}
