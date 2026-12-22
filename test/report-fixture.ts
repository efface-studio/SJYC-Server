import { strToU8, type Unzipped } from 'fflate';
import { column, worksheet } from '../src/reports/worksheet';

// 비공개 양식이 없는 CI에서 셀 위치, 일자 수, 수식 및 차트 값 변환을 검사할 최소 XML 조각이다.
// 실제 센터의 사업명, 목표치 또는 원본 파일을 테스트 저장소에 싣지 않는다.
const seq = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
export const teams = seq(5).map((i) => '테스트팀 ' + i);
const next = [12, 12, 12, 12, 12];
export const catalog = seq(79).map((i) => {
  const row = i + 15;
  const team = row === 85 ? 2 : row === 89 ? 4 : i % 2;
  const teamRow = team === 2 ? 30 : next[team]!++;
  return { row, teamRow, team, name: '테스트 사업 ' + row, goal: i, enabled: true };
});
function sheet(rows: number, cols: number, extra = '') {
  const content = seq(rows)
    .map(
      (row) =>
        '<row r="' +
        row +
        '">' +
        seq(cols)
          .map((col) => {
            const ref = column(col) + row;
            const value = ref === 'D9' ? '<f>SUM(D10:D14)</f>' : ref === 'A1' ? '<f>1</f>' : '';
            return '<c r="' + ref + '" s="0"' + (value ? '>' + value + '</c>' : '/>');
          })
          .join('') +
        '</row>',
    )
    .join('');
  return strToU8(
    '<worksheet><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetData>' +
      content +
      extra +
      '</sheetData></worksheet>',
  );
}
export function readTemplate(format: 'daily' | 'integrated') {
  const daily = format === 'daily';
  const tabs = seq(daily ? 30 : 15);
  const names = tabs
    .map((i) => '<sheet name="테스트' + i + '" sheetId="' + i + '"' + (i > 3 ? ' state="hidden"' : '') + '/>')
    .join('');
  const base = sheet(94, 40);
  const book: Unzipped = {
    '[Content_Types].xml': strToU8('<Types></Types>'),
    'xl/_rels/workbook.xml.rels': strToU8('<Relationships></Relationships>'),
    'xl/workbook.xml': strToU8(
      daily
        ? '<workbook><sheets/><definedNames/></workbook>'
        : '<workbook><sheets>' + names + '</sheets></workbook>',
    ),
    'xl/styles.xml': strToU8('<styleSheet/>'),
    'xl/sharedStrings.xml': strToU8('<sst count="0"/>'),
  };
  for (const n of tabs) book[worksheet(n)] = base;
  if (!daily) {
    const team = sheet(94, 58);
    const input = sheet(
      40,
      27,
      '<row r="2026"><c r="A2026"/></row><dataValidation><formula1>DATE(2026,1,1)</formula1><formula2>DATE(2026,12,31)</formula2></dataValidation>',
    );
    for (const i of seq(5)) {
      book[worksheet(3 + i)] = input;
      book[worksheet(8 + i)] = team;
    }
    book[worksheet(14)] = strToU8(
      '<worksheet><sheetData><row r="2"><c r="E2"><v>1</v></c></row></sheetData></worksheet>',
    );
    const ref = (c: string, a: number, b: number) =>
      '<c:numRef><c:f>대시보드!$' + c + '$' + a + ':$' + c + '$' + b + '</c:f></c:numRef>';
    book['xl/charts/chart1.xml'] = strToU8(
      ['B', 'C', 'D', 'E'].map((c) => ref('A', 76, 87) + ref(c, 76, 87)).join(''),
    );
    book['xl/charts/chart2.xml'] = strToU8(teams.join(' ') + ref('B', 12, 16) + ref('C', 12, 16));
  }
  return book;
}
