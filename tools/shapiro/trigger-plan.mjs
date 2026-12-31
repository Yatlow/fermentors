// Pure plan only; no Apps Script calls. Active sheet targets must be freshly verified.
export const mainTimers = Object.freeze([
 ['runAsyncMaintenance_', 'minutes', 5],
 ['syncCalendarToFirestore', 'hours', 1],
 ['clearPackagingCache', 'monthDay', 1, 2],
 ['cleanOldCalendarEvents', 'weekday', 'SUNDAY', 0],
 ['resetChangeCache', 'monthDay', 1, 0],
 ['calculateWeeklyStyleAverages', 'weekday', 'SATURDAY', 9],
 ['syncActiveHistoricalMeasurements', 'daily', 3],
].map(Object.freeze));
export function planTriggers(targets) {
 if (!Array.isArray(targets)) throw Error('Missing verified active targets');
 const ids=new Set(), tanks=new Set(), main=[], listener=[];
 for(const t of targets) {
  if (!t || typeof t.spreadsheetId!=='string' || !t.spreadsheetId.trim() ||
   !Number.isInteger(t.tankNumber) || t.tankNumber<2 || t.tankNumber>19 ||
   ![0,1].includes(t.action) || ids.has(t.spreadsheetId) || tanks.has(t.tankNumber))
   throw Error('Invalid or duplicate active target');
  ids.add(t.spreadsheetId); tanks.add(t.tankNumber);
  (t.action===0?main:listener).push({spreadsheetId:t.spreadsheetId,tankNumber:t.tankNumber,
   handler:t.action===0?'brewingSheetOnEdit':'cellarSheetOnEdit'});
 }
 return {timezone:'Asia/Jerusalem',mainTimers,listenerTimers:[['hourlyCellarListenerMaintenance','hours',1]],main,listener};
}
