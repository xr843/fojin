import { api } from "./client";

/** Aggregate counters for one month (or the whole window). Definitions: backend/app/services/transparency.py. */
export interface VerificationMetrics {
  answers: number;
  answers_with_citations: number;
  /** Citations the model wrote = still in the served answer + removed by the guard. */
  citations_written: number;
  /** Removed (title not in the retrieved sources) or fascicle corrected. */
  citations_corrected: number;
  citation_correction_rate: number | null;
  /** Answers whose quote count was recorded (older answers have none). */
  answers_quote_measured: number;
  /** Quotes compared against the cited fascicle = verbatim + downgraded. */
  quotes_examined: number;
  quotes_verbatim: number;
  /** Not verbatim → quote marks removed before the reader saw the answer. */
  quotes_downgraded: number;
  verbatim_rate: number | null;
  small_sample: boolean;
}

export interface VerificationMonth extends VerificationMetrics {
  /** "YYYY-MM", Asia/Shanghai calendar month. */
  month: string;
  /** The current, still-running month. */
  partial: boolean;
}

export interface VerificationReport {
  generated_at: string;
  timezone: string;
  small_sample_threshold: number;
  months: VerificationMonth[];
  totals: VerificationMetrics;
}

export async function getVerificationReport(): Promise<VerificationReport> {
  const { data } = await api.get<VerificationReport>("/transparency/verification");
  return data;
}
