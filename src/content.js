// Content Script: 在微信读书书架页面注入书籍价格标签

'use strict';

// ─── 配置 ────────────────────────────────────────────────────────────────────

const PRICE_CLASS = 'viberead-price';
const DEBOUNCE_MS = 300;

/**
 * 候选卡片选择器，按优先级排列。
 * 页面改版时只需在此处更新。
 */
const CARD_SELECTORS = [
  '.shelfBook',
];

/**
 * bookId 从 href 中提取的正则。
 * 匹配路径片段：/reader/<bookId> 或 /book/<bookId>
 */
const BOOKID_FROM_HREF_RE = /\/(?:reader|book)\/([^/?#]+)/;

// ─── DOM 工具 ─────────────────────────────────────────────────────────────────

/**
 * 返回页面上所有书籍卡片元素。
 * 依次尝试 CARD_SELECTORS，返回第一个非空结果。
 * @returns {Element[]}
 */
function queryBookCards() {
  for (const sel of CARD_SELECTORS) {
    const nodes = Array.from(document.querySelectorAll(sel));
    if (nodes.length > 0) return nodes;
  }
  return [];
}

/**
 * 从单个卡片元素提取 bookId。
 * 优先 data-bookid 属性，回退到卡片内 <a> 的 href。
 * @param {Element} card
 * @returns {string|null}
 */
function extractBookId(card) {
  // 1. data-bookid 属性（最可靠）
  const fromAttr = card.dataset && card.dataset.bookid;
  if (fromAttr) return fromAttr;

  // 2. 卡片自身 href（card 本身是 <a>）
  if (card.href) {
    const m = card.href.match(BOOKID_FROM_HREF_RE);
    if (m) return m[1];
  }

  // 3. 卡片内第一个 <a> 的 href
  const link = card.querySelector('a[href]');
  if (link) {
    const m = link.href.match(BOOKID_FROM_HREF_RE);
    if (m) return m[1];
  }

  return null;
}

/**
 * 扫描页面，返回 { element, bookId }[] 列表。
 * 已注入价格标签的卡片会被跳过。
 * @returns {{ element: Element, bookId: string }[]}
 */
function scanNewCards() {
  const cards = queryBookCards();
  const result = [];
  for (const card of cards) {
    // 跳过已注入
    if (card.querySelector('.' + PRICE_CLASS)) continue;
    const bookId = extractBookId(card);
    if (bookId) {
      result.push({ element: card, bookId: parseId(bookId) });
    }
  }
  return result;
}

// ─── 价格注入 ─────────────────────────────────────────────────────────────────

/**
 * 向卡片元素注入价格标签。
 * 注入前再次检查是否已存在，防并发重复注入。
 * @param {Element} card
 * @param {{ price: number|null }|null} priceData
 */
function injectPriceLabel(card, priceData) {
  if (card.querySelector('.' + PRICE_CLASS)) return;

  const label = document.createElement('div');
  label.className = PRICE_CLASS;
  label.style.cssText = [
    'font-size:12px',
    'color:#888',
    'margin-top:4px',
    'text-align:center',
    'line-height:1.4',
    'pointer-events:none',
  ].join(';');
  if (!priceData) {
    return;
  }

  if (priceData.bookType == 3) {
    label.textContent = '公众号';
  } else if (priceData.paid == 1) {
    label.textContent = '已购买';
    label.style.color = '#07c160';
  } else if (priceData.payingStatus == 0) {
    label.textContent = '导入';
  } else if (priceData.free) {
    label.textContent = '免费';
    label.style.color = '#07c160';
  } else if (priceData.centPrice != null) {
    // centPrice 字段单位为「分」，来自 weread.qq.com/web/pay/info API 原始返回值
    const fen = priceData.centPrice;
    const yuan = fen % 100 === 0 ? String(fen / 100) : (fen / 100).toFixed(2);
    label.textContent = '¥' + yuan;
    label.style.color = '#e64340';
  } else {
    label.textContent = '暂无价格';
  }

  card.appendChild(label);
}

// ─── 通信层 ───────────────────────────────────────────────────────────────────

/**
 * 向 background Service Worker 请求一批 bookId 的价格。
 * @param {string[]} bookIds
 * @returns {Promise<Record<string, { price: number|null }>>}
 */
function fetchPricesFromBackground(bookIds) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(
        { type: 'GET_PRICES', bookIds },
        (response) => {
          if (chrome.runtime.lastError) {
            // SW 未就绪或扩展被禁用，静默降级
            resolve({});
            return;
          }
          if (response && response.success) {
            resolve(response.prices || {});
          } else {
            resolve({});
          }
        }
      );
    } catch (_e) {
      // 扩展上下文失效（页面重载期间）
      resolve({});
    }
  });
}

// ─── 核心流程 ─────────────────────────────────────────────────────────────────

/**
 * 扫描新卡片并注入价格。
 * 一次批量 sendMessage，减少通信开销。
 */
async function scanAndInject() {
  const newCards = scanNewCards();
  if (newCards.length === 0) return;

  const bookIds = newCards.map((c) => c.bookId);
  const prices = await fetchPricesFromBackground(bookIds);

  for (const { element, bookId } of newCards) {
    injectPriceLabel(element, prices[bookId] || null);
  }
}

// ─── MutationObserver（增量更新）────────────────────────────────────────────

let _observer = null;
let _debounceTimer = null;

function startObserver() {
  if (_observer) {
    _observer.disconnect();
  }

  _observer = new MutationObserver(() => {
    clearTimeout(_debounceTimer);
    _debounceTimer = setTimeout(scanAndInject, DEBOUNCE_MS);
  });

  _observer.observe(document.body, {
    childList: true,
    subtree: true,
  });
}

function stopObserver() {
  if (_observer) {
    _observer.disconnect();
    _observer = null;
  }
  clearTimeout(_debounceTimer);
  _debounceTimer = null;
}

// ─── 入口 ─────────────────────────────────────────────────────────────────────

/**
 * 初始化：全量扫描 + 启动增量 observer。
 * 路由变化时可重复调用，旧 observer 会被先清理。
 */
async function init() {
  stopObserver();
  await scanAndInject();
  startObserver();
}

function parseId(infoId) {
  const type = infoId[3];
  // skip: 3 (md5 prefix) + 1 (type) + 3 ("2" + md5 suffix 2 chars) = 7 chars
  const dataSection = infoId.slice(7, infoId.length - 3); // remove trailing 3-char checksum

  const segments = dataSection.split('g');
  const chunks = [];
  for (const seg of segments) {
    const len = parseInt(seg.slice(0, 2), 16);
    chunks.push(seg.slice(2, 2 + len));
  }

  if (type === '3') {
    // numeric bookId: each chunk is parseInt(9-digit-group).toString(16)
    return chunks.map(c => parseInt(c, 16).toString(10)).join('');
  } else if (type === '4') {
    // string bookId: full hex string of charCodes
    const hex = chunks[0];
    let result = '';
    for (let i = 0; i < hex.length; i += 2) {
      result += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    }
    return result;
  }
  throw new Error(`Unknown type flag: ${type}`);
}

// document_idle 下直接执行
init();

// SPA 路由变化重扫
window.addEventListener('popstate', init);
window.addEventListener('hashchange', init);

// ─── 阅读页插图复制/下载（扩展版：右键 / 图片悬浮按钮）────────────────────────

const EXT_IMG_COPY_BTN_ID = 'wrp-ext-img-copy-btn';
const EXT_IMG_DOWNLOAD_BTN_ID = 'wrp-ext-img-download-btn';
const EXT_TOAST_ID = 'wrp-ext-toast';
let _extCopyReady = false;
let _extCopyBusy = false;
let _extDownloadBusy = false;
let _extImgTarget = null;

function extIsReaderPage() {
  return /^\/web\/reader(?:\/|$)/.test(location.pathname);
}

function extGetImageUrl(img) {
  const url = img.currentSrc || img.src || '';
  if (url.startsWith('//')) return location.protocol + url;
  return url;
}

function extIsIllustration(img) {
  if (!img || img.tagName !== 'IMG') return false;
  if (typeof img.closest === 'function' &&
      img.closest('button, .wr_sidebar, .viewer-toolbar, #wrp-ext-img-copy-btn, #wrp-ext-img-download-btn')) {
    return false;
  }
  const url = extGetImageUrl(img);
  if (!url || url.startsWith('data:image/svg')) return false;
  const rect = typeof img.getBoundingClientRect === 'function'
    ? img.getBoundingClientRect()
    : { width: 0, height: 0 };
  return (rect.width >= 80 && rect.height >= 60) || (img.naturalWidth || 0) >= 200;
}

function extFindImage(el) {
  if (!extIsReaderPage() || !el || typeof el.closest !== 'function') return null;
  if (el.closest && el.closest('#wrp-ext-img-copy-btn, #wrp-ext-img-download-btn')) return null;

  if (el.tagName === 'IMG') return extIsIllustration(el) ? el : null;
  if (typeof el.querySelectorAll !== 'function') return null;
  const targetRect = el.getBoundingClientRect();
  for (const img of el.querySelectorAll('img')) {
    if (!extIsIllustration(img)) continue;
    const r = img.getBoundingClientRect();
    if (Math.abs(targetRect.left - r.left) < 24 && Math.abs(targetRect.top - r.top) < 24 &&
        Math.abs(targetRect.right - r.right) < 24 && Math.abs(targetRect.bottom - r.bottom) < 24) {
      return img;
    }
  }
  return null;
}

function extShowToast(text) {
  let toast = document.getElementById(EXT_TOAST_ID);
  if (!toast) {
    toast = document.createElement('div');
    toast.id = EXT_TOAST_ID;
    toast.style.cssText = [
      'position:fixed', 'left:50%', 'bottom:32px', 'transform:translateX(-50%)',
      'z-index:2147483000', 'padding:7px 14px', 'border-radius:4px',
      'background:rgba(0,0,0,.78)', 'color:#fff', 'font-size:13px',
      'opacity:0', 'pointer-events:none', 'transition:opacity .18s',
    ].join(';');
    document.documentElement.appendChild(toast);
  }
  toast.textContent = text;
  toast.style.opacity = '1';
  clearTimeout(toast._extTimer);
  toast._extTimer = setTimeout(() => { toast.style.opacity = '0'; }, 1600);
}

function extRequestBlob(url) {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) {
      fetch(url, { mode: 'cors', credentials: 'omit' }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      }).then(resolve, reject);
      return;
    }

    chrome.runtime.sendMessage({ type: 'FETCH_IMAGE', url }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response || !response.success) {
        reject(new Error((response && response.error) || '图片请求失败'));
        return;
      }
      const { base64, contentType } = response.data;
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      resolve(new Blob([bytes], { type: contentType }));
    });
  });
}

async function extBlobToPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => b ? resolve(b) : reject(new Error('PNG 转换失败')),
        'image/png'
      );
    });
  } finally {
    bitmap.close();
  }
}

async function extCopyImage(img) {
  if (!img || _extCopyBusy) return;
  const url = extGetImageUrl(img);
  if (!url) {
    extShowToast('没有找到图片地址');
    return;
  }
  const ClipboardItemCtor = window.ClipboardItem || (typeof ClipboardItem !== 'undefined' ? ClipboardItem : null);
  if (!ClipboardItemCtor || !navigator.clipboard || !navigator.clipboard.write) {
    extShowToast('当前浏览器不支持复制图片');
    return;
  }

  _extCopyBusy = true;
  extShowToast('正在复制…');
  try {
    const pngPromise = extRequestBlob(url).then((blob) => {
      if (!blob.type.startsWith('image/')) throw new Error('服务器返回的不是图片');
      return extBlobToPng(blob);
    });
    await navigator.clipboard.write([new ClipboardItemCtor({ 'image/png': pngPromise })]);
    extShowToast('已复制插图');
  } catch (err) {
    console.error('[WeReadPrice] 复制插图失败', err);
    extShowToast('复制失败：' + (err.message || err));
  } finally {
    _extCopyBusy = false;
  }
}

function extImageFileName(url, contentType) {
  try {
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    if (name && /\.[a-z0-9]{3,5}$/i.test(name)) return name.replace(/[\\/:*?"<>|]/g, '_');
  } catch (_e) { /* 用默认文件名 */ }
  const ext = contentType === 'image/png' ? 'png' : 'jpg';
  return 'weread-插图-' + Date.now() + '.' + ext;
}

async function extDownloadImage(img) {
  if (!img || _extDownloadBusy) return;
  const url = extGetImageUrl(img);
  if (!url) {
    extShowToast('没有找到图片地址');
    return;
  }

  _extDownloadBusy = true;
  extShowToast('正在下载…');
  try {
    const blob = await extRequestBlob(url);
    if (!blob.type.startsWith('image/')) throw new Error('服务器返回的不是图片');
    const name = extImageFileName(url, blob.type);
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = name;
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
    extShowToast('已开始下载：' + name);
  } catch (err) {
    console.error('[WeReadPrice] 下载插图失败', err);
    extShowToast('下载失败：' + (err.message || err));
  } finally {
    _extDownloadBusy = false;
  }
}

function extCreateFloatButton(id, text) {
  let btn = document.getElementById(id);
  if (!btn) {
    btn = document.createElement('button');
    btn.id = id;
    btn.type = 'button';
    btn.textContent = text;
    btn.style.cssText = [
      'position:fixed', 'z-index:2147483000', 'display:none',
      'padding:4px 8px', 'border:0', 'border-radius:4px',
      'background:rgba(0,0,0,.68)', 'color:#fff', 'font-size:12px',
      'line-height:1.4', 'cursor:pointer', 'box-shadow:0 1px 4px rgba(0,0,0,.25)',
    ].join(';');
    document.documentElement.appendChild(btn);
  }
  return btn;
}

function extPositionButtons(img, copyBtn, downloadBtn) {
  const rect = img.getBoundingClientRect();
  if (rect.width < 24 || rect.height < 24) {
    copyBtn.style.display = 'none';
    downloadBtn.style.display = 'none';
    return;
  }
  const above = rect.top - 34;
  const top = above >= 8 ? above : rect.bottom + 6;
  const safeTop = Math.max(8, Math.min(top, window.innerHeight - 34));
  const left = Math.max(8, Math.min(rect.right - 156, window.innerWidth - 164));
  downloadBtn.style.left = left + 'px';
  copyBtn.style.left = (left + 80) + 'px';
  downloadBtn.style.top = safeTop + 'px';
  copyBtn.style.top = safeTop + 'px';
  downloadBtn.style.display = 'block';
  copyBtn.style.display = 'block';
}

function setupExtImageCopy() {
  if (_extCopyReady) return;
  _extCopyReady = true;

  const onContextMenu = (e) => {
    if (e.shiftKey) return;
    const img = extFindImage(e.target);
    if (!img) return;
    e.preventDefault();
    e.stopPropagation();
    extCopyImage(img); // busy 锁避免 window/document 双监听重复复制
  };
  document.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('contextmenu', onContextMenu, true);

  const copyBtn = extCreateFloatButton(EXT_IMG_COPY_BTN_ID, '复制插图');
  const downloadBtn = extCreateFloatButton(EXT_IMG_DOWNLOAD_BTN_ID, '下载插图');

  let hideTimer = null;
  const cancelHide = () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };
  const hideButtons = () => {
    cancelHide();
    copyBtn.style.display = 'none';
    downloadBtn.style.display = 'none';
    _extImgTarget = null;
  };
  // 离开图片/按钮后延迟隐藏，避免鼠标移向按钮途中按钮消失
  const scheduleHide = () => {
    if (hideTimer) return;
    hideTimer = setTimeout(hideButtons, 350);
  };

  document.addEventListener('mouseover', (e) => {
    const img = extFindImage(e.target);
    if (!img) return;
    cancelHide();
    _extImgTarget = img;
    extPositionButtons(img, copyBtn, downloadBtn);
  }, true);

  document.addEventListener('mousemove', (e) => {
    if (!_extImgTarget || copyBtn.style.display === 'none') return;
    const r = _extImgTarget.getBoundingClientRect();
    const pad = 16;
    const nearImage = e.clientX >= r.left - pad && e.clientX <= r.right + pad &&
      e.clientY >= r.top - pad && e.clientY <= r.bottom + pad;
    const isNear = (el) => {
      const b = el.getBoundingClientRect();
      return e.clientX >= b.left - 4 && e.clientX <= b.right + 4 &&
        e.clientY >= b.top - 4 && e.clientY <= b.bottom + 4;
    };
    if (nearImage || isNear(copyBtn) || isNear(downloadBtn)) {
      cancelHide();
    } else {
      scheduleHide();
    }
  }, true);

  [copyBtn, downloadBtn].forEach((btn, index) => {
    btn.addEventListener('mouseenter', cancelHide);
    btn.addEventListener('mouseleave', scheduleHide);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!_extImgTarget) return;
      if (index === 0) extCopyImage(_extImgTarget);
      else extDownloadImage(_extImgTarget);
    }, true);
  });

  window.addEventListener('scroll', () => {
    if (!_extImgTarget || !_extImgTarget.isConnected) {
      hideButtons();
      return;
    }
    const rect = _extImgTarget.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) hideButtons();
  }, true);
  window.addEventListener('resize', hideButtons);

  window.addEventListener('popstate', hideButtons);
  window.addEventListener('hashchange', hideButtons);
}

setupExtImageCopy();

// ─── 导出（仅供单元测试使用）────────────────────────────────────────────────
// 生产环境下 content script 不需要 module.exports，
// 但测试环境（Jest/jsdom）需要通过此导出访问纯函数。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    extractBookId,
    queryBookCards,
    scanNewCards,
    injectPriceLabel,
    fetchPricesFromBackground,
    scanAndInject,
    extIsIllustration,
    extFindImage,
    CARD_SELECTORS,
    PRICE_CLASS,
  };
}
