import { Fragment } from "react";
import { splitSentences } from "../utils/sentences";

/**
 * 由几句话组成的短说明：放得下就一行，放不下在句与句之间换行，不在句子中间断开。
 * 否则行宽只差一两个字时，会剩「息。」两个字孤零零一行（2026-12-31 核对率报告页的简介）。
 * 每句一个 inline-block（样式 `.fj-sentence` 在 sources.css）；单句比容器还宽时，照常在句内折行。
 */
export default function SentenceLines({ text }: { text: string }) {
  const parts = splitSentences(text);
  return (
    <>
      {parts.map((s, i) => (
        <Fragment key={i}>
          {i > 0 && /[.!?]$/.test(parts[i - 1]) && " "}
          <span className="fj-sentence">{s}</span>
        </Fragment>
      ))}
    </>
  );
}
