import { execFile } from 'child_process';
import { promisify } from 'util';
import { exec } from 'child_process';
const execPromise = promisify(exec);
const execFilePromise = promisify(execFile);

async function getDataFromOcr(path) {
  const pythonPath = 'E:\\myWorkplace\\workplace\\program\\ddddocr\\.venv\\Scripts\\python.exe';

  const script = `
  from pathlib import Path
  import ddddocr
  import sys

  ocr = ddddocr.DdddOcr(show_ad=False)
  print(ocr.classification(Path(sys.argv[1]).read_bytes()))
  `;

  const { stdout, stderr } = await execFilePromise(
    pythonPath,
    ['-c', script, path],
    {
      shell: false,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  if (stderr ) {
    console.warn('⚠️ stderr:', stderr);
  }

  return stdout.trim();
}

async function opencliFile(args, { silent = false } = {}) {
  if (!silent) console.log('▶️ opencli:', args);

  const executable = process.env.OPENCLI_PATH || 'E:\\nodejs\\opencli.cmd';
  const isJS = /\\.m?js$/i.test(executable);
   const { stdout, stderr } = await execFilePromise(
    isJS ? process.execPath : executable,
    isJS ? [executable, ...args] : args,
    {
      shell: !isJS,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    }
  );

  if (stderr && !silent) {
    console.warn('⚠️ stderr:', stderr);
  }

  return stdout.trim();
}

async function opencli(cmd, { silent = false } = {}) {
  const executable = process.env.OPENCLI_PATH || 'opencli';
  const isJS = /\\.m?js$/i.test(executable);
  const quoted = /[\\s&()]/.test(executable) ? `"${executable.replaceAll('"', '""')}"` : executable;
  const fullCmd = `${isJS ? `"${process.execPath}" ${quoted}` : quoted} ${cmd}`;
  if (!silent) console.log(`▶️ 执行: ${fullCmd}`);

  const { stdout, stderr } = await execPromise(fullCmd);

  if (stderr && !silent) {
    console.warn('⚠️ stderr:', stderr);
  }

  if (stdout && !silent) {
     const out = stdout.trim();
     const preview = out.length > 500 ? out.slice(0, 500) : out
    console.log('📄 stdout:', preview);
  }

  return stdout.trim();
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export default { opencli, delay, opencliFile, getDataFromOcr };
