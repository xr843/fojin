import { useTranslation } from "react-i18next";
import type { ChatSearchStep } from "../api/client";

/** 最多显示最近几步：详细回答可能查十来次，全列出来会把等待区撑得很高。 */
const MAX_SHOWN = 6;

/**
 * 详细回答等待期的检索过程：后端每做一步（语义检索 / 逐字查找原文 / 核对资料够不够）推一帧
 * search_step，这里逐行显示。借鉴 DILAbot：它一题查十来轮、近两分钟，靠把每一步列出来让人等得住。
 * 文案在前端按 i18n 组装，后端只给结构化字段，英文界面不会冒出中文句子。
 */
export default function ChatSearchSteps({ steps }: { steps: ChatSearchStep[] }) {
  const { t } = useTranslation();
  if (steps.length === 0) return null;
  const shown = steps.slice(-MAX_SHOWN);
  return (
    <ul className="chat-search-steps" aria-live="polite">
      {shown.map((s, i) => (
        <li key={steps.length - shown.length + i}>{label(s)}</li>
      ))}
    </ul>
  );

  function label(s: ChatSearchStep): string {
    const n = s.n ?? 0;
    switch (s.kind) {
      case "main":
        return t("chat.step.main", { n });
      case "query":
        return n > 0 ? t("chat.step.query", { q: s.q, n }) : t("chat.step.query_none", { q: s.q });
      case "phrase":
        return n > 0 ? t("chat.step.phrase", { q: s.q, n }) : t("chat.step.phrase_none", { q: s.q });
      case "root":
        return n > 0 ? t("chat.step.root", { q: s.q, n }) : t("chat.step.root_none", { q: s.q });
      case "read":
        return n > 0 ? t("chat.step.read", { q: s.q, n }) : t("chat.step.read_none", { q: s.q });
      case "parallel":
        return n > 0 ? t("chat.step.parallel", { q: s.q, n }) : t("chat.step.parallel_none", { q: s.q });
      case "works":
        return n > 0 ? t("chat.step.works", { q: s.q, n }) : t("chat.step.works_none", { q: s.q });
      case "dict":
        return n > 0 ? t("chat.step.dict", { q: s.q, n }) : t("chat.step.dict_none", { q: s.q });
      default:
        return t("chat.step.review");
    }
  }
}
