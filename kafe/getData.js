import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { delay, saveJson, positive } from '../utils/scrape.js';
import utils from '../utils/utils.js';

const { opencli } = utils;
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = 'https://9kafe.com';
const SEARCH_URL = `${BASE_URL}/search`;

const { values } = parseArgs({
    options: {
        keyword: { type: 'string', short: 'k' },
        url: { type: 'string', short: 'u' },
        output: { type: 'string', short: 'o' },
        maxPages: { type: 'string', short: 'p' },
        download: { type: 'boolean' },
        listOnly: { type: 'boolean' },
    },
    allowPositionals: false,
});

const keyword = values.keyword;
const startUrl = values.url || (keyword ? `${SEARCH_URL}?q=${encodeURIComponent(keyword)}` : BASE_URL);
const outputFile = values.output || path.join(scriptDir, 'results.json');
const maxPages = positive(values.maxPages || '5', 'maxPages', 100);
const doDownload = values.download === true;
const listOnly = values.listOnly === true;

if (!keyword && !startUrl) {
    console.error('用法: node getData.js --keyword <书名> [--output <文件>] [--max-pages <数>] [--download] [--list-only]');
    console.error('   或: node getData.js --url <搜索/列表页URL> [--output <文件>] [--max-pages <数>] [--download] [--list-only]');
    console.error('');
    console.error('参数:');
    console.error('  --keyword, -k    搜索关键词（书名）');
    console.error('  --url, -u        直接指定起始列表页 URL');
    console.error('  --output, -o     输出 JSON 文件路径 (默认: ./results.json)');
    console.error('  --max-pages, -p  最大翻页数 (默认: 5)');
    console.error('  --download       尝试下载找到的 EPUB 文件');
    console.error('  --list-only      仅列出搜索结果，不获取详情');
    process.exit(1);
}

const session = 'kafe-search';

async function waitForReady(maxMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
        try {
            const raw = await opencli(`browser ${session} eval "({ready: document.readyState, len: document.body.innerHTML.length})"`, { silent: true });
            const s = JSON.parse(raw.slice(raw.indexOf('{')));
            if (s.ready === 'complete' && s.len > 1000) return s;
        } catch {}
        await delay(500);
    }
    return null;
}

async function extractSearchResults() {
    const expression = `
        (() => {
            const results = [];
            const items = document.querySelectorAll('.book-item, .search-result-item, .book-list li, article.book, .novel-item, .book-card, li[class*="book"], div[class*="book-item"]');
            items.forEach(el => {
                const titleEl = el.querySelector('.book-title, .title, h3, h4, .name, .book-name, a[href*="/book/"], a[href*="/novel/"]');
                const authorEl = el.querySelector('.book-author, .author, .writer, .author-name');
                const coverEl = el.querySelector('img');
                const linkEl = el.querySelector('a[href]');
                const descEl = el.querySelector('.book-desc, .description, .summary, .intro, p');

                const title = titleEl ? titleEl.textContent.trim() : '';
                if (!title || title.length < 2) return;

                results.push({
                    title,
                    author: authorEl ? authorEl.textContent.trim() : '未知作者',
                    cover: coverEl ? (coverEl.src || coverEl.dataset.src || '') : '',
                    detailUrl: linkEl ? linkEl.href : '',
                    description: descEl ? descEl.textContent.trim() : ''
                });
            });
            return results;
        })()
    `;
    const raw = await opencli(`browser ${session} eval "${expression.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`, { silent: true });
    try {
        const parsed = JSON.parse(raw.slice(raw.indexOf('[')));
        return parsed;
    } catch (e) {
        console.error('解析搜索结果失败:', e.message);
        return [];
    }
}

async function extractBookDetails(detailUrl) {
    await opencli(`browser ${session} open "${detailUrl}"`);
    await waitForReady();
    await delay(2000);

    const expression = `
        (() => {
            const title = document.querySelector('.book-title, .book-name, h1.title, .novel-title, meta[property="og:title"]')?.textContent?.trim()
                       || document.querySelector('meta[property="og:title"]')?.content
                       || document.title.trim();
            const author = document.querySelector('.book-author, .author-name, .writer, .author')?.textContent?.trim() || '未知作者';
            const cover = document.querySelector('.book-cover img, .cover img, .novel-cover img, meta[property="og:image"]')?.src
                       || document.querySelector('meta[property="og:image"]')?.content
                       || '';
            const description = document.querySelector('.book-intro, .book-desc, .description, .summary, .intro')?.textContent?.trim() || '';

            let epubUrl = '';
            const selectors = [
                'a[href$=".epub"]',
                'a[href*=".epub"]',
                'a.download-epub',
                'a[download$=".epub"]',
                '.download-btn[href*="epub"]',
                'a.btn-download[href*="epub"]',
                '#epub-download a',
                '.epub-download a',
                '.download-list a[href*="epub"]',
                '.format-list a[href*="epub"]'
            ];
            for (const sel of selectors) {
                const el = document.querySelector(sel);
                if (el && el.href) { epubUrl = el.href; break; }
            }
            if (!epubUrl) {
                const links = document.querySelectorAll('a[href]');
                for (const a of links) {
                    if (a.href.includes('.epub') || a.href.includes('epub') || a.textContent.toLowerCase().includes('epub')) {
                        epubUrl = a.href;
                        break;
                    }
                }
            }

            return { title, author, cover, description, epubUrl, detailUrl: window.location.href };
        })()
    `;
    const raw = await opencli(`browser ${session} eval "${expression.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`, { silent: true });
    try {
        const parsed = JSON.parse(raw.slice(raw.indexOf('{')));
        return parsed;
    } catch (e) {
        console.error('解析详情失败:', e.message);
        return { title: '', author: '未知作者', cover: '', description: '', epubUrl: '', detailUrl };
    }
}

async function downloadEpub(epubUrl, outputDir, filename) {
    try {
        console.log(`📥 开始下载: ${epubUrl}`);
        await opencli(`browser ${session} open "${epubUrl}"`);
        await opencli(`browser ${session} wait download "${path.basename(epubUrl)}"`, { silent: false });
        console.log('✅ 下载完成');
        return true;
    } catch (e) {
        console.error('下载失败:', e.message);
        return false;
    }
}

async function clickNextPage() {
    const nextSelectors = [
        'a.next:not(.disabled)',
        'a.page-next',
        '.pagination a.next',
        '.pager a.next',
        'a[rel="next"]',
        '.next-page a'
    ];
    for (const sel of nextSelectors) {
        try {
            const result = await opencli(`browser ${session} click "${sel}"`, { silent: true });
            const parsed = JSON.parse(result.slice(result.indexOf('{')));
            if (parsed.clicked) return true;
        } catch {}
    }
    return false;
}

async function main() {
    console.log('🚀 启动浏览器会话...');

    try {
        console.log(`🌐 打开: ${startUrl}`);
        await opencli(`browser ${session} open "${startUrl}" --window foreground`);
        await waitForReady();
        await delay(2000);

        const allResults = [];
        let currentPage = 1;

        while (currentPage <= maxPages) {
            console.log(`📄 正在抓取第 ${currentPage} 页...`);
            const results = await extractSearchResults();

            if (results.length === 0) {
                console.log('未找到更多结果，结束翻页');
                break;
            }

            console.log(`找到 ${results.length} 条结果`);

            for (const book of results) {
                if (!book.detailUrl) continue;

                if (!listOnly) {
                    console.log(`📖 获取详情: ${book.title}`);
                    const details = await extractBookDetails(book.detailUrl);
                    Object.assign(book, details);

                    if (doDownload && book.epubUrl) {
                        const downloadDir = path.join(scriptDir, 'downloads');
                        await downloadEpub(book.epubUrl, downloadDir, `${book.title}.epub`);
                    }

                    await delay(1000);
                }

                allResults.push(book);
            }

            const hasNext = await clickNextPage();
            if (!hasNext) {
                console.log('没有下一页，结束翻页');
                break;
            }

            await waitForReady();
            await delay(2000);
            currentPage++;
        }

        await saveJson(outputFile, {
            keyword,
            baseUrl: BASE_URL,
            totalPages: currentPage,
            totalResults: allResults.length,
            results: allResults,
            timestamp: new Date().toISOString()
        });

        console.log(`\n✅ 完成！共抓取 ${allResults.length} 条结果，已保存至: ${outputFile}`);

    } catch (error) {
        console.error('❌ 失败:', error.message);
        if (error.stderr) console.error(error.stderr);
        process.exit(1);
    } finally {
        try { await opencli(`browser ${session} close`); } catch {}
    }
}

main();