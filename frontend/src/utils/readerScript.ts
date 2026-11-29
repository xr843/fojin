/**
 * 阅读页「正文：繁体原文 / 简体」——只改显示，不改数据。
 *
 * 简体模式下，renderSegmentChildren 把**转换后与原文不同**的那一小段文字包成
 * `<span class="hz-s" data-src="原文">简体</span>`；没变的字照旧是裸文本节点（繁体模式下 DOM 与以前完全一样）。
 * 转换逐码位等长（见 hanScript.toSimplifiedBody），所以：
 * - 偏移、行号锚点、校勘标记、夹注、?hl= 标记的位置一个都不动；
 * - 任何「在 DOM 文字里找原文」的地方（划选取字、摘录底纹）把每个文本节点换成它的 data-src 就拿回原文，
 *   位置一一对应。
 */

export type BodyScript = "trad" | "simp";

export const BODY_SCRIPT_KEY = "fojin-reader-body-script";
export const SIMP_SPAN_CLASS = "hz-s";

export function readBodyScript(): BodyScript {
  try {
    return localStorage.getItem(BODY_SCRIPT_KEY) === "simp" ? "simp" : "trad";
  } catch {
    return "trad";
  }
}

export function writeBodyScript(s: BodyScript): void {
  try {
    localStorage.setItem(BODY_SCRIPT_KEY, s);
  } catch {
    /* 隐私模式：记不住就算了 */
  }
}

/** 文本节点对应的原文：在简体显示 span 里取 data-src（长度不符就不信它），否则就是它自己。 */
export function originalOfTextNode(node: Text): string {
  const parent = node.parentElement;
  const src = parent?.classList.contains(SIMP_SPAN_CLASS) ? parent.dataset.src : undefined;
  return src !== undefined && src.length === node.data.length ? src : node.data;
}

/**
 * 把选区的显示文字（selection.toString()，简体）换回原文。
 *
 * 不直接拼文本节点：toString() 会在段落之间插换行、不含 display:none 的字，各浏览器还不一样——
 * 换回原文后应当与繁体模式下 toString() 得到的完全相同。做法：按文档顺序列出选区里每个字的
 * （显示字, 原文字），与 toString() 逐字对齐；toString 多出来的（换行等）原样保留，
 * 选区里有而 toString 没有的（隐藏的字）跳过。
 */
export function originalSelectionText(range: Range, shown: string): string {
  const root = range.commonAncestorContainer;
  const scope = root.nodeType === Node.TEXT_NODE ? root.parentNode : root;
  if (!scope) return shown;
  const disp: string[] = [];
  const orig: string[] = [];
  let converted = false;
  const visit = (t: Text) => {
    if (!range.intersectsNode(t)) return;
    const o = originalOfTextNode(t);
    if (o !== t.data) converted = true;
    const s = t === range.startContainer ? range.startOffset : 0;
    const e = t === range.endContainer ? range.endOffset : t.data.length;
    for (let i = s; i < e; i++) {
      disp.push(t.data[i]);
      orig.push(o[i]);
    }
  };
  if (root.nodeType === Node.TEXT_NODE) visit(root as Text);
  else {
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) visit(n as Text);
  }
  if (!converted) return shown;

  let out = "";
  let j = 0;
  for (let i = 0; i < shown.length; i++) {
    const c = shown[i];
    if (j < disp.length && disp[j] === c) {
      out += orig[j++];
      continue;
    }
    if (/\s/.test(c)) {
      out += c; // toString 自己插的换行 / 空格
      continue;
    }
    let k = j;
    while (k < disp.length && disp[k] !== c) k++;
    if (k < disp.length) {
      out += orig[k];
      j = k + 1;
    } else {
      out += c;
    }
  }
  return out;
}
