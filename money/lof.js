const { exec } = require('child_process');
const util = require('util');
const execPromise = util.promisify(exec);
const fs = require('fs');

async function opencli(cmd) {
  const fullCmd = `opencli ${cmd}`;
  console.log(`▶️ 执行: ${fullCmd}`);
  const { stdout, stderr } = await execPromise(fullCmd);
  if (stderr) console.warn('⚠️ stderr:', stderr);
  return stdout.trim();
}

// 解析 opencli browser state 的文本格式
function parseState(stateText) {
  const lines = stateText.split('\n');
  const result = {
    meta: {},
    tree: []
  };

  let currentIndent = 0;
  let stack = [{ children: result.tree }];

  for (const line of lines) {
    // 解析元数据行
    if (line.startsWith('State:') || line.startsWith('url:') || line.startsWith('title:') || 
        line.startsWith('viewport:') || line.startsWith('page_scroll:') || line.startsWith('---')) {
      const [key, val] = line.split(': ');
      if (val) result.meta[key.replace(':', '')] = val;
      continue;
    }

    // 解析 DOM 树行
    const match = line.match(/^(\s*)(?:\[(\d+)\])?<(\w+)(?:\s+([^>]*))?>(?:\s*([^<]*))?/);
    if (!match) continue;

    const [, indentStr, index, tag, attrs, text] = match;
    const indent = indentStr.length / 2;  // 每级缩进2空格

    const node = {
      tag,
      index: index ? parseInt(index) : undefined,
      attrs: {},
      text: text ? text.trim() : undefined,
      children: []
    };

    // 解析属性
    if (attrs) {
      const attrMatches = attrs.matchAll(/(\w+)=([^\s]*)/g);
      for (const [, k, v] of attrMatches) {
        node.attrs[k] = v.replace(/^["']|["']$/g, '');
      }
    }

    // 找到父节点
    while (stack.length > indent + 1) {
      stack.pop();
    }

    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }

  return result;
}

// 在解析树中查找元素
function findElements(tree, predicate) {
  const results = [];
  for (const node of tree) {
    if (predicate(node)) results.push(node);
    if (node.children) {
      results.push(...findElements(node.children, predicate));
    }
  }
  return results;
}

// 提取 skill 数据
function extractData(tree) {
  // 找所有 a.group 元素
  const links = findElements(tree, node => 
    node.tag === 'tr' &&  ( node.attrs?.class?.includes('odd') || node.attrs?.class?.includes('even'))
  );
//   const links = findElements(tree, node => 
//     node.tag == 'tr'
//   );
  console.log('links',links)

function getTextContent(node) {
  if (!node) return '';
  if (node.type === 'text') return node.content || '';
  if (node.children) {
    return node.children.map(getTextContent).join('');
  }
  return '';
}

const results = [];

for (const row of links) {
  const cells = findElements(row, node => node.tag === 'td');
  
  // 提取关键字段
  const fundCode = getTextContent(cells[0]).trim();           // 163001
  const fundName = getTextContent(cells[1]).trim();           // 长信医疗LOF
  const currentPriceText = getTextContent(cells[2]).trim();  // 1.377
  const netValueText = getTextContent(cells[8]).trim();       // 1.3510
  const applyStatus = getTextContent(cells[15]).trim();       // 开放申购
  const discountRateText = getTextContent(cells[11]).trim(); // 1.92%（已有折价率，可对比）
  
  // 解析数值
  const currentPrice = parseFloat(currentPriceText);
  const netValue = parseFloat(netValueText);
  
  // 计算溢价率 = (现价 - 净值) / 净值 * 100%
  let premiumRate = null;
  if (!isNaN(currentPrice) && !isNaN(netValue) && netValue !== 0) {
    premiumRate = ((currentPrice - netValue) / netValue * 100).toFixed(2);
  }
  
  const item = {
    基金代码: fundCode,
    基金名称: fundName,
    申购状态: applyStatus,
    现价: currentPrice,
    净值: netValue,
    溢价率: premiumRate !== null ? `${premiumRate}%` : 'N/A',
    页面折价率: discountRateText // 对比用
  };
  
  results.push(item);
  console.log(item);
}

  return results;
}

async function getLofData() {
  const session = 'skills-session';

  // 1. 打开页面
  await opencli(`browser ${session} open https://www.jisilu.cn/data/lof/#stock`);
  await delay(3000);

  let res = await opencli(`browser skills eval "[...document.querySelectorAll('[id*="flex_stock"]')]"`);
  await delay(2000);
  console.log('📄 res:', res);

  // // 2. 滚动到底部（触发懒加载）
  // await opencli(`browser ${session} scroll bottom`);
  // await delay(2000);

  // 3. 获取 state
  const state = await opencli(`browser ${session} state`);
  console.log('📄 state', state.slice(0,500));

  // 4. 解析 state
  const parsed = parseState(state);
  console.log('📄 页面标题:', parsed.meta.title);
  console.log('📄 视口:', parsed.meta.viewport);

  // 5. 提取 skills
  const lofs = extractData(parsed.tree);
  console.log(`✅ 提取到 ${lofs.length} 个 lof`);

  // 保存
  fs.writeFileSync('./lof.json', JSON.stringify(lofs, null, 2));
  console.log('💾 已保存到 skills.json');

  // 6. 关闭
  await opencli(`browser ${session} close`);

  return lofs;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

getLofData().catch(console.error);