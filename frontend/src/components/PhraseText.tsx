import { Fragment, useLayoutEffect, useRef } from "react";
import { phraseChunks } from "../utils/phraseBreaks";

const HAN = /[㐀-鿿]/;

/**
 * 段内的空格换成不可断行的：否则「667 个来源 · 巴利专名辞典」会断在间隔号前面，
 * 第二行以「·」打头。段尾的空格留着，那里本来就该能断。只处理含汉字的段。
 */
function glue(chunk: string): string {
  if (!HAN.test(chunk)) return chunk;
  const body = chunk.trimEnd();
  return body.replace(/ /g, " ") + chunk.slice(body.length);
}

/**
 * 只在词与词之间换行的短说明，见 utils/phraseBreaks.ts。className 那条样式要限定行数、
 * 写上 `word-break: keep-all`。
 *
 * 按词换行比逐字换行费地方，个别句子会多出一行、被行数上限截掉句尾。这时退回逐字换行：
 * 宁可切开一个词，也不要丢字。逐字也放不下的（长释义），句尾反正要省略，仍按词换行。
 */
export default function PhraseText({ text, className }: { text: string; className: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const overflows = () => box.scrollHeight > box.clientHeight + 1;
    box.style.wordBreak = "";
    if (!overflows()) return;
    box.style.wordBreak = "normal";
    if (overflows()) box.style.wordBreak = "";
  }, [text]);

  return (
    <div ref={ref} className={className}>
      {phraseChunks(text).map((chunk, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {glue(chunk)}
        </Fragment>
      ))}
    </div>
  );
}
