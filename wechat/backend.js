// backend.js
const http = require('http');
const fs = require('fs');
const path = require('path');

// 解析命令行参数：--file "xxx.html" --port 3010
function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const key = a.slice(2);
            const val = argv[i + 1];
            if (val === undefined || val.startsWith('--')) {
                args[key] = true;
            } else {
                args[key] = val;
                i++;
            }
        }
    }
    return args;
}

const args = parseArgs(process.argv.slice(2));

const filePath = args.file || args.f;
const port = Number(args.port || args.p || 3010);

if (!filePath) {
    console.error('用法: node backend.js --file <html路径> [--port 3010]');
    process.exit(1);
}

const absPath = path.resolve(filePath);

if (!fs.existsSync(absPath)) {
    console.error(`❌ 文件不存在: ${absPath}`);
    process.exit(1);
}

http.createServer((req, res) => {
    fs.readFile(absPath, (err, data) => {
        if (err) {
            res.writeHead(500);
            res.end('Read error: ' + err.message);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
    });
}).listen(port, () => {
    console.log(`📄 文件: ${absPath}`);
    console.log(`🌐 打开 http://localhost:${port}`);
});

// node backend.js --file "E:/myWorkplace/workplace/program/browser/wechat/我整理了GPT-Image 2.5的13种玩法，希望能承包你的假期朋友圈。.html"