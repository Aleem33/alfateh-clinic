import { createContext, useContext } from 'react';
import { currentYear } from './accountingYear';

export const YearContext = createContext('');
export function useYear() {
  return useContext(YearContext) || currentYear();
}
