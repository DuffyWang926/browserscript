// publish.js
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHtml } from './getHtml.js';
import { publishArticle } from './publishArticle.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const { values } = parseArgs({
    options: {
        title:      { type: 'string' },
        author:     { type: 'string' },
        summary:    { type: 'string' },
        'html-path':  { type: 'string' },
        'page-file':  { type: 'string' },
        'cover-path': { type: 'string' },
    },
    allowPositionals: false,
});

const { title, author, summary } = values;
const htmlPath  = values['html-path'];
const pageFile  = values['page-file'];
const coverPath = values['cover-path'];

if (!title || !htmlPath || !pageFile) {
    console.error('用法: node publish.js --title <标题> --html-path <固定占位参数> --page-file <实际HTML路径> [--author ...] [--summary ...] [--cover-path ...]');
    process.exit(1);
}

function checkServerReady() {
    return new Promise((resolve, reject) => {
        const req = http.get('http://localhost:3010', res => {
            res.resume();
            res.on('end', () => {
                if (res.statusCode === 200) resolve();
                else reject(new Error(`本地 HTML 服务返回 HTTP ${res.statusCode}`));
            });
        });
        req.setTimeout(5000, () => req.destroy(new Error('等待本地 HTML 服务超时')));
        req.on('error', reject);
    });
}

async function publish({ title, author, summary, htmlPath, pageFile, coverPath }) {
    const backendPath = path.join(scriptDir, 'backend.js');
    const backend = spawn(process.execPath, [backendPath, '--file', path.resolve(pageFile), '--port', '3010'], {
        cwd: scriptDir,
        windowsHide: true,
        stdio: 'ignore',
    });
    let backendError;
    backend.on('error', error => { backendError = error; });

    try {
        console.log(`🚀 启动本地 HTML 服务: ${path.resolve(pageFile)}`);
        await delay(4000);
        if (backendError) throw backendError;
        if (backend.exitCode !== null) throw new Error(`backend.js 启动失败，退出码 ${backend.exitCode}`);
        await checkServerReady();
        console.log('✅ 本地 HTML 服务已就绪，开始 getHtml()');

        await getHtml();
        await publishArticle({ title, author, summary, htmlPath, coverPath });
    } finally {
        if (backend.exitCode === null) backend.kill();
    }
}

publish({ title, author, summary, htmlPath, pageFile, coverPath }).catch(err => {
    console.error('❌ 失败:', err);
    process.exit(1);
});

// --html-path 保留为接口固定占位值；--page-file 才是 backend.js 实际提供的排版 HTML。
