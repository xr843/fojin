import { Fragment } from "react";
import { Helmet } from "react-helmet-async";
import { useTranslation } from "react-i18next";
import { LangAlternates } from "../seo/LangAlternates";
import zh from "../content/privacyLocales/zh.json";
import zhHant from "../content/privacyLocales/zh-Hant.json";
import en from "../content/privacyLocales/en.json";
import "../styles/sources.css";
import "../styles/privacy.css";

interface PrivacySection {
  id: string;
  title: string;
  lead?: string;
  items?: { term?: string; text: string }[];
  paragraphs?: string[];
  warning?: string;
}

export interface PrivacyContent {
  title: string;
  updatedLabel: string;
  intro: string;
  sections: PrivacySection[];
}

const CONTACT_EMAIL = "contact@fojin.app";

// The three versions say the same thing; change all of them together (PrivacyPage.test.tsx).
const CONTENT: Record<string, PrivacyContent> = { zh, "zh-Hant": zhHant, en };

/** "write to {email}" → the address as a mailto link. */
function WithEmail({ text }: { text: string }) {
  return (
    <>
      {text.split("{email}").map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>}
          {part}
        </Fragment>
      ))}
    </>
  );
}

/** 隐私说明：佛津记录什么、交给谁处理、保留多久、怎样删除。 */
export default function PrivacyPage() {
  const { t, i18n } = useTranslation();
  const c = CONTENT[i18n.language] ?? zh;
  const colon = i18n.language === "en" ? ": " : "：";
  return (
    <div className="sources-page privacy-page">
      <Helmet>
        <title>{t("privacy.page_title")}</title>
        <meta name="description" content={t("privacy.page_desc")} />
      </Helmet>
      <LangAlternates path="/privacy" />

      <div className="sources-header">
        <h1 className="sources-title">{c.title}</h1>
        <p className="privacy-updated">{c.updatedLabel}</p>
      </div>
      <p>{c.intro}</p>

      {c.sections.map((s) => (
        <section key={s.id} id={s.id}>
          <h2>{s.title}</h2>
          {s.lead && <p>{s.lead}</p>}
          {s.items && (
            <ul>
              {s.items.map((it) => (
                <li key={it.term ?? it.text}>
                  {it.term && <strong>{it.term + colon}</strong>}
                  <WithEmail text={it.text} />
                </li>
              ))}
            </ul>
          )}
          {s.paragraphs?.map((p) => (
            <p key={p}>
              <WithEmail text={p} />
            </p>
          ))}
          {s.warning && <p className="privacy-warning">{s.warning}</p>}
        </section>
      ))}
    </div>
  );
}
