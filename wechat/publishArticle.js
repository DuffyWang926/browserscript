import utils from '../utils/utils.js';
const { opencli, delay } = utils;
export async function publishArticle(params) {
    const { title, author, summary, htmlPath, coverPath } = params;
    const args = [`--title "${title}"`];
    if (author) args.push(`--author "${author}"`);
    if (summary) args.push(`--summary "${summary}"`);
    args.push(`--html-path "${htmlPath}"`);
    if (coverPath) args.push(`--cover-image "${coverPath}"`);
    args.push('--trace retain-on-failure', '--window foreground', '--site-session persistent', '--keep-tab true');

    const result = await opencli(`weixin create-draft ${args.join(' ')}`);

    console.log('📄 open 返回:', result);
    await delay(3000);
}
