/** Limits, rates (fictional) and calculation of a loan, used by the two loan tools. */
import { z } from "zod";

const LOAN_LIMITS = { minAmount: 500, maxAmount: 75000, minMonths: 6, maxMonths: 84 } as const;

export const loanAmountSchema = z.number().min(LOAN_LIMITS.minAmount).max(LOAN_LIMITS.maxAmount);
export const loanDurationSchema = z.number().int().min(LOAN_LIMITS.minMonths).max(LOAN_LIMITS.maxMonths);

const RATES = [
  { maxMonths: 24, annualRatePercent: 4.9 },
  { maxMonths: 48, annualRatePercent: 5.4 },
  { maxMonths: LOAN_LIMITS.maxMonths, annualRatePercent: 5.9 },
] as const;

const toCents = (value: number): number => Math.round(value * 100) / 100;

/** Usual formula for a fixed-rate loan, rounded to the cent: P·r / (1 − (1 + r)^−n). */
export function computeLoan(amount: number, durationMonths: number) {
  const rate = RATES.find((r) => durationMonths <= r.maxMonths);
  if (!rate) throw new Error(`Durée de prêt non prise en charge : ${durationMonths} mois`);
  const r = rate.annualRatePercent / 100 / 12;
  const monthlyPayment = toCents((amount * r) / (1 - (1 + r) ** -durationMonths));
  const totalRepaid = toCents(monthlyPayment * durationMonths);
  return {
    annualRatePercent: rate.annualRatePercent,
    monthlyPayment,
    totalRepaid,
    totalInterest: toCents(totalRepaid - amount),
  };
}
