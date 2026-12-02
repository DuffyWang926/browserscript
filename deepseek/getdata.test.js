import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolveCliContent } from './getdata.js';

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(new URL('./getdata.js', import.meta.url));

async function cliError(args) {
  try {
    await execFileAsync(process.execPath, [scriptPath, ...args], { encoding: 'utf8', windowsHide: true });
  } catch (error) {
    return error.stderr;
  }
  throw new Error('CLI should have failed before opening a browser');
}

test('保留 --content 输入并支持从 UTF-8 文件读取长提示词', async () => {
  const prompt = '长提示词'.repeat(12000);
  const dir = await mkdtemp(join(tmpdir(), 'deepseek-content-'));
  try {
    const file = join(dir, 'prompt.txt');
    await writeFile(file, prompt, 'utf8');
    assert.equal(await resolveCliContent({ content: '短提示词' }), '短提示词');
    assert.equal(await resolveCliContent({ contentFile: file }), prompt);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('拒绝同时提供或都不提供提示词来源', async () => {
  await assert.rejects(resolveCliContent({ content: 'a', contentFile: 'prompt.txt' }), /不能同时使用/);
  await assert.rejects(resolveCliContent({}), /必须提供/);
});

test('CLI 保持 --content 兼容并接受 --content-file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deepseek-cli-'));
  try {
    const file = join(dir, 'prompt.txt');
    await writeFile(file, '来自文件的提示词', 'utf8');
    const missingCli = join(dir, 'missing-opencli.exe');
    const oldArgError = await cliError(['--content', '旧格式提示词', '--opencli', missingCli]);
    const fileArgError = await cliError(['--content-file', file, '--opencli', missingCli]);
    const conflictError = await cliError(['--content', 'a', '--content-file', file, '--opencli', missingCli]);
    assert.match(oldArgError, /找不到 opencli/);
    assert.match(fileArgError, /找不到 opencli/);
    assert.match(conflictError, /不能同时使用/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
