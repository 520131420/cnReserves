const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

const app = express();
const PORT = 6001;

// ===================== 初始化文件/目录 =====================
function ensureDataDirExists() {
  const dataDir = path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
    console.log(`已创建数据目录：${dataDir}`);
  }
}

// 初始化多年份数据结构（关键修改：保留历史数据）
function ensureDataFileExists() {
  const dataPath = path.join(__dirname, 'data', 'reserve-data.json');
  if (!fs.existsSync(dataPath)) {
    // 多年份结构：key为年份，value为该年数据
    const defaultData = {
      lastUpdateTime: new Date().toISOString().split('T')[0],
      yearData: {} // 格式：{2024: {...}, 2025: {...}}
    };
    fs.writeFileSync(dataPath, JSON.stringify(defaultData, null, 2), 'utf8');
    console.log(`已创建多年份默认数据文件：${dataPath}`);
  }
}

ensureDataDirExists();
ensureDataFileExists();

// ===================== 中间件配置 =====================
app.use(cors({
  origin: true,
  credentials: true
}));
app.use(express.static('public'));
app.use(express.json());

// ===================== 核心工具函数 =====================
function getEnName(cnName) {
  const map = {
    '外汇储备': 'Foreign currency reserves',
    '基金组织储备头寸': 'IMF reserve position',
    '特别提款权': 'SDRs',
    '黄金': 'Gold',
    '其他储备资产': 'Other reserve assets',
    '合计': 'Total'
  };
  return map[cnName] || cnName;
}

// ===================== 数据读写函数（关键修改：多年份） =====================
// 1. 读取所有年份数据
function getReserveData() {
  const dataPath = path.join(__dirname, 'data', 'reserve-data.json');
  try {
    if (!fs.existsSync(dataPath)) {
      ensureDataFileExists();
    }
    const rawData = fs.readFileSync(dataPath, 'utf8');
    const parsedData = JSON.parse(rawData);

    // 兜底：确保结构正确
    return {
      lastUpdateTime: parsedData.lastUpdateTime || new Date().toISOString().split('T')[0],
      yearData: parsedData.yearData || {}
    };
  } catch (err) {
    console.error('读取/解析数据失败，使用默认结构：', err);
    return {
      lastUpdateTime: new Date().toISOString().split('T')[0],
      yearData: {}
    };
  }
}

// 2. 保存数据（合并新年份数据，保留历史）
function saveReserveData(newYear, newData) {
  try {
    ensureDataDirExists();
    const dataPath = path.join(__dirname, 'data', 'reserve-data.json');

    // 先读取现有数据
    const allData = getReserveData();
    // 合并新年份数据（覆盖同一年份，保留其他年份）
    allData.yearData[newYear] = {
      updateTime: new Date().toISOString().split('T')[0],
      exchangeRate: newData.exchangeRate,
      data: newData.data
    };
    allData.lastUpdateTime = new Date().toISOString().split('T')[0];

    // 写入合并后的数据
    fs.writeFileSync(dataPath, JSON.stringify(allData, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('保存数据失败：', err);
    return false;
  }
}

// ===================== 核心解析&抓取函数 =====================
// 解析HTML（支持动态识别年份）
function parseReserveHtml(html) {
  // 清理HTML
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  html = html.replace(/<xml[\s\S]*?<\/xml>/g, '');
  html = html.replace(/<style[\s\S]*?<\/style>/g, '');

  const tableMatch = html.match(/<table[\s\S]*?<\/table>/);
  if (!tableMatch) {
    throw new Error('未找到表格标签<table>');
  }
  html = tableMatch[0];

  const $ = cheerio.load(html);
  const result = {
    exchangeRate: {},
    data: []
  };

  // ========== 关键：动态识别年份（不再固定2025） ==========
  let baseYear = 2025;
  // 从月份文本中提取年份（比如2024.01 → 2024）
  $('table td').each((i, td) => {
    const tdText = $(td).text().trim();
    const yearMatch = tdText.match(/(\d{4})\.(\d{1,2})/);
    if (yearMatch) {
      baseYear = parseInt(yearMatch[1]);
      return false; // 找到第一个年份后停止遍历
    }
  });
  console.log(`识别到数据年份：${baseYear}`);

  // ========== 提取月份 ==========
  const monthList = [];
  $('table td').each((i, td) => {
    const tdText = $(td).text().trim();
    const match = tdText.match(/\d{4}\.(\d{1,2})/);
    if (match) {
      const month = parseInt(match[1]);
      if (!monthList.includes(month)) monthList.push(month);
    }
  });
  monthList.sort((a, b) => a - b);
  if (monthList.length === 0) throw new Error(`未提取到${baseYear}年的任何月份`);
  console.log(`提取到${baseYear}年月份：`, monthList);

  // ========== 提取汇率 ==========
  const noteText = $('table').text();
  const rateReg = new RegExp(`${baseYear}年(\\d{1,2})月USD/SDR=(\\d+\\.\\d+)`, 'g');
  let rateMatch;
  while ((rateMatch = rateReg.exec(noteText)) !== null) {
    const month = parseInt(rateMatch[1]);
    const rate = parseFloat(rateMatch[2]);
    const dateKey = `${baseYear}-${String(month).padStart(2, '0')}`;
    result.exchangeRate[month] = rate;
    result.exchangeRate[dateKey] = rate;
  }
  console.log(`${baseYear}年汇率：`, result.exchangeRate);

  // ========== 定位资产项目 ==========
  const itemNames = ['外汇储备', '基金组织储备头寸', '特别提款权', '黄金', '其他储备资产', '合计'];
  const itemRowMap = {};
  $('table tr').each((rowIdx, row) => {
    const rowText = $(row).text().trim();
    itemNames.forEach(name => {
      if (rowText.includes(name) && !itemRowMap[name]) {
        itemRowMap[name] = rowIdx;
      }
    });
  });
  if (Object.keys(itemRowMap).length < 6) {
    throw new Error(`仅匹配到${Object.keys(itemRowMap).length}个资产项目，预期6个`);
  }

  // ========== 提取黄金盎司数 ==========
  const goldOunceMap = {};
  $('table tr').each((rowIdx, row) => {
    const rowText = $(row).text().trim();
    if (rowText.includes('万盎司')) {
      const tds = $(row).find('td');
      monthList.forEach((month, mIdx) => {
        goldOunceMap[month] = tds.eq(1 + mIdx * 2).text().trim();
      });
    }
  });

  // ========== 解析每月数据 ==========
  monthList.forEach(month => {
    const monthData = { year: baseYear, month: month, items: [] };

    itemNames.forEach(name => {
      const rowIdx = itemRowMap[name];
      const tds = $('table tr').eq(rowIdx).find('td');
      const mIdx = monthList.indexOf(month);
      const colIdx = 1 + mIdx * 2;

      let usdText = tds.eq(colIdx).text().trim().replace(/\s+|万盎司/g, '');
      let sdrText = tds.eq(colIdx + 1).text().trim().replace(/\s+|万盎司/g, '');
      usdText = usdText.endsWith('.') ? usdText + '00' : usdText;
      sdrText = sdrText.endsWith('.') ? sdrText + '00' : sdrText;

      monthData.items.push({
        name: name,
        enName: getEnName(name),
        usd: parseFloat(usdText) || 0,
        sdr: parseFloat(sdrText) || 0,
        goldOunce: name === '黄金' ? goldOunceMap[month] : ''
      });
    });

    result.data.push(monthData);
  });

  if (result.data.length === 0) throw new Error(`${baseYear}年解析出的月度数据为空`);
  console.log(`${baseYear}年解析结果行数：`, result.data.length);
  return { year: baseYear, ...result };
}

// 抓取数据（支持本地/网络）
async function fetchLatestData(year = 2025) {
  // 本地文件命名规则：2024_reserve.html、2025_reserve.html
  const localHtmlPath = path.join(__dirname, `${year}_reserve.html`);
  if (fs.existsSync(localHtmlPath)) {
    try {
      const html = fs.readFileSync(localHtmlPath, 'utf8');
      console.log(`使用${year}年本地HTML文件，长度：`, html.length);
      return html;
    } catch (err) {
      console.warn(`读取${year}年本地HTML失败，尝试网络抓取：`, err);
    }
  }

  // 网络抓取（可根据年份修改URL）
  const urlMap = {
    2023: 'https://www.safe.gov.cn/safe/2022/0207/20625.html',
    2024: 'https://www.safe.gov.cn/safe/2022/0207/23934.html',
    2025: 'https://www.safe.gov.cn/safe/2025/0206/27115.html',
    2026: 'https://www.safe.gov.cn/safe/2026/0206/27116.html'
  };

  // 兜底：如果年份不在映射中，提示用户
  if (!urlMap[year]) {
    throw new Error(`${year}年暂未配置数据URL，请联系管理员添加`);
  }

  const url = urlMap[year];

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'Accept-Encoding': 'identity',
    'Referer': 'https://www.safe.gov.cn/',
    'Cache-Control': 'no-cache',
    'Pragma': 'no-cache'
  };

  try {
    const response = await axios.get(url, {
      headers,
      responseType: 'text',
      decompress: false,
      timeout: 30000,
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    });

    const html = response.data;
    if (html.length < 2000) {
      throw new Error(`抓取的${year}年HTML过短（长度${html.length}）`);
    }
    console.log(`${year}年网络抓取HTML长度：`, html.length);
    return html;
  } catch (err) {
    throw new Error(`${year}年抓取失败：${err.message}（可将HTML保存为${localHtmlPath}）`);
  }
}

// ===================== 接口定义（返回所有年份数据） =====================
// 1. 获取所有年份数据（用于绘制完整走势）
app.get('/api/reserve-data', (req, res) => {
  const allData = getReserveData();
  // 格式化数据：将yearData展开为数组，方便前端处理
  const formattedData = {
    lastUpdateTime: allData.lastUpdateTime,
    allYears: Object.keys(allData.yearData).map(year => ({
      year: parseInt(year),
      ...allData.yearData[year]
    }))
  };
  res.json({
    code: 200,
    message: 'success',
    data: formattedData
  });
});

// ===================== 新增：获取支持的年份列表 =====================
app.get('/api/supported-years', (req, res) => {
  // 1. 新增2023年到支持列表里
  const supportedYears = [2023, 2024, 2025, 2026]; // 加了2023
  
  // 2. 读取本地已存储的年份（不变）
  const allData = getReserveData();
  const storedYears = Object.keys(allData.yearData).map(Number);

  // 3. 返回数据（不变）
  res.json({
    code: 200,
    message: 'success',
    data: {
      supportedYears: supportedYears.sort((a, b) => a - b),
      storedYears: storedYears.sort((a, b) => a - b)
    }
  });
});

// 2. 按年份筛选数据（保留原有功能）
app.get('/api/reserve-data/year/:year', (req, res) => {
  const targetYear = parseInt(req.params.year);
  const allData = getReserveData();
  const yearData = allData.yearData[targetYear] || { exchangeRate: {}, data: [] };

  res.json({
    code: 200,
    message: 'success',
    data: {
      lastUpdateTime: allData.lastUpdateTime,
      year: targetYear,
      ...yearData
    }
  });
});

// 3. 更新指定年份数据（支持多年份更新）
app.post('/api/update-data', async (req, res) => {
  // 关键：从请求body里获取前端传的年份（不是默认2025）
  const targetYear = parseInt(req.body.year) || 2025;

  try {
    const html = await fetchLatestData(targetYear);
    const parsedData = parseReserveHtml(html);

    const saveResult = saveReserveData(parsedData.year, parsedData);
    if (!saveResult) {
      throw new Error('保存数据到本地失败');
    }

    res.json({
      code: 200,
      message: `更新成功！已获取${parsedData.year}年1-${parsedData.data.length}月数据（保留历史年份）`,
      data: parsedData
    });
  } catch (err) {
    res.json({
      code: 500,
      message: err.message,
      data: null
    });
  }
});

// ===================== 启动服务 =====================
app.listen(PORT, () => {
  console.log(`服务器运行在：http://localhost:${PORT}`);
  console.log(`可视化页面地址：http://localhost:${PORT}/index.html`);
});
