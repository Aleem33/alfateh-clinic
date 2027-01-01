import { clinicDateKey } from './clinicDate';
import { historyDateKey } from './monthFilter';
import { trustedNow } from './trustedClock';

export function currentYear() {
  return clinicDateKey(trustedNow()).slice(0, 4);
}

export function transactionDay(record: Record<string, any>) {
  return historyDateKey(record.admissionDate ? { ...record, date: record.admissionDate } : record)
    || clinicDateKey(record.timestamp);
}

export function inYear(record: Record<string, any>, year: string) {
  return transactionDay(record).slice(0, 4) === year;
}

export function annualNumber(prefix: string, counter: string, when: string, next: (key: string) => string) {
  const year = clinicDateKey(when).slice(0, 4);
  if (!year) throw new Error('Missing transaction date');
  return prefix + '-' + year + '-' + next(counter + '.' + year);
}

export function receiptDevice(number: string) {
  const parts = number.split('-');
  return parts[/^\d{4}$/.test(parts[1]) && parts.length >= 4 ? 2 : 1] || '';
}
