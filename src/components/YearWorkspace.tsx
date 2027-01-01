import { useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { useClinicTodayKey } from '../lib/useClinicTodayKey';
import { YearContext } from '../lib/useYear';
import { YearArchive } from './YearArchive';

export function YearWorkspace({ app, role, children }: {
  app: 'pos' | 'hms'; role: string; children: ReactNode;
}) {
  const current = useClinicTodayKey().slice(0, 4);
  const [past, setPast] = useState('');
  const year = past && past < current ? past : current;
  const historical = year !== current;
  const path = useLocation().pathname;
  const [ledger, setLedger] = useState('');
  const [warning, setWarning] = useState('');
  function changeYear(value: string) {
    if (document.querySelector('main [data-active-cart], main .fixed.inset-0, main [role="dialog"], main [data-year-draft]')) {
      setWarning('Finish or hold the bill and close open forms before switching years.');
      return;
    }
    setWarning('');
    setLedger('');
    setPast(value === current ? '' : value);
  }
  const nativeHistory = path === '/reports' || (app === 'pos' && ['/sales','/purchases'].includes(path));
  return <>
    <div className="flex flex-wrap items-center gap-3 mb-3 text-sm print:hidden">
      <label className="font-semibold text-slate-700">Accounting year
        <select aria-label="Accounting year" className="ml-2 border rounded-lg bg-white p-2"
          value={year} onChange={e => changeYear(e.target.value)}>
          {Array.from({length: Number(current) - 1899}, (_,i) => String(Number(current) - i)).map(y =>
            <option value={y} key={y}>{y}{y === current ? ' · Current' : ''}</option>)}
        </select>
      </label>
      {historical && <><span className="text-amber-800">History · {year} · Inventory and balances remain live</span>
        <button className="text-blue-700 underline" onClick={() => changeYear(current)}>Return to {current}</button></>}
    </div>
    {warning && <p role="alert" className="text-amber-800">{warning}</p>}
    {historical && nativeHistory && role === 'admin' && <button className="text-blue-700 mb-3 print:hidden"
      onClick={() => setLedger(ledger === path ? '' : path)}>{ledger === path ? 'Back to history' : 'Open correction ledger'}</button>}
    <YearContext.Provider value={year}>
      {historical && (!nativeHistory || ledger === path) ? <YearArchive key={year + path} app={app} role={role} path={path} />
        : <div key={historical ? year : 'live'} className="contents">{children}</div>}
    </YearContext.Provider>
  </>;
}
