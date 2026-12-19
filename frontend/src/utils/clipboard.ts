/**
 * 把「稍后才有」的文字写进剪贴板。Safari 只允许在点击当下写入，先等查询再 writeText 会被拒；
 * ClipboardItem 可以先交一个 Promise。不支持的浏览器退回「等到文字再 writeText」。
 */
export async function writeClipboardLater(text: Promise<string>): Promise<void> {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": text.then((s) => new Blob([s], { type: "text/plain" })) }),
      ]);
      return;
    } catch {
      // 落到下面的普通写法
    }
  }
  await navigator.clipboard.writeText(await text);
}
