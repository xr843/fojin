import { Fragment } from "react";
import { phraseChunks } from "../utils/phraseBreaks";

const HAN = /[\u3400-\u9fff]/;

/**
 * 段内的空格换成不可断行的：否则「667 个来源 · 巴利专名辞典」会断在间隔号前面，
 * 第二行以「·」打头。段尾的空格留着，那里本来就该能断。只处理含汉字的段。
 */
function glue(chunk: string): string {
  if (!HAN.test(chunk)) return chunk;
  const body = chunk.trimEnd();
  return body.replace(/ /g, "\u00a0") + chunk.slice(body.length);
}

/** 只在词与词之间换行的短句（配合 CSS `word-break: keep-all`），见 utils/phraseBreaks.ts。 */
export default function PhraseText({ text }: { text: string }) {
  return (
    <>
      {phraseChunks(text).map((chunk, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          {glue(chunk)}
        </Fragment>
      ))}
    </>
  );
}
