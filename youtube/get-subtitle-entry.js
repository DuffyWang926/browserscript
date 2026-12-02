import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getSubtitlesDownsub } from './getSubtitlesDownsub.js';
import { subtitleFailure, subtitleOptions, saveSubtitle, runSubtitleCli } from '../utils/subtitles.js';

const SERVICE_DIR = 'E:/myWorkplace/workplace/program/downYt';
const SERVICE_URL = process.env.DOWNYT_URL || 'http://127.0.0.1:8000';
const SERVICE_START_TIMEOUT = 30000;

async function isDownYtReady() {
  try {
    const response = await fetch(`${SERVICE_URL}/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return false;
    const body = await response.json();
    return body.service === 'downYt';
  } catch {
    return false;
  }
}

async function startDownYt() {
  if (await isDownYtReady()) return null;
  const executable = process.env.PYTHON || 'python';
  const child = spawn(executable, ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', new URL(SERVICE_URL).port || '80'], {
    cwd: SERVICE_DIR,
    windowsHide: true,
    stdio: 'ignore',
  });
  let startupError;
  child.once('error', error => { startupError = error; });
  const deadline = Date.now() + SERVICE_START_TIMEOUT;
  while (Date.now() < deadline) {
    if (startupError) throw new Error(`启动 downYt 服务失败：${startupError.message}`);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`downYt 服务启动失败，退出码 ${child.exitCode ?? child.signalCode}`);
    if (await isDownYtReady()) return child;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  child.kill();
  throw new Error('等待 downYt 服务启动超时');
}

async function requestServiceSubtitle(settings, outputPath) {
  const language = settings.language?.toLowerCase().startsWith('english') ? 'en-orig'
    : settings.language?.toLowerCase().startsWith('chinese (simplified)') ? 'zh-Hans'
      : settings.language || 'en';
  const response = await fetch(`${SERVICE_URL}/subtitle`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: settings.url, output_path: outputPath, langs: [language] }),
    signal: AbortSignal.timeout(settings.timeout),
  });
  const result = await response.json();
  if (!response.ok || result.status !== 'success' || !Array.isArray(result.subtitles) || !result.subtitles.length) {
    throw new Error(result.detail?.message || result.message || `downYt 请求失败（HTTP ${response.status}）`);
  }
  const subtitleFile = result.subtitles.find(file => /\.(srt|vtt|ass|lrc)$/i.test(file));
  if (!subtitleFile) throw new Error('downYt 没有返回可用的字幕文件');
  const content = await readFile(subtitleFile, 'utf8');
  if (!content.trim()) throw new Error('downYt 返回的字幕文件为空');
  return content;
}

export async function getSubtitleEntry(url, savePath, title, options = {}) {
  let child;
  let tempDir;
  let settings;
  try {
    settings = subtitleOptions(url, savePath, title, options);
    child = await startDownYt();
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'downyt-subtitle-'));
    const content = await requestServiceSubtitle(settings, tempDir);
    return await saveSubtitle(settings.destination, content);
  } catch (serviceError) {
    if (!settings) return subtitleFailure(serviceError);
    console.error(`downYt 获取字幕失败，改用 DownSub：${serviceError.message}`);
    return await getSubtitlesDownsub(url, savePath, title, options);
  } finally {
    if (child && child.exitCode === null) {
      child.kill();
      await new Promise(resolve => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', resolve);
        setTimeout(resolve, 3000).unref();
      });
    }
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export { getSubtitleEntry as getSubtitles };
await runSubtitleCli(import.meta.url, getSubtitleEntry);
